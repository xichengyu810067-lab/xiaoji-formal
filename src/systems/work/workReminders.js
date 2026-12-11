// The work reminders, split out of workService.js in 1.3.7: the hourly batch that sends a private
// reminder (work.reminder.dm.prepare and work.reminder.dm.send) for tasks still open after
// WORK_REMINDER_HOURS, through the public side-effect runtime with a source proof for each send,
// the accounting of each reminder (workReminderAccounting.js), the in-memory retry delays and the
// process-wide lock that lets only one batch run at a time. The code is unchanged; workService.js
// still exports processWorkReminders, createWorkReminderRetryTracker and
// resetWorkReminderRetryStateForTests.

const { Routes } = require('discord.js');
const { withCoinDatabase, withCoinTransaction } = require('../economy/storage/coinDatabase');
const logger = require('../../utils/logger');
const { getPublicEffectRuntime, issueWorkReminderGrant } = require('../../platform/publicEffectAdapter');
const {
  buildWorkReminderBody,
  buildWorkReminderPreparationRecord,
  buildWorkReminderSendRecord,
  consumeWorkReminderSourceProof,
  normalizeReminderSource,
  proveWorkReminderAckWithApi,
  proveWorkReminderPlanWithApi,
  proveWorkReminderSourceWithApi,
  reminderOperationId,
  validateDmChannelBindingForOperation,
} = require('../safety/workReminderSource');
const { applyWorkReminderPlanWithApi } = require('./workReminderAccounting');
const {
  JOB_STATUS,
  TASK_STATUS,
  WORK_REMINDER_HOURS,
  WORK_REMINDER_BATCH_LIMIT,
  WORK_REMINDER_SCAN_LIMIT,
  nowIso,
  addHoursIso,
} = require('./workModel');

function workReminderSource(client, row, scope, slot = Number(row.reminder_count || 0) + 1) {
  return normalizeReminderSource({
    botId: client?.user?.id,
    guildId: row.guild_id,
    userId: row.user_id,
    taskId: row.id,
    createdAt: row.created_at,
    scope,
    parentId: scope === 'legacy' ? row.job_id : row.global_cycle_id,
    slot,
  });
}

function reminderOutcome(state, reason, fallbackAt) {
  const attemptedAt = state?.operation?.attemptedAtMs == null
    ? null : new Date(state.operation.attemptedAtMs).toISOString();
  const completedAt = state?.result?.completedAt || null;
  const fixedAt = completedAt || attemptedAt ||
    (state?.operation?.finishedAtMs == null ? null : new Date(state.operation.finishedAtMs).toISOString()) || fallbackAt;
  return Object.freeze({ reason, attemptedAt: attemptedAt || fixedAt, completionAt: completedAt, fixedAt });
}

async function persistAndApplyReminderAccounting(runtime, source, outcome = null) {
  let accounting = runtime.inspectWorkReminderAccounting(source);
  if (accounting.kind === 'conflict' || accounting.kind === 'unavailable') {
    throw new Error('WORK_REMINDER_ACCOUNTING_UNAVAILABLE');
  }
  if (accounting.kind === 'acked') return Object.freeze({ kind: 'acked', plan: accounting.plan.result });
  if (accounting.kind === 'none') {
    if (!outcome) return Object.freeze({ kind: 'none' });
    const proof = await withCoinDatabase((api) => proveWorkReminderPlanWithApi(api, {
      source, dmOperationId: reminderOperationId(source), outcome,
    }));
    if (!proof) throw new Error('WORK_REMINDER_ACCOUNTING_PLAN_REJECTED');
    const persisted = runtime.persistWorkReminderAccounting(proof);
    if (!['persisted', 'existing'].includes(persisted.kind)) {
      throw new Error('WORK_REMINDER_ACCOUNTING_PLAN_PERSIST_FAILED');
    }
    accounting = runtime.inspectWorkReminderAccounting(source);
  }
  if (accounting.kind !== 'planned' || !accounting.plan?.result || !accounting.plan?.resultDigest) {
    throw new Error('WORK_REMINDER_ACCOUNTING_PLAN_INVALID');
  }
  const plan = accounting.plan.result;
  const applied = await withCoinTransaction((api) => applyWorkReminderPlanWithApi(api, plan));
  if (!['applied', 'already_applied'].includes(applied.kind)) {
    throw new Error('WORK_REMINDER_ACCOUNTING_CONFLICT');
  }
  const ackProof = await withCoinDatabase((api) => proveWorkReminderAckWithApi(api, {
    source,
    plan,
    planOperationId: accounting.plan.operationId,
    planResultDigest: accounting.plan.resultDigest,
    appliedAt: plan.post.taskUpdatedAt,
  }));
  if (!ackProof) throw new Error('WORK_REMINDER_ACCOUNTING_ACK_REJECTED');
  const acked = runtime.persistWorkReminderAccounting(ackProof);
  if (!['persisted', 'existing'].includes(acked.kind)) {
    throw new Error('WORK_REMINDER_ACCOUNTING_ACK_PERSIST_FAILED');
  }
  return Object.freeze({ kind: 'applied', plan });
}

async function proveReminderEffect(source, effect, options) {
  return withCoinDatabase((api) => proveWorkReminderSourceWithApi(api, {
    source, effect, ...options,
  }));
}

// A reminder slot may be used up without a DM only by a terminal outcome that belongs to
// the source itself: a durable ledger record (basis durable), or a task at or before the
// ledger cutover or its source watermark (basis computed, reason before_cutover or
// source_watermark). A terminal answer kept only in memory (basis volatile) is never
// accounted: a failed preparation, revoked final authorization, or missing proof must
// not use up the reminder. Such a task is held back instead (WORK_REMINDER_HELD_IN_MEMORY).
const SOURCE_TERMINAL_CODES = new Set(['before_cutover', 'source_watermark']);

function isSourceTerminal(state) {
  if (state?.kind !== 'terminal') return false;
  if (state.basis === 'durable' || state.basis === 'computed') return true;
  if (state.basis === 'volatile') return false;
  // Answers without a basis (callers outside the public runtime).
  if (SOURCE_TERMINAL_CODES.has(state.reason)) return true;
  const operation = state.operation;
  return operation?.durable === true ||
    (operation?.durable === false && SOURCE_TERMINAL_CODES.has(operation.resultCode));
}

// A terminal answer held only in this process's memory: the task is neither accounted nor
// skipped silently. The batch logs it once by task ID and code, and the retry tracker keeps
// it out of the next batches (so it never holds one of their 25 places) until its delay
// expires or the process restarts and the decision is forgotten.
function heldInMemory(state) {
  return state?.kind === 'terminal' && !isSourceTerminal(state);
}

function workReminderHeldInMemory() {
  return Object.assign(new Error('WORK_REMINDER_HELD_IN_MEMORY'), { code: 'WORK_REMINDER_HELD_IN_MEMORY' });
}

async function dispatchReminderEffect(runtime, source, effect, options) {
  const proof = await proveReminderEffect(source, effect, options);
  const grant = issueWorkReminderGrant(proof, effect);
  // No proof for this task right now: terminal for this attempt only, never accounted.
  if (!grant) return Object.freeze({ kind: 'terminal', basis: 'volatile' });
  return runtime.dispatch(grant, effect, {
    beforeAttempt: async (begin) => {
      const finalProof = await proveReminderEffect(source, effect, options);
      if (!finalProof) throw Object.assign(new Error('WORK_REMINDER_AUTHORIZATION_REVOKED'), {
        terminal: true, code: 'authorization_revoked',
      });
      consumeWorkReminderSourceProof(finalProof);
      begin();
    },
  });
}

function isDiscordNotFound(error, code) {
  return Number(error?.code) === code || String(error?.code || '') === String(code);
}

async function resolveWorkReminderRecipient(client, source) {
  let guild;
  try {
    guild = await client.guilds.fetch(source.guildId);
  } catch (error) {
    if (isDiscordNotFound(error, 10004)) return null;
    throw Object.assign(new Error('WORK_REMINDER_GUILD_LOOKUP_FAILED'), {
      code: 'WORK_REMINDER_GUILD_LOOKUP_FAILED', cause: error,
    });
  }
  if (!guild) return null;
  try {
    const member = await guild.members.fetch(source.userId);
    return member && String(member.id || member.user?.id || '') === source.userId ? member : null;
  } catch (error) {
    if (isDiscordNotFound(error, 10007)) return null;
    throw Object.assign(new Error('WORK_REMINDER_MEMBER_LOOKUP_FAILED'), {
      code: 'WORK_REMINDER_MEMBER_LOOKUP_FAILED', cause: error,
    });
  }
}

async function processOneWorkReminder(client, row, scope, { now, cutoff, force }) {
  const runtime = getPublicEffectRuntime();
  if (!runtime?.isPurposeReady('work.reminder.dm.prepare') ||
      !runtime?.isPurposeReady('work.reminder.dm.send')) return Object.freeze({ reminded: false, skipped: true });

  const currentCount = Number(row.reminder_count || 0);
  let previousAccounting = null;
  if (currentCount > 0) {
    const previous = workReminderSource(client, row, scope, currentCount);
    previousAccounting = runtime.inspectWorkReminderAccounting(previous);
    if (previousAccounting.kind === 'planned') {
      await persistAndApplyReminderAccounting(runtime, previous);
      return Object.freeze({ reminded: false, recovered: true });
    }
    if (previousAccounting.kind === 'conflict') throw new Error('WORK_REMINDER_PREVIOUS_ACCOUNTING_CONFLICT');
  }

  const source = workReminderSource(client, row, scope);
  if (!source) throw new Error('WORK_REMINDER_SOURCE_INVALID');
  const existingAccounting = runtime.inspectWorkReminderAccounting(source);
  if (existingAccounting.kind === 'planned') {
    await persistAndApplyReminderAccounting(runtime, source);
    return Object.freeze({ reminded: false, recovered: true });
  }
  if (!['none'].includes(existingAccounting.kind)) throw new Error('WORK_REMINDER_ACCOUNTING_STATE_CONFLICT');

  const sendRecord = buildWorkReminderSendRecord(source);
  let sendState = runtime.inspectSource(sendRecord);
  if (sendState.kind === 'confirmed' || sendState.kind === 'unknown' || isSourceTerminal(sendState)) {
    const reason = sendState.kind === 'confirmed' ? 'message_confirmed' :
      sendState.kind === 'unknown' ? 'message_unknown' : 'message_terminal';
    const recovered = await persistAndApplyReminderAccounting(runtime, source,
      reminderOutcome(sendState, reason, now));
    return Object.freeze({ reminded: sendState.kind === 'confirmed', recovered: recovered.kind !== 'none' });
  }
  if (heldInMemory(sendState)) throw workReminderHeldInMemory();
  if (sendState.kind !== 'retryable_before_attempt') return Object.freeze({ reminded: false, skipped: true });

  // A previous reminder whose delivery is unknown keeps its fixed recovery cooldown.
  // Manual force runs (administrators or the Owner) cannot start the next slot early,
  // so a possibly delivered DM is never followed by an immediate duplicate.
  const previousPlan = previousAccounting?.kind === 'acked' ? previousAccounting.plan?.result : null;
  if (previousPlan?.reason === 'message_unknown' &&
      !(Date.parse(now) >= Date.parse(previousPlan.recoveryNotBefore))) {
    return Object.freeze({ reminded: false, skipped: true });
  }

  const member = await resolveWorkReminderRecipient(client, source);
  if (!member) {
    await persistAndApplyReminderAccounting(runtime, source,
      Object.freeze({ reason: 'recipient_not_found', attemptedAt: now, completionAt: null, fixedAt: now }));
    return Object.freeze({ reminded: false, notFound: true });
  }

  const reusable = typeof runtime.findReusableWorkReminderChannel === 'function'
    ? runtime.findReusableWorkReminderChannel({ botId: source.botId, recipientId: source.userId })
    : Object.freeze({ kind: 'none' });
  if (reusable.kind === 'unavailable') return Object.freeze({ reminded: false, skipped: true });
  const prepareRecord = buildWorkReminderPreparationRecord(source);
  let preparation = reusable.kind === 'confirmed'
    ? Object.freeze({ kind: 'confirmed', operation: reusable.operation, result: reusable.result })
    : runtime.inspectSource(prepareRecord);
  if (preparation.kind === 'retryable_before_attempt') {
    const effect = Object.freeze({
      purposeId: 'work.reminder.dm.prepare',
      action: 'work-reminder-dm-channel.prepare',
      target: source.userId,
      method: 'POST',
      route: Routes.userChannels(),
      body: Object.freeze({ recipient_id: source.userId }),
    });
    preparation = await dispatchReminderEffect(runtime, source, effect,
      { nowIso: now, cutoffIso: cutoff, force });
  }
  if (preparation.kind !== 'confirmed') {
    // Only an unknown attempt or a terminal outcome of the source itself uses up the slot;
    // unavailable, retryable, deferred, and in flight are skipped, and a terminal answer
    // kept in memory holds the task back.
    if (heldInMemory(preparation)) throw workReminderHeldInMemory();
    if (preparation.kind !== 'unknown' && !isSourceTerminal(preparation)) {
      return Object.freeze({ reminded: false, skipped: true });
    }
    const reason = preparation.kind === 'unknown' ? 'prepare_unknown' : 'prepare_terminal';
    // The preparation outcome belongs to this send. Account it at the current time, so
    // a recovered outcome never moves a reminder time backwards.
    const accountedAt = nowIso();
    await persistAndApplyReminderAccounting(runtime, source,
      Object.freeze({ reason, attemptedAt: accountedAt, completionAt: null, fixedAt: accountedAt }));
    return Object.freeze({ reminded: false });
  }

  const channelId = validateDmChannelBindingForOperation(preparation.result, preparation.operation,
    source.botId, source.userId);
  if (!channelId) return Object.freeze({ reminded: false, skipped: true });
  const body = buildWorkReminderBody(row);
  const effect = Object.freeze({
    purposeId: 'work.reminder.dm.send',
    action: 'work-reminder-message.create',
    target: channelId,
    method: 'POST',
    route: Routes.channelMessages(channelId),
    body,
  });
  sendState = await dispatchReminderEffect(runtime, source, effect, {
    nowIso: now, cutoffIso: cutoff, force, channelBinding: preparation.result,
    preparationOperation: preparation.operation,
  });
  if (heldInMemory(sendState)) throw workReminderHeldInMemory();
  if (sendState.kind !== 'confirmed' && sendState.kind !== 'unknown' && !isSourceTerminal(sendState)) {
    return Object.freeze({ reminded: false, skipped: true });
  }
  const reason = sendState.kind === 'confirmed' ? 'message_confirmed' :
    sendState.kind === 'unknown' ? 'message_unknown' : 'message_terminal';
  await persistAndApplyReminderAccounting(runtime, source, reminderOutcome(sendState, reason, now));
  return Object.freeze({ reminded: sendState.kind === 'confirmed' });
}

// A task that failed in this process is left out of scheduled batches for an in-memory
// delay (90 minutes, doubling up to one day) instead of failing first in every hourly
// batch. A forced manual run retries it immediately; a restart clears the delays.
function createWorkReminderRetryTracker({
  baseMs = 90 * 60 * 1000,
  maxMs = 24 * 60 * 60 * 1000,
  limit = 500,
  log = logger,
} = {}) {
  const entries = new Map();
  return Object.freeze({
    deferredTaskIds(nowMs) {
      const taskIds = [];
      for (const [taskId, entry] of entries) {
        if (entry.retryAtMs > nowMs) taskIds.push(taskId);
      }
      return taskIds;
    },
    recordFailure(taskId, nowMs) {
      const previous = entries.get(taskId);
      const failures = (previous?.failures || 0) + 1;
      const delayMs = Math.min(baseMs * 2 ** Math.min(failures - 1, 30), maxMs);
      entries.delete(taskId);
      // Memory stays bounded: the oldest tracked task is forgotten first and simply
      // becomes eligible again.
      while (entries.size >= limit) entries.delete(entries.keys().next().value);
      const entry = Object.freeze({ failures, delayMs, retryAtMs: nowMs + delayMs });
      entries.set(taskId, entry);
      if (delayMs >= maxMs && !(previous?.delayMs >= maxMs)) {
        log.warn(`工作提醒任務 #${taskId} 已連續失敗 ${failures} 次，之後每 ${Math.round(maxMs / 3_600_000)} 小時才重試一次；請檢查本機 log。`);
      }
      return entry;
    },
    recordSuccess(taskId) {
      entries.delete(taskId);
    },
    get(taskId) {
      return entries.get(taskId) || null;
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  });
}

const workReminderRetries = createWorkReminderRetryTracker();

// A batch holding the process-wide lock this long is probably stuck; warn once per batch.
const WORK_REMINDER_STUCK_WARN_MS = 2 * 60 * 60 * 1000;

let activeWorkReminderRun = null;

function workReminderFailureCode(error) {
  const code = error?.code;
  if (Number.isSafeInteger(code) || (typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/u.test(code))) {
    return String(code);
  }
  const message = String(error?.message || '');
  if (/^[A-Z][A-Z0-9_]{2,63}$/u.test(message)) return message;
  const name = String(error?.name || '');
  return /^[A-Za-z]{1,64}$/u.test(name) && name !== 'Error' ? name : 'UNEXPECTED_ERROR';
}

function resetWorkReminderRetryStateForTests() {
  workReminderRetries.clear();
}

function isWorkReminderGuardReady() {
  const runtime = getPublicEffectRuntime();
  return Boolean(runtime?.isPurposeReady?.('work.reminder.dm.prepare') &&
    runtime?.isPurposeReady?.('work.reminder.dm.send'));
}

async function processWorkReminders(client, { guildId = null, force = false } = {}) {
  // Only one batch runs per process. A manual run overlapping the schedule could build
  // a second, different accounting plan for the same reminder and disable the ledger,
  // so an overlapping trigger returns immediately instead of queueing behind the batch.
  if (activeWorkReminderRun) {
    const elapsedMs = Date.now() - activeWorkReminderRun.startedAtMs;
    if (!activeWorkReminderRun.stuckWarned && elapsedMs >= WORK_REMINDER_STUCK_WARN_MS) {
      activeWorkReminderRun.stuckWarned = true;
      logger.warn(`工作提醒批次已執行 ${Math.floor(elapsedMs / 60_000)} 分鐘仍未結束，可能卡住；` +
        '在它結束前新的觸發都會略過，請檢查本機 log 或重新啟動。');
    } else if (!activeWorkReminderRun.stuckWarned) {
      logger.info('工作提醒仍在處理上一輪，略過這次觸發。');
    }
    return Object.freeze({ checked: 0, reminded: 0, busy: true });
  }
  const run = { startedAtMs: Date.now(), stuckWarned: false };
  activeWorkReminderRun = run;
  try {
    return await runWorkReminderBatch(client, { guildId, force });
  } finally {
    if (activeWorkReminderRun === run) activeWorkReminderRun = null;
  }
}

async function runWorkReminderBatch(client, { guildId, force }) {
  const now = nowIso();
  const nowMs = Date.parse(now);
  const cutoff = addHoursIso(now, -WORK_REMINDER_HOURS);
  const deferredTaskIds = force ? [] : workReminderRetries.deferredTaskIds(nowMs);
  const deferredList = deferredTaskIds.map(() => '?').join(', ');
  const skipDeferred = deferredTaskIds.length
    ? { sql: `AND t.id NOT IN (${deferredList})`, params: deferredTaskIds }
    : { sql: '', params: [] };
  const onlyDeferred = deferredTaskIds.length
    ? { sql: `AND t.id IN (${deferredList})`, params: deferredTaskIds }
    : null;

  const legacyQuery = (columns, idFilter, tail) => {
    const params = [TASK_STATUS.PENDING, JOB_STATUS.ACTIVE];
    let guildFilter = '';

    if (guildId) {
      guildFilter = 'AND t.guild_id = ?';
      params.push(guildId);
    }

    params.push(force ? 1 : 0, now, force ? 1 : 0, cutoff, force ? 1 : 0, cutoff, ...idFilter.params);
    return [
      `SELECT ${columns}
       FROM coin_work_tasks t
       JOIN coin_jobs j ON j.id = t.job_id
       WHERE t.status = ?
         AND t.completed_at IS NULL
         AND t.reminder_count < 3
         AND j.status = ?
         ${guildFilter}
         AND (? = 1 OR t.due_at <= ?)
         AND (? = 1 OR j.last_contribution_at IS NULL OR j.last_contribution_at <= ?)
         AND (? = 1 OR j.last_reminder_at IS NULL OR j.last_reminder_at <= ?)
         ${idFilter.sql}
       ${tail}`,
      params,
    ];
  };

  const globalQuery = (columns, idFilter, tail) => {
    const params = [now, cutoff];
    const guildFilter = guildId ? 'AND t.guild_id = ?' : '';
    if (guildId) params.push(guildId);
    params.push(...idFilter.params);
    return [
      `SELECT ${columns} FROM coin_work_tasks t JOIN coin_primary_job_cycles c ON c.cycle_id = t.global_cycle_id WHERE t.status = 'pending' AND t.completed_at IS NULL AND t.reminder_count < 3 AND c.status = 'active' AND t.due_at <= ? AND (t.last_reminder_at IS NULL OR t.last_reminder_at <= ?) ${guildFilter} ${idFilter.sql} ${tail}`,
      params,
    ];
  };

  let checked = 0;
  let reminded = 0;
  let failed = 0;
  let deferred = 0;
  // Legacy and global batches are isolated from each other, and every task from the
  // rest of its batch: a failure is logged by task ID and error code (never task text)
  // and processing continues with the next task.
  for (const batch of [
    { scope: 'legacy', query: legacyQuery, force, order: `ORDER BY t.due_at ASC LIMIT ${WORK_REMINDER_SCAN_LIMIT}`,
      columns: 't.*, j.last_contribution_at AS job_last_contribution_at, j.last_reminder_at AS job_last_reminder_at' },
    { scope: 'global', query: globalQuery, force: false, order: `ORDER BY t.due_at,t.id LIMIT ${WORK_REMINDER_SCAN_LIMIT}`,
      columns: 't.*' },
  ]) {
    let rows;
    try {
      rows = await withCoinDatabase((api) => {
        // Delayed tasks are only counted, so they never take a slot of the 25-task batch.
        if (onlyDeferred) deferred += Number(api.get(...batch.query('COUNT(*) AS count', onlyDeferred, ''))?.count || 0);
        return api.all(...batch.query(batch.columns, skipDeferred, batch.order));
      });
    } catch (error) {
      failed += 1;
      logger.error(`工作提醒批次讀取失敗：scope=${batch.scope} code=${workReminderFailureCode(error)}`);
      continue;
    }
    let occupied = 0;
    for (const row of rows) {
      if (occupied >= WORK_REMINDER_BATCH_LIMIT) break;
      const taskId = Number(row.id);
      checked += 1;
      try {
        const result = await processOneWorkReminder(client, row, batch.scope, {
          now, cutoff, force: batch.force,
        });
        workReminderRetries.recordSuccess(taskId);
        if (result.reminded) reminded += 1;
        // Authorization failures, queue pressure, and an in-flight operation are
        // intentionally not batch work. Continue scanning for another candidate.
        if (!result.skipped) occupied += 1;
      } catch (error) {
        failed += 1;
        logger.error(`工作提醒處理失敗：task=${taskId} scope=${batch.scope} code=${workReminderFailureCode(error)}`);
        workReminderRetries.recordFailure(taskId, nowMs);
      }
    }
  }

  return Object.freeze({
    checked,
    reminded,
    ...(failed > 0 ? { failed } : {}),
    ...(deferred > 0 ? { deferred } : {}),
    ...(isWorkReminderGuardReady() ? {} : { guardDisabled: true }),
  });
}

module.exports = {
  createWorkReminderRetryTracker,
  resetWorkReminderRetryStateForTests,
  processWorkReminders,
};

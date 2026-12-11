// The work system's entry point for the commands and the scheduler. This file keeps what the /work
// commands read and do (jobs, reports, submissions, payroll previews, penalties and appeals). In
// 1.3.7 the rest moved into files beside this one, and this file still exports everything it
// exported before, so no caller's require path changed:
// - workModel.js: the job types, statuses, limits, time helpers, input checks and row mappers
// - legacyPayroll.js: payroll and penalties of the per-guild work under the old rules
// - workReminders.js: the reminder messages
// - workPenaltyAnnouncements.js: the penalty announcements
// - workSweeps.js: the scheduled sweeps (expired tasks, due pay, global work cycles)

const { withCoinDatabase, withCoinTransaction } = require('../economy/storage/coinDatabase');
const { CoinServiceError, TransactionType, ensureGuildSettings, ensurePlayer } = require('../economy/coinService');
const { mutateWalletWithApi } = require('../economy/coinWalletService');
const {
  captureLegacyJobsForUserWithApi,
  completeWorkTaskWithApi,
  createGlobalPendingTaskWithApi,
  createGlobalWorkTaskWithApi,
  mapPrimary,
  selectPrimaryJobWithApi,
} = require('./jobCycle');
const { reviewPrimaryPenaltyAppealWithApi } = require('./payroll');
const { isBotOwner } = require('../../utils/ownerOnly');
const {
  JOB_TYPES,
  JOB_STATUS,
  TASK_STATUS,
  LEGACY_TASK_CANCELED_SPELLING,
  normalizeTaskStatus,
  PenaltyStatus,
  AppealStatus,
  PAYROLL_STATUS,
  MIN_WORK_DAYS,
  MAX_WORK_DAYS,
  PAY_TIME_LABEL,
  WORK_REMINDER_HOURS,
  APPEAL_WINDOW_DAYS,
  BASIC_SALARY_RATIO,
  VENUE_JOB_NAMES,
  WAITER_JOB_NAMES,
  EDITABLE_SUBMISSION_STATUSES,
  refuseVenueTaskChange,
  nowIso,
  isVenueJobName,
  isWaiterJobName,
  normalizeWorkDays,
  mapJob,
  mapPrimaryWorkView,
  getActivePrimaryCycleForRoleWithApi,
  sortWorkStatusRows,
  mapTask,
  mapPayroll,
  mapPenalty,
  mapAppeal,
  normalizeLimit,
  normalizeDescription,
  stringifyArray,
  normalizeExternalServerIds,
  normalizeExternalServerCount,
  isLockedSubmission,
  insertWorkAuditLog,
} = require('./workModel');
const {
  createWorkPenaltyWithApi,
  calculatePayrollForJob,
  calculateLegacyPenaltyRefundAmount,
} = require('./legacyPayroll');
const {
  createWorkReminderRetryTracker,
  resetWorkReminderRetryStateForTests,
  processWorkReminders,
} = require('./workReminders');
const { sendWorkPenaltyAnnouncement, processWorkPenaltyAnnouncements } = require('./workPenaltyAnnouncements');
const {
  processExpiredWorkTasks,
  processExpiredPrimaryTasks,
  runPrimaryRoleCleanupAfterCommit,
  processDuePrimaryCycles,
  processPrimaryJobActivations,
  processDueJobs,
} = require('./workSweeps');

async function listJobs() {
  return {
    jobs: JOB_TYPES,
    minDays: MIN_WORK_DAYS,
    maxDays: MAX_WORK_DAYS,
    payTime: PAY_TIME_LABEL,
  };
}

async function captureLegacyJobBatch({ afterUserId = '', limit = 50 } = {}) {
  const batchSize = Math.min(Math.max(Number(limit) || 50, 1), 100);
  return withCoinTransaction((api) => {
    const users = api.all(
      "SELECT DISTINCT user_id FROM coin_jobs WHERE user_id > ? AND status IN ('active', 'failed') AND is_paid = 0 ORDER BY user_id ASC LIMIT ?",
      [afterUserId, batchSize]
    );
    let snapshotCount = 0;
    for (const user of users) {
      snapshotCount += captureLegacyJobsForUserWithApi(api, user.user_id, JOB_TYPES).length;
    }
    return {
      users: users.length,
      snapshots: snapshotCount,
      nextUserId: users.length === batchSize ? users[users.length - 1].user_id : null,
    };
  });
}

async function startJob(guildId, userId, jobName, days) {
  return withCoinTransaction((api) => selectPrimaryJobWithApi(api, {
    guildId, userId, jobName, workDays: normalizeWorkDays(days), jobTypes: JOB_TYPES,
  }));
}

async function startVenueJobs(guildId, userId, { days, chef = false, bartender = false, waiter = 'none' } = {}) {
  const selected = [
    chef ? '廚師' : null,
    bartender ? '調酒師' : null,
    waiter !== 'none' ? waiter : null,
  ].filter(Boolean);
  if (selected.length !== 1 || !VENUE_JOB_NAMES.includes(selected[0])) {
    throw new CoinServiceError('ONE_PRIMARY_JOB_REQUIRED', '每人只能選擇一種主職，請從場館職業中選一種。');
  }
  return startJob(guildId, userId, selected[0], days);
}

async function getActiveJob(guildId, userId) {
  return withCoinDatabase((api) => {
    const row = api.get(
      'SELECT * FROM coin_jobs WHERE guild_id = ? AND user_id = ? AND status = ? ORDER BY id ASC LIMIT 1',
      [guildId, userId, JOB_STATUS.ACTIVE]
    );
    return row ? mapJob(row) : null;
  });
}

async function getActiveJobs(guildId, userId) {
  return withCoinDatabase((api) => {
    const legacy = api.all(
      'SELECT * FROM coin_jobs WHERE guild_id = ? AND user_id = ? AND status = ? ORDER BY id ASC',
      [guildId, userId, JOB_STATUS.ACTIVE]
    ).map(mapJob);
    const primary = api.get('SELECT * FROM coin_primary_jobs_global WHERE user_id = ?', [userId]);
    if (primary?.state !== 'active') return legacy;
    const cycle = api.get('SELECT * FROM coin_primary_job_cycles WHERE cycle_id = ? AND user_id = ?',
      [primary.next_cycle_id, userId]);
    return [mapPrimaryWorkView(primary, cycle, guildId), ...legacy];
  });
}

async function getWorkStatus(guildId, userId) {
  return withCoinDatabase((api) => {
    const activeJobs = api
      .all(
      'SELECT * FROM coin_jobs WHERE guild_id = ? AND user_id = ? AND status = ? ORDER BY id ASC',
      [guildId, userId, JOB_STATUS.ACTIVE]
      )
      .map(mapJob);
    const primaryRow = api.get('SELECT * FROM coin_primary_jobs_global WHERE user_id = ?', [userId]);
    const primary = mapPrimary(primaryRow);
    const primaryCycle = primaryRow ? api.get(
      'SELECT * FROM coin_primary_job_cycles WHERE cycle_id = ? AND user_id = ?',
      [primaryRow.next_cycle_id, userId]
    ) : null;
    const currentCyclePayroll = primaryCycle ? api.get(
      'SELECT paid_amount, settled_at FROM coin_primary_cycle_payroll WHERE cycle_id = ?',
      [primaryCycle.cycle_id]
    ) : null;
    const primaryStatusView = mapPrimaryWorkView(primaryRow, primaryCycle ? {
      ...primaryCycle,
      paid_amount: currentCyclePayroll?.paid_amount ?? null,
      settled_at: currentCyclePayroll?.settled_at || null,
    } : null, guildId);
    const activeCycle = primary?.state === 'active' ? primaryCycle : null;
    const activePrimaryJob = primaryRow?.state === 'active'
      ? primaryStatusView : null;
    const latestPrimaryPayroll = api.get(
      'SELECT p.*, c.job_name, c.ends_at FROM coin_primary_cycle_payroll p JOIN coin_primary_job_cycles c ON c.cycle_id = p.cycle_id WHERE p.user_id = ? ORDER BY p.settled_at DESC LIMIT 1',
      [userId]
    );
    const latestPayroll = api.get(
      'SELECT * FROM coin_payroll_history WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
      [guildId, userId]
    );
    const tasks = api
      .all(
        `SELECT *
         FROM coin_work_tasks
         WHERE guild_id = ? AND user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 10`,
        [guildId, userId]
      )
      .map(mapTask);

    return {
      activeJob: activePrimaryJob || activeJobs[0] || null,
      activeJobs,
      activePrimaryJob,
      primaryStatusView,
      primary,
      activeCycle,
      latestPayroll: latestPayroll ? mapPayroll(latestPayroll) : null,
      latestPrimaryPayroll: latestPrimaryPayroll ? {
        cycleId: latestPrimaryPayroll.cycle_id,
        // The server the settled cycle was started in: the pay of a cycle started elsewhere is not shown to this one.
        sourceGuildId: latestPrimaryPayroll.source_guild_id,
        jobName: latestPrimaryPayroll.job_name,
        paidAmount: Number(latestPrimaryPayroll.paid_amount),
        grossAmount: Number(latestPrimaryPayroll.gross_amount),
        settledAt: latestPrimaryPayroll.settled_at,
      } : null,
      recentTasks: tasks,
    };
  });
}

async function getAllWorkStatuses(guildId, { limit = 10, visibleUserIds = null } = {}) {
  if (!visibleUserIds) {
    throw new CoinServiceError('WORK_VISIBILITY_REQUIRED', '全域工作總覽須先核對目前的伺服器成員名單。');
  }
  return withCoinDatabase((api) => {
    const legacy = api.all(
        `SELECT *
         FROM coin_jobs
         WHERE guild_id = ?
         ORDER BY
           CASE status WHEN 'active' THEN 0 WHEN 'paid' THEN 1 ELSE 2 END,
           updated_at DESC,
           id DESC
         LIMIT ?`,
        [guildId, normalizeLimit(limit)]
      ).map(mapJob);
    const visible = new Set(visibleUserIds);
    const primaryRows = api.all(
      `SELECT p.*, c.cycle_id AS cycle_cycle_id, c.user_id AS cycle_user_id,
              c.status AS cycle_status, c.ends_at AS cycle_ends_at,
              pay.paid_amount AS cycle_paid_amount, pay.settled_at AS cycle_settled_at
       FROM coin_primary_jobs_global p
       LEFT JOIN coin_primary_job_cycles c ON c.cycle_id = p.next_cycle_id
       LEFT JOIN coin_primary_cycle_payroll pay ON pay.cycle_id = c.cycle_id
       ORDER BY p.updated_at DESC, p.user_id ASC`
    );
    const primary = primaryRows
      .filter((row) => visible.has(row.user_id))
      .map((row) => mapPrimaryWorkView(row, row.cycle_cycle_id ? {
        cycle_id: row.cycle_cycle_id, user_id: row.cycle_user_id,
        status: row.cycle_status, ends_at: row.cycle_ends_at,
        paid_amount: row.cycle_paid_amount, settled_at: row.cycle_settled_at,
      } : null, guildId));
    return sortWorkStatusRows([...legacy, ...primary], limit);
  });
}

// Resigning is not offered: a started job always runs to the end of its chosen days and is then
// settled.  /work cancel replies with this text; cancelJob refuses with it.
const RESIGNATION_UNAVAILABLE_MESSAGE = '目前不開放辭職。已開始的工作會在選定的天數期滿時自動結算薪水並結束。';

async function cancelJob() {
  throw new CoinServiceError('WORK_CUTOVER_CANCEL_REVIEW', RESIGNATION_UNAVAILABLE_MESSAGE);
}

async function reportWork(
  guildId,
  userId,
  {
    taskId = null,
    taskType = 'work_report',
    description = '',
    noWorkAvailable = false,
    attachmentUrls = [],
    channelId = null,
    channelName = null,
    messageId = null,
    externalServerCount = 0,
    externalServerIds = [],
  } = {}
) {
  return withCoinTransaction((api) => {
    if (taskId != null) {
      if (!Number.isSafeInteger(Number(taskId)) || Number(taskId) <= 0 || noWorkAvailable) {
        throw new CoinServiceError('INVALID_LEGACY_TASK', '待辦 ID 不正確。');
      }
      const normalizedExternalServerIds = normalizeExternalServerIds(externalServerIds);
      const normalizedExternalServerCount = normalizedExternalServerIds.length
        ? normalizedExternalServerIds.length : normalizeExternalServerCount(externalServerCount);
      const completed = completeWorkTaskWithApi(api, {
        guildId, userId, taskId: Number(taskId), description,
        channelId, channelName, messageId, attachmentUrls,
        externalServerCount: normalizedExternalServerCount,
        externalServerIds: normalizedExternalServerIds,
      });
      const row = completed.task;
      return {
        job: completed.scope === 'legacy'
          ? mapJob(api.get('SELECT * FROM coin_jobs WHERE id = ?', [row.job_id]))
          : { id: null, globalCycleId: completed.cycle.cycle_id,
            jobName: completed.cycle.job_name, workDays: Number(completed.cycle.work_days),
            guildId: completed.cycle.source_guild_id, userId },
        task: mapTask(row), legacyCompletion: completed.scope === 'legacy',
      };
    }
    const settings = ensureGuildSettings(api, guildId);
    if (!settings.enabled) {
      throw new CoinServiceError('COIN_DISABLED', '這個伺服器的吉幣系統目前停用。');
    }
    const primary = api.get('SELECT * FROM coin_primary_jobs_global WHERE user_id = ?', [userId]);
    if (!primary || primary.state !== 'active') {
      throw new CoinServiceError(
        'WORK_CUTOVER_FROZEN',
        '切換期間不能新增工作回報；可用待辦 ID 完成切換前已有的任務。'
      );
    }
    const normalizedExternalServerIds = normalizeExternalServerIds(externalServerIds);
    const normalizedExternalServerCount = normalizedExternalServerIds.length
      ? normalizedExternalServerIds.length : normalizeExternalServerCount(externalServerCount);
    const result = createGlobalWorkTaskWithApi(api, {
      guildId, userId, description, taskType, noWorkAvailable, attachmentUrls,
      channelId, channelName, messageId,
      externalServerCount: normalizedExternalServerCount,
      externalServerIds: normalizedExternalServerIds, jobTypes: JOB_TYPES,
    });
    return {
      job: {
        id: null, globalCycleId: result.cycle.cycle_id, jobName: result.cycle.job_name,
        workDays: Number(result.cycle.work_days), guildId: result.cycle.source_guild_id, userId,
      },
      task: mapTask(result.task), legacyCompletion: false,
    };
  });
}

async function addPendingTask(guildId, userId, { taskType = 'admin_task', description, dueHours = WORK_REMINDER_HOURS } = {}) {
  return withCoinTransaction((api) => mapTask(createGlobalPendingTaskWithApi(api, {
    guildId, userId, taskType, description, dueHours: Number(dueHours), jobTypes: JOB_TYPES,
  })));
}

async function listWorkTasks(guildId, { userId = null, status = null, limit = 10 } = {}) {
  return withCoinDatabase((api) => {
    const params = [guildId];
    let where = 'WHERE guild_id = ?';

    if (userId) {
      where += ' AND user_id = ?';
      params.push(userId);
    }

    if (normalizeTaskStatus(status) === TASK_STATUS.CANCELED) {
      // Either spelling of the cancelled status (see LEGACY_TASK_CANCELED_SPELLING).
      where += ' AND status IN (?, ?)';
      params.push(TASK_STATUS.CANCELED, LEGACY_TASK_CANCELED_SPELLING);
    } else if (status) {
      where += ' AND status = ?';
      params.push(status);
    }

    params.push(normalizeLimit(limit));
    return api
      .all(
        `SELECT *
         FROM coin_work_tasks
         ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
        params
      )
      .map(mapTask);
  });
}

async function editWorkSubmission(
  guildId,
  actorUserId,
  submissionId,
  { description, attachmentUrls = null, externalServerCount = null, externalServerIds = null, canManage = false } = {}
) {
  return withCoinTransaction((api) => {
    const row = api.get('SELECT * FROM coin_work_tasks WHERE guild_id = ? AND id = ?', [guildId, submissionId]);

    if (!row) {
      throw new CoinServiceError('SUBMISSION_NOT_FOUND', '找不到這筆工作提交紀錄。');
    }

    if (row.user_id !== actorUserId && !canManage) {
      throw new CoinServiceError('NOT_OWN_SUBMISSION', '你只能修改自己的工作內容。');
    }
    refuseVenueTaskChange(row);
    if (row.global_cycle_id && !row.completed_at) {
      throw new CoinServiceError('PRIMARY_TASK_NOT_COMPLETED', '指派的主職待辦須先用 task-id 完成，才能修改提交內容。');
    }

    if (isLockedSubmission(row)) {
      throw new CoinServiceError('SUBMISSION_ALREADY_PAID', '這筆工作已經發薪，不能再修改。如有特殊情況，請聯絡管理員。');
    }

    if (row.status === TASK_STATUS.DELETED) {
      throw new CoinServiceError('SUBMISSION_DELETED', '這筆工作已經刪除，請重新提交新的工作內容。');
    }

    // Editing sends a submission (back) to review.  A task that was cancelled, expired or closed
    // by the system is not a submission: putting it back to pending would revive it as an open
    // obligation (reminders, overdue penalty) or turn an overdue close-out into payable work.
    if (!EDITABLE_SUBMISSION_STATUSES.has(normalizeTaskStatus(row.status))) {
      throw new CoinServiceError('SUBMISSION_NOT_EDITABLE', '這筆工作已取消、逾期或由小吉接手完成，不能再修改。');
    }

    const timestamp = nowIso();
    const updates = ['status = ?', 'updated_at = ?', 'reviewed_by = NULL', 'review_reason = NULL'];
    const params = [TASK_STATUS.PENDING, timestamp];

    if (description !== undefined && description !== null) {
      updates.push('description = ?');
      params.push(normalizeDescription(description));
    }

    if (attachmentUrls !== null) {
      updates.push('attachment_urls = ?');
      params.push(stringifyArray(attachmentUrls));
    }

    if (externalServerIds !== null || externalServerCount !== null) {
      const normalizedExternalServerIds = normalizeExternalServerIds(externalServerIds || []);
      const normalizedExternalServerCount = normalizedExternalServerIds.length
        ? normalizedExternalServerIds.length
        : normalizeExternalServerCount(externalServerCount || 0);

      if (normalizedExternalServerCount > 0 && row.job_name !== '翻譯官') {
        throw new CoinServiceError('EXTERNAL_SERVER_ONLY_TRANSLATOR', '只有翻譯官工作可以填寫外部伺服器加給。');
      }

      updates.push('external_server_count = ?', 'external_server_ids = ?');
      params.push(normalizedExternalServerCount, stringifyArray(normalizedExternalServerIds));
    }

    params.push(guildId, submissionId);
    api.run(`UPDATE coin_work_tasks SET ${updates.join(', ')} WHERE guild_id = ? AND id = ?`, params);

    insertWorkAuditLog(api, {
      guildId,
      operatorId: actorUserId,
      targetUserId: row.user_id,
      action: 'work:edit',
      reason: '修改工作內容',
      details: { submissionId, jobId: row.job_id, jobName: row.job_name },
      createdAt: timestamp,
    });

    return mapTask(api.get('SELECT * FROM coin_work_tasks WHERE guild_id = ? AND id = ?', [guildId, submissionId]));
  });
}

async function deleteWorkSubmission(
  guildId,
  actorUserId,
  submissionId,
  { reason = '使用者刪除工作內容', canManage = false } = {}
) {
  return withCoinTransaction((api) => {
    const row = api.get('SELECT * FROM coin_work_tasks WHERE guild_id = ? AND id = ?', [guildId, submissionId]);

    if (!row) {
      throw new CoinServiceError('SUBMISSION_NOT_FOUND', '找不到這筆工作提交紀錄。');
    }

    if (row.user_id !== actorUserId && !canManage) {
      throw new CoinServiceError('NOT_OWN_SUBMISSION', '你只能刪除自己的工作內容。');
    }
    refuseVenueTaskChange(row);
    if (row.global_cycle_id && !row.completed_at) {
      throw new CoinServiceError('PRIMARY_TASK_NOT_COMPLETED', '指派的主職待辦尚未完成，不能刪除以免遺失義務。');
    }

    if (isLockedSubmission(row)) {
      throw new CoinServiceError('SUBMISSION_ALREADY_PAID', '這筆工作已經發薪，不能再刪除。如有特殊情況，請聯絡管理員。');
    }

    if (row.status === TASK_STATUS.DELETED) {
      throw new CoinServiceError('SUBMISSION_DELETED', '這筆工作已經刪除。');
    }

    // Deleting would overwrite the status and review reason that record how the task ended (for
    // example an overdue close-out).  Penalties are kept apart and never depended on the task status.
    if (!EDITABLE_SUBMISSION_STATUSES.has(normalizeTaskStatus(row.status))) {
      throw new CoinServiceError('SUBMISSION_NOT_DELETABLE', '這筆工作已取消、逾期或由小吉接手完成，不能刪除。');
    }

    const timestamp = nowIso();
    api.run(
      `UPDATE coin_work_tasks
       SET status = ?, deleted_at = ?, updated_at = ?, review_reason = ?
       WHERE guild_id = ? AND id = ?`,
      [TASK_STATUS.DELETED, timestamp, timestamp, normalizeDescription(reason, '刪除工作內容'), guildId, submissionId]
    );

    insertWorkAuditLog(api, {
      guildId,
      operatorId: actorUserId,
      targetUserId: row.user_id,
      action: 'work:delete',
      reason,
      details: { submissionId, jobId: row.job_id, jobName: row.job_name },
      createdAt: timestamp,
    });

    return mapTask(api.get('SELECT * FROM coin_work_tasks WHERE guild_id = ? AND id = ?', [guildId, submissionId]));
  });
}

async function reviewWorkSubmission(guildId, reviewerId, submissionId, { action, reason = '' } = {}) {
  return withCoinTransaction((api) => {
    const row = api.get('SELECT * FROM coin_work_tasks WHERE guild_id = ? AND id = ?', [guildId, submissionId]);

    if (!row) {
      throw new CoinServiceError('SUBMISSION_NOT_FOUND', '找不到這筆工作提交紀錄。');
    }
    refuseVenueTaskChange(row, '場館任務由系統管理，不能審核。');
    if (row.global_cycle_id && !row.completed_at) {
      throw new CoinServiceError('PRIMARY_TASK_NOT_COMPLETED', '指派的主職待辦尚未完成，不能審核。');
    }

    if (isLockedSubmission(row)) {
      throw new CoinServiceError('SUBMISSION_ALREADY_PAID', '這筆工作已經發薪，不能再審核。');
    }

    if (row.status === TASK_STATUS.DELETED) {
      throw new CoinServiceError('SUBMISSION_DELETED', '這筆工作已被刪除，不能再審核。');
    }

    // Approving would count a cancelled, expired or system-closed task as work, and either action
    // would overwrite the reason it ended with.
    if (!EDITABLE_SUBMISSION_STATUSES.has(normalizeTaskStatus(row.status))) {
      throw new CoinServiceError('SUBMISSION_NOT_REVIEWABLE', '這筆工作已取消、逾期或由小吉接手完成，不能審核。');
    }

    const nextStatus = action === TASK_STATUS.APPROVED ? TASK_STATUS.APPROVED : TASK_STATUS.REJECTED;
    const timestamp = nowIso();
    api.run(
      `UPDATE coin_work_tasks
       SET status = ?, reviewed_by = ?, review_reason = ?, updated_at = ?
       WHERE guild_id = ? AND id = ?`,
      [nextStatus, reviewerId, normalizeDescription(reason, nextStatus === TASK_STATUS.APPROVED ? '審核通過' : '審核駁回'), timestamp, guildId, submissionId]
    );

    insertWorkAuditLog(api, {
      guildId,
      operatorId: reviewerId,
      targetUserId: row.user_id,
      action: nextStatus === TASK_STATUS.APPROVED ? 'work:approve' : 'work:reject',
      reason: reason || (nextStatus === TASK_STATUS.APPROVED ? '審核通過' : '審核駁回'),
      details: { submissionId, jobId: row.job_id, jobName: row.job_name },
      createdAt: timestamp,
    });

    return mapTask(api.get('SELECT * FROM coin_work_tasks WHERE guild_id = ? AND id = ?', [guildId, submissionId]));
  });
}

async function listPendingWorkSubmissions(guildId, { limit = 10 } = {}) {
  return listWorkTasks(guildId, { status: TASK_STATUS.PENDING, limit });
}

async function previewPayroll(guildId, { userId = null, limit = 10 } = {}) {
  return withCoinDatabase((api) => {
    const params = [guildId];
    let where = 'WHERE guild_id = ? AND status = ? AND is_paid = 0';
    params.push(JOB_STATUS.ACTIVE);

    if (userId) {
      where += ' AND user_id = ?';
      params.push(userId);
    }

    params.push(normalizeLimit(limit));
    return api
      .all(
        `SELECT *
         FROM coin_jobs
         ${where}
         ORDER BY pay_at ASC, id ASC
         LIMIT ?`,
        params
      )
      .map((row) => calculatePayrollForJob(api, row));
  });
}

async function getPayrollHistory(guildId, { userId = null, limit = 10 } = {}) {
  return withCoinDatabase((api) => {
    const params = [guildId];
    let where = 'WHERE guild_id = ?';

    if (userId) {
      where += ' AND user_id = ?';
      params.push(userId);
    }

    params.push(normalizeLimit(limit));
    return api
      .all(
        `SELECT *
         FROM coin_payroll_history
         ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
        params
      )
      .map(mapPayroll);
  });
}

async function getPrimaryPayrollHistory(userId, { limit = 10 } = {}) {
  return withCoinDatabase((api) => api.all(
    'SELECT p.*, c.job_name, c.starts_at, c.ends_at FROM coin_primary_cycle_payroll p JOIN coin_primary_job_cycles c ON c.cycle_id = p.cycle_id WHERE p.user_id = ? ORDER BY p.settled_at DESC LIMIT ?',
    [userId, normalizeLimit(limit)]
  ).map((row) => ({
    cycleId: row.cycle_id, jobName: row.job_name, grossAmount: Number(row.gross_amount),
    paidAmount: Number(row.paid_amount), payRatio: Number(row.pay_ratio),
    reason: row.settlement_reason, settledAt: row.settled_at,
  })));
}

async function listWorkPenalties(guildId, { userId = null, limit = 10 } = {}) {
  return withCoinDatabase((api) => {
    const params = [guildId];
    let where = 'WHERE guild_id = ?';
    if (userId) {
      where += ' AND user_id = ?';
      params.push(userId);
    }
    params.push(normalizeLimit(limit));
    return api
      .all(`SELECT * FROM coin_work_penalties ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, params)
      .map(mapPenalty);
  });
}

async function listPrimaryPenalties(userId, { limit = 10 } = {}) {
  return withCoinDatabase((api) => api.all(
    'SELECT p.* FROM coin_primary_cycle_penalties p WHERE p.user_id = ? ORDER BY p.created_at DESC,p.id DESC LIMIT ?',
    [userId, normalizeLimit(limit)]
  ).map((row) => ({
    id: Number(row.id), cycleId: row.cycle_id, taskId: Number(row.task_id),
    amount: Number(row.amount), status: row.status, reason: row.reason,
    appealDeadline: row.appeal_deadline, appliedAt: row.applied_at || null,
  })));
}

async function createPrimaryPenaltyAppeal(userId, penaltyId, { reason = '' } = {}) {
  return withCoinTransaction((api) => {
    const id = Number(penaltyId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new CoinServiceError('INVALID_PENALTY_ID', '扣薪 ID 不正確。');
    }
    const penalty = api.get('SELECT * FROM coin_primary_cycle_penalties WHERE id = ? AND user_id = ?', [id, userId]);
    if (!penalty) throw new CoinServiceError('PENALTY_NOT_FOUND', '找不到你的主職扣薪紀錄。');
    if (penalty.status !== 'active' || penalty.appeal_deadline < nowIso()) {
      throw new CoinServiceError('PENALTY_NOT_APPEALABLE', '這筆主職扣薪目前不能申訴。');
    }
    if (api.get(
      "SELECT 1 AS found FROM coin_primary_cycle_penalty_appeals WHERE penalty_id = ? AND status = 'pending' LIMIT 1",
      [id]
    )) throw new CoinServiceError('PENALTY_APPEAL_EXISTS', '這筆扣薪已有待審申訴。');
    const timestamp = nowIso();
    api.run(
      "INSERT INTO coin_primary_cycle_penalty_appeals (penalty_id,user_id,reason,status,created_at) VALUES (?,?,?,'pending',?)",
      [id, userId, normalizeDescription(reason, '未提供申訴事由'), timestamp]
    );
    const appealId = Number(api.get('SELECT last_insert_rowid() AS id').id);
    return { appealId, penaltyId: id };
  });
}

async function reviewPrimaryPenaltyAppeal(reviewerId, appealId, { action, reason = '' } = {}) {
  if (!isBotOwner(reviewerId)) {
    throw new CoinServiceError('OWNER_REQUIRED', '只有小吉擁有者可審核主職扣薪申訴。');
  }
  return withCoinTransaction((api) => reviewPrimaryPenaltyAppealWithApi(api, {
    reviewerId, appealId, action, reason, timestamp: nowIso(),
  }));
}

async function createWorkPenaltyAppeal(guildId, userId, penaltyId, { reason = '' } = {}) {
  return withCoinTransaction((api) => {
    const id = Number(penaltyId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new CoinServiceError('INVALID_PENALTY_ID', '扣薪 ID 不正確。');
    }

    const penaltyRow = api.get('SELECT * FROM coin_work_penalties WHERE guild_id = ? AND id = ?', [guildId, id]);
    if (!penaltyRow) {
      throw new CoinServiceError('PENALTY_NOT_FOUND', '找不到這筆扣薪紀錄。');
    }

    const penalty = mapPenalty(penaltyRow);
    if (penalty.userId !== userId) {
      throw new CoinServiceError('PENALTY_NOT_OWNED', '你只能申訴自己的扣薪紀錄。');
    }

    if (penalty.status !== PenaltyStatus.ACTIVE) {
      throw new CoinServiceError('PENALTY_NOT_APPEALABLE', '這筆扣薪紀錄目前不能申訴。');
    }

    if (new Date(penalty.appealDeadlineAt).getTime() < Date.now()) {
      throw new CoinServiceError('PENALTY_APPEAL_EXPIRED', '這筆扣薪紀錄已超過 14 天申訴期限。');
    }

    const existingAppeal = api.get(
      'SELECT * FROM coin_work_penalty_appeals WHERE guild_id = ? AND penalty_id = ? AND status = ? ORDER BY id DESC LIMIT 1',
      [guildId, id, AppealStatus.PENDING]
    );
    if (existingAppeal) {
      throw new CoinServiceError('PENALTY_APPEAL_EXISTS', '這筆扣薪已有待審核申訴。');
    }

    const timestamp = nowIso();
    api.run(
      `INSERT INTO coin_work_penalty_appeals
        (guild_id, user_id, penalty_id, reason, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [guildId, userId, id, normalizeDescription(reason, '未提供申訴事由'), AppealStatus.PENDING, timestamp, timestamp]
    );
    const appealId = Number(api.get('SELECT last_insert_rowid() AS id').id);
    insertWorkAuditLog(api, {
      guildId,
      operatorId: userId,
      targetUserId: userId,
      action: 'work:penalty-appeal',
      reason,
      details: { penaltyId: id, appealId },
      createdAt: timestamp,
    });

    return {
      penalty,
      appeal: mapAppeal(api.get('SELECT * FROM coin_work_penalty_appeals WHERE id = ?', [appealId])),
    };
  });
}

async function reviewWorkPenaltyAppeal(guildId, reviewerId, appealId, { action, reason = '' } = {}) {
  return withCoinTransaction((api) => {
    const id = Number(appealId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new CoinServiceError('INVALID_APPEAL_ID', '申訴 ID 不正確。');
    }

    const appealRow = api.get('SELECT * FROM coin_work_penalty_appeals WHERE guild_id = ? AND id = ?', [guildId, id]);
    if (!appealRow) {
      throw new CoinServiceError('APPEAL_NOT_FOUND', '找不到這筆申訴。');
    }

    const appeal = mapAppeal(appealRow);
    if (appeal.status !== AppealStatus.PENDING) {
      throw new CoinServiceError('APPEAL_ALREADY_REVIEWED', '這筆申訴已經審核過。');
    }

    const penaltyRow = api.get('SELECT * FROM coin_work_penalties WHERE guild_id = ? AND id = ?', [guildId, appeal.penaltyId]);
    if (!penaltyRow) {
      throw new CoinServiceError('PENALTY_NOT_FOUND', '找不到申訴對應的扣薪紀錄。');
    }

    const approve = action === AppealStatus.APPROVED;
    const timestamp = nowIso();
    api.run(
      `UPDATE coin_work_penalty_appeals
       SET status = ?, reviewed_by = ?, reviewed_at = ?, review_reason = ?, updated_at = ?
       WHERE guild_id = ? AND id = ?`,
      [approve ? AppealStatus.APPROVED : AppealStatus.REJECTED, reviewerId, timestamp, normalizeDescription(reason, approve ? '申訴通過' : '申訴駁回'), timestamp, guildId, id]
    );

    let refund = null;
    if (approve) {
      const penalty = mapPenalty(penaltyRow);
      api.run(
        `UPDATE coin_work_penalties
         SET status = ?, resolved_by = ?, resolved_at = ?, resolution_reason = ?, updated_at = ?
         WHERE guild_id = ? AND id = ?`,
        [PenaltyStatus.CANCELED, reviewerId, timestamp, normalizeDescription(reason, '申訴通過，取消扣薪。'), timestamp, guildId, penalty.id]
      );

      if (penalty.appliedAt && !penalty.refundedAt && penalty.penaltyAmount > 0) {
        const refundable = calculateLegacyPenaltyRefundAmount(api, penalty);
        if (refundable > 0) {
          const player = ensurePlayer(api, guildId, penalty.userId);
          const after = player.balance + refundable;
          mutateWalletWithApi(api, {
            guildId,
            userId: penalty.userId,
            type: TransactionType.WORK_PENALTY_REFUND,
            balanceDelta: refundable,
            totalEarnedDelta: refundable,
            operatorId: reviewerId,
            reason: `扣薪申訴通過，退還扣薪 #${penalty.id}`,
            metadata: { penaltyId: penalty.id, appealId: id },
            createdAt: timestamp,
          });
          refund = { amount: refundable, before: player.balance, after };
        }
        api.run(
          'UPDATE coin_work_penalties SET refunded_at = ?, updated_at = ? WHERE guild_id = ? AND id = ?',
          [timestamp, timestamp, guildId, penalty.id]
        );
      }
    }

    insertWorkAuditLog(api, {
      guildId,
      operatorId: reviewerId,
      targetUserId: appeal.userId,
      action: approve ? 'work:appeal-approved' : 'work:appeal-rejected',
      reason,
      details: { appealId: id, penaltyId: appeal.penaltyId, refund },
      createdAt: timestamp,
    });

    return {
      appeal: mapAppeal(api.get('SELECT * FROM coin_work_penalty_appeals WHERE guild_id = ? AND id = ?', [guildId, id])),
      penalty: mapPenalty(api.get('SELECT * FROM coin_work_penalties WHERE guild_id = ? AND id = ?', [guildId, appeal.penaltyId])),
      refund,
    };
  });
}

async function updateJobRoleId(guildId, jobId, roleId) {
  return withCoinTransaction((api) => {
    const timestamp = nowIso();
    api.run(
      'UPDATE coin_jobs SET job_role_id = ?, updated_at = ? WHERE guild_id = ? AND id = ?',
      [roleId || null, timestamp, guildId, jobId]
    );
  });
}

module.exports = {
  APPEAL_WINDOW_DAYS,
  AppealStatus,
  BASIC_SALARY_RATIO,
  JOB_STATUS,
  JOB_TYPES,
  PAYROLL_STATUS,
  PenaltyStatus,
  RESIGNATION_UNAVAILABLE_MESSAGE,
  TASK_STATUS,
  VENUE_JOB_NAMES,
  WAITER_JOB_NAMES,
  addPendingTask,
  captureLegacyJobBatch,
  cancelJob,
  createWorkPenaltyAppeal,
  createWorkPenaltyWithApi,
  deleteWorkSubmission,
  editWorkSubmission,
  getActiveJob,
  getActiveJobs,
  getActivePrimaryCycleForRoleWithApi,
  getAllWorkStatuses,
  getPayrollHistory,
  getPrimaryPayrollHistory,
  getWorkStatus,
  isVenueJobName,
  isWaiterJobName,
  listPendingWorkSubmissions,
  listWorkPenalties,
  listPrimaryPenalties,
  listJobs,
  listWorkTasks,
  previewPayroll,
  processDueJobs,
  processDuePrimaryCycles,
  runPrimaryRoleCleanupAfterCommit,
  processPrimaryJobActivations,
  processExpiredWorkTasks,
  processExpiredPrimaryTasks,
  processWorkPenaltyAnnouncements,
  sendWorkPenaltyAnnouncement,
  processWorkReminders,
  createWorkReminderRetryTracker,
  resetWorkReminderRetryStateForTests,
  reportWork,
  reviewWorkPenaltyAppeal,
  createPrimaryPenaltyAppeal,
  reviewPrimaryPenaltyAppeal,
  reviewWorkSubmission,
  startJob,
  startVenueJobs,
  updateJobRoleId,
};

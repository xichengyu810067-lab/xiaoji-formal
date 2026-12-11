// Work penalty announcements (work.penalty.announce), split out of workService.js in 1.3.7: the
// batch that posts each active penalty in its guild's channel through the public side-effect runtime
// with a source proof, until the penalty's appeal deadline, and records the posted message on the
// penalty. The code is unchanged; workService.js still exports processWorkPenaltyAnnouncements and
// sendWorkPenaltyAnnouncement.

const {
  normalizeWorkReminderTimestamp,
  withCoinDatabase,
  withCoinTransaction,
} = require('../economy/storage/coinDatabase');
const { ensureGuildSettings } = require('../economy/coinService');
const logger = require('../../utils/logger');
const { getPublicEffectRuntime, issuePenaltyGrant } = require('../../platform/publicEffectAdapter');
const {
  buildWorkPenaltyAnnouncementBody,
  consumeWorkPenaltySourceProof,
  proveWorkPenaltySourceWithApi,
} = require('../safety/workPenaltySource');
const { PenaltyStatus, mapPenalty, normalizeLimit } = require('./workModel');

// A penalty's created_at must name its offset (trailing Z or ±HH:MM, the work reminder rule);
// otherwise it has no source time and its announcement is never sent.
function buildPenaltySource(client, penalty) {
  const zonedCreatedAt = normalizeWorkReminderTimestamp(penalty?.createdAt);
  const sourceTimestampMs = zonedCreatedAt ? Date.parse(zonedCreatedAt) : Number.NaN;
  if (!client?.user?.id || !Number.isSafeInteger(sourceTimestampMs)) return null;
  return Object.freeze({
    purposeId: 'work.penalty.announce',
    sourceNamespace: 'db.coin_work_penalties',
    botId: String(client.user.id),
    guildId: String(penalty.guildId),
    penaltyId: Number(penalty.id),
    createdAt: String(penalty.createdAt),
    sourceTimestampMs,
  });
}

async function repairWorkPenaltyAnnouncement(penalty, result) {
  if (!result?.announcedAt || !result?.channelId || !result?.messageId) return false;
  return withCoinTransaction((api) => {
    const row = api.get('SELECT * FROM coin_work_penalties WHERE guild_id = ? AND id = ? AND created_at = ?',
      [penalty.guildId, penalty.id, penalty.createdAt]);
    if (!row) return false;
    if (row.announced_at) {
      return row.announced_at === result.announcedAt && row.announcement_channel_id === result.channelId &&
        row.announcement_message_id === result.messageId;
    }
    api.run(
      `UPDATE coin_work_penalties
       SET announced_at = ?, announcement_channel_id = ?, announcement_message_id = ?, updated_at = ?
       WHERE guild_id = ? AND id = ? AND created_at = ? AND announced_at IS NULL`,
      [result.announcedAt, result.channelId, result.messageId, result.announcedAt,
        penalty.guildId, penalty.id, penalty.createdAt]
    );
    return Number(api.get('SELECT changes() AS count')?.count || 0) === 1;
  });
}

// Whether the penalty's appeal deadline has passed on the penalty ledger's own clock: true,
// false, or null when the purpose is unavailable. A deadline that does not name its offset
// counts as passed (the announcement is never sent).
function penaltyAppealDeadlinePassed(runtime, penalty) {
  const ledgerNow = runtime.getObservedNow?.('work.penalty.announce') ?? null;
  if (!Number.isSafeInteger(ledgerNow)) return null;
  const deadline = normalizeWorkReminderTimestamp(penalty?.appealDeadlineAt);
  return !deadline || ledgerNow >= Date.parse(deadline);
}

// A penalty announcement goes out at most until the penalty's appeal deadline. Before it, a
// channel that cannot be sent to, or a full queue only delays it; after it, the announcement
// is terminal (computed from the source, nothing sent or written). A test-control stop leaves
// it unavailable, to be retried after the restart.
async function sendWorkPenaltyAnnouncement(client, penalty) {
  if (!client || penalty.announcedAt) return { kind: 'terminal', announced: false, dispatched: false };
  if (client.testControlRuntimeController?.isStopping?.()) {
    return { kind: 'unavailable', announced: false, dispatched: false };
  }
  const runtime = getPublicEffectRuntime();
  if (!client.user?.id || !runtime) return { kind: 'unavailable', announced: false, dispatched: false };
  const source = buildPenaltySource(client, penalty);
  if (!source) return { kind: 'terminal', reason: 'source_invalid', announced: false, dispatched: false };
  const existing = runtime.inspectSource(source);
  if (existing.kind === 'confirmed') {
    const repaired = await repairWorkPenaltyAnnouncement(penalty, existing.result);
    return { kind: 'confirmed', announced: repaired, dispatched: false };
  }
  if (existing.kind !== 'retryable_before_attempt') {
    return { kind: existing.kind, announced: false, dispatched: false };
  }
  const deadlinePassed = penaltyAppealDeadlinePassed(runtime, penalty);
  if (deadlinePassed === null) return { kind: 'unavailable', announced: false, dispatched: false };
  if (deadlinePassed) {
    return { kind: 'terminal', reason: 'appeal_deadline_passed', announced: false, dispatched: false };
  }

  const guild = await client.guilds.fetch(penalty.guildId).catch(() => null);
  if (!guild) return { kind: 'retryable_before_attempt', announced: false, dispatched: false };

  const settings = await withCoinDatabase((api) => ensureGuildSettings(api, penalty.guildId)).catch(() => null);
  const channelIds = [
    settings?.announcementChannelId,
    penalty.sourceChannelId,
    guild.systemChannelId,
  ].filter(Boolean);
  let channel = null;

  for (const channelId of channelIds) {
    channel = await guild.channels.fetch(channelId).catch(() => null);
    if (channel?.isTextBased?.() && (typeof channel.isSendable !== 'function' || channel.isSendable())) {
      break;
    }
  }

  if (!channel?.isTextBased?.()) {
    channel = guild.channels.cache.find((candidate) => candidate?.isTextBased?.() &&
      (typeof candidate.isSendable !== 'function' || candidate.isSendable())) || null;
  }

  if (!channel?.isTextBased?.()) {
    return { kind: 'retryable_before_attempt', announced: false, dispatched: false };
  }

  let body;
  try { body = buildWorkPenaltyAnnouncementBody(penalty); }
  catch { return { kind: 'terminal', announced: false, dispatched: false }; }
  const effect = Object.freeze({ purposeId: source.purposeId, action: 'work-penalty-message.create',
    target: String(channel.id), method: 'POST', route: `/channels/${channel.id}/messages`, body });
  const sourceProof = await withCoinTransaction((api) => proveWorkPenaltySourceWithApi(api,
    { ...source, effect })).catch(() => null);
  const grant = issuePenaltyGrant(sourceProof, effect);
  if (!grant) return { kind: 'terminal', announced: false, dispatched: false };
  const outcome = await runtime.dispatch(grant, effect, {
    beforeAttempt: (begin) => withCoinTransaction((api) => {
      if (client.testControlRuntimeController?.isStopping?.()) {
        throw Object.assign(new Error('PENALTY_STOPPING'), { unavailable: true });
      }
      const passed = penaltyAppealDeadlinePassed(runtime, penalty);
      if (passed === null) throw Object.assign(new Error('PENALTY_UNAVAILABLE'), { unavailable: true });
      if (passed) {
        throw Object.assign(new Error('PENALTY_APPEAL_DEADLINE_PASSED'), { terminal: true, code: 'appeal_deadline_passed' });
      }
      // The channel was lost meanwhile: only a delay, until the deadline.
      if (!channel?.isTextBased?.() ||
          (typeof channel.isSendable === 'function' && !channel.isSendable())) {
        throw Object.assign(new Error('PENALTY_SCOPE_UNAVAILABLE'), { deferred: true });
      }
      const finalProof = proveWorkPenaltySourceWithApi(api, { ...source, effect });
      if (!consumeWorkPenaltySourceProof(finalProof)) {
        throw Object.assign(new Error('PENALTY_SOURCE_REVOKED'), { terminal: true, code: 'source_revoked' });
      }
      begin();
    }),
  });
  if (outcome.kind !== 'confirmed') {
    if (outcome.kind === 'unknown') logger.warn(`發送工作扣薪公告結果不明：penalty=${penalty.id}`);
    // Discord refused the notice (a 4xx, recorded rejected): it was not posted and is not
    // sent again. Only the penalty ID and the fixed result code are logged.
    if (outcome.kind === 'terminal' && outcome.basis === 'durable') {
      logger.warn(`工作扣薪公告被 Discord 拒絕，不會重送：penalty=${penalty.id} code=${outcome.reason || 'effect_rejected'}`);
    }
    return { kind: outcome.kind, announced: false, dispatched: outcome.kind === 'unknown' };
  }
  const repaired = await repairWorkPenaltyAnnouncement(penalty, outcome.result);
  return { kind: 'confirmed', announced: repaired, dispatched: true };
}

const penaltyAnnouncementCursors = new Map();

async function processWorkPenaltyAnnouncements(client, {
  guildId = null,
  limit = 10,
} = {}) {
  const cursorKey = guildId || '*';
  const maxDispatches = normalizeLimit(limit, 10, 10);
  const loadRows = (cursor) => withCoinDatabase((api) => {
    const params = [PenaltyStatus.ACTIVE];
    let where = 'WHERE status = ? AND announced_at IS NULL';
    if (guildId) {
      where += ' AND guild_id = ?';
      params.push(guildId);
    }
    if (cursor) {
      where += ' AND (created_at > ? OR (created_at = ? AND id > ?))';
      params.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    params.push(250);
    return api
      .all(`SELECT * FROM coin_work_penalties ${where} ORDER BY created_at ASC, id ASC LIMIT ?`, params)
      .map(mapPenalty);
  });
  let rows = await loadRows(penaltyAnnouncementCursors.get(cursorKey) || null);
  if (rows.length === 0 && penaltyAnnouncementCursors.has(cursorKey)) {
    penaltyAnnouncementCursors.delete(cursorKey);
    rows = await loadRows(null);
  }

  let announced = 0;
  let dispatched = 0;
  for (const penalty of rows) {
    const source = buildPenaltySource(client, penalty);
    const state = getPublicEffectRuntime()?.inspectSource(source);
    if (state?.kind === 'retryable_before_attempt' && dispatched >= maxDispatches) continue;
    const result = await sendWorkPenaltyAnnouncement(client, penalty);
    if (result.dispatched) dispatched += 1;
    if (result.announced) announced += 1;
  }
  const last = rows.at(-1);
  if (last) penaltyAnnouncementCursors.set(cursorKey, { createdAt: last.createdAt, id: last.id });

  return { checked: rows.length, announced, dispatched };
}

module.exports = {
  sendWorkPenaltyAnnouncement,
  processWorkPenaltyAnnouncements,
};

const { withCoinDatabase, withCoinTransaction } = require('../economy/storage/coinDatabase');
const { getTaipeiDateKey } = require('../../utils/taipeiClock');
// The reward ledger was split out into src/systems/rewards (1.3.7); the error class and the input checks are shared.
const { FeaturePlatformError, parseJson, requireText, serializeJson } = require('../rewards/featurePlatformError');

const FEATURE_KEYS = Object.freeze([
  'word_chain',
  'number_chain',
  'daily_riddle',
  'daily_discussion',
  'conversation_style',
  'tetris',
  'number_match',
  'sudoku',
  'romance',
  'public_website',
  'status_website',
  'release_announcements',
]);

const FEATURE_HEALTH_STATUSES = Object.freeze(['normal', 'maintenance', 'broken']);
const FEATURE_USAGE_METRIC_KEYS = Object.freeze([
  'attempt',
  'accepted',
  'completed',
  'failed',
  'message',
  'reward',
  'announcement',
  'api_request',
]);
const MAX_OUTBOX_CLAIM_LIMIT = 100;

function requireFeatureKey(featureKey) {
  const normalized = requireText(featureKey, 'featureKey', 80);

  if (!/^[a-z][a-z0-9_]*$/.test(normalized)) {
    throw new FeaturePlatformError('INVALID_FEATURE_KEY', 'featureKey must use lowercase letters, digits, and underscores.');
  }

  return normalized;
}

function requireDate(value, fieldName = 'date') {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw new FeaturePlatformError('INVALID_ARGUMENT', `${fieldName} must be a valid date.`);
  }

  return date;
}

function toIso(value = new Date(), fieldName = 'date') {
  return requireDate(value, fieldName).toISOString();
}

function mapGuildSetting(row, featureKey = null, guildId = null) {
  if (!row) {
    return {
      guildId,
      featureKey,
      enabled: false,
      channelId: null,
      config: {},
      persisted: false,
      createdAt: null,
      updatedAt: null,
    };
  }

  return {
    guildId: row.guild_id,
    featureKey: row.feature_key,
    enabled: Number(row.enabled) === 1,
    channelId: row.channel_id || null,
    config: parseJson(row.config_json, 'feature_guild_settings.config_json'),
    persisted: true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapOutbox(row) {
  if (!row) {
    return null;
  }

  return {
    id: Number(row.id),
    guildId: row.guild_id,
    featureKey: row.feature_key,
    eventType: row.event_type,
    dedupeKey: row.dedupe_key,
    payload: parseJson(row.payload_json, 'feature_outbox.payload_json'),
    status: row.status,
    availableAt: row.available_at,
    attemptCount: Number(row.attempt_count),
    claimedBy: row.claimed_by || null,
    claimedAt: row.claimed_at || null,
    leaseUntil: row.lease_until || null,
    deliveredAt: row.delivered_at || null,
    lastError: row.last_error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Transaction-scoped ports for features that keep state of their own in their settings row (the chains keep the
// reaction authority in config_json) or that schedule work from it (the daily events). They run on the caller's
// api, so the read and the write commit or roll back together with the caller's own rows.

// The stored row as it is, config_json not parsed (a chain reads it with its own parser), or nothing.
function getGuildFeatureSettingRowWithApi(api, guildId, featureKey) {
  return api.get('SELECT * FROM feature_guild_settings WHERE guild_id = ? AND feature_key = ?', [guildId, featureKey]);
}

// Inserts the row or, when it exists, replaces enabled, channel_id, config_json and updated_at; created_at is only
// written by the insert, so an existing row keeps its own.
function upsertGuildFeatureSettingWithApi(api, { guildId, featureKey, enabled, channelId, configJson, createdAt, updatedAt }) {
  api.run(
    `INSERT INTO feature_guild_settings
      (guild_id, feature_key, enabled, channel_id, config_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, feature_key) DO UPDATE SET
       enabled = excluded.enabled,
       channel_id = excluded.channel_id,
       config_json = excluded.config_json,
       updated_at = excluded.updated_at`,
    [guildId, featureKey, enabled ? 1 : 0, channelId, configJson, createdAt, updatedAt]
  );
}

// The guilds where the feature is enabled with a channel, by guild id; guildId narrows it to one guild.
function listEnabledFeatureChannelsWithApi(api, featureKey, { guildId = null } = {}) {
  return api.all(
    `SELECT guild_id, channel_id, updated_at FROM feature_guild_settings
     WHERE feature_key = ? AND enabled = 1 AND channel_id IS NOT NULL${guildId ? ' AND guild_id = ?' : ''}
     ORDER BY guild_id`,
    guildId ? [featureKey, guildId] : [featureKey]
  );
}

async function getGuildFeatureSetting(guildId, featureKey) {
  const normalizedGuildId = requireText(guildId, 'guildId', 80);
  const normalizedFeatureKey = requireFeatureKey(featureKey);

  return withCoinDatabase((api) => {
    const row = getGuildFeatureSettingRowWithApi(api, normalizedGuildId, normalizedFeatureKey);
    return mapGuildSetting(row, normalizedFeatureKey, normalizedGuildId);
  });
}

async function listGuildFeatureSettings(guildId) {
  const normalizedGuildId = requireText(guildId, 'guildId', 80);

  return withCoinDatabase((api) => {
    const rows = api.all('SELECT * FROM feature_guild_settings WHERE guild_id = ? ORDER BY feature_key', [normalizedGuildId]);
    const stored = new Map(rows.map((row) => [row.feature_key, mapGuildSetting(row)]));
    const known = FEATURE_KEYS.map(
      (featureKey) => stored.get(featureKey) || mapGuildSetting(null, featureKey, normalizedGuildId)
    );
    const custom = rows.filter((row) => !FEATURE_KEYS.includes(row.feature_key)).map(mapGuildSetting);
    return [...known, ...custom];
  });
}

async function setGuildFeatureSetting(guildId, featureKey, changes = {}) {
  const normalizedGuildId = requireText(guildId, 'guildId', 80);
  const normalizedFeatureKey = requireFeatureKey(featureKey);

  const transactionResult = await withCoinTransaction((api) => {
    const current = getGuildFeatureSettingRowWithApi(api, normalizedGuildId, normalizedFeatureKey);
    if (Object.prototype.hasOwnProperty.call(changes, 'enabled') && typeof changes.enabled !== 'boolean') {
      throw new FeaturePlatformError('INVALID_ARGUMENT', 'enabled must be a boolean.');
    }

    const enabled = Object.prototype.hasOwnProperty.call(changes, 'enabled')
      ? changes.enabled === true
      : Number(current?.enabled || 0) === 1;
    const channelId = Object.prototype.hasOwnProperty.call(changes, 'channelId')
      ? changes.channelId == null || changes.channelId === ''
        ? null
        : requireText(changes.channelId, 'channelId', 80)
      : current?.channel_id || null;
    const chainFeature = normalizedFeatureKey === 'word_chain' || normalizedFeatureKey === 'number_chain';
    const explicitDisable = Object.prototype.hasOwnProperty.call(changes, 'enabled') && changes.enabled === false;
    const explicitEnable = Object.prototype.hasOwnProperty.call(changes, 'enabled') && changes.enabled === true;
    let effectiveEnabled = enabled;
    let effectiveChannelId = channelId;
    let fenceOpenFailed = false;
    let currentConfig;
    if (chainFeature) {
      const { closeFence, readChainConfig } = require('../safety/chainReactionFence');
      const parsed = readChainConfig(current?.config_json || '{}');
      if (!parsed.valid) {
        if (!explicitDisable) {
          throw new FeaturePlatformError('CORRUPT_DATA', 'feature_guild_settings.config_json contains invalid chain configuration.');
        }
        currentConfig = {};
        closeFence({ featureKey: normalizedFeatureKey, guildId: normalizedGuildId });
      } else {
        currentConfig = parsed.config;
      }
    } else {
      currentConfig = parseJson(current?.config_json || '{}', 'feature_guild_settings.config_json');
    }
    let nextConfig = Object.prototype.hasOwnProperty.call(changes, 'config') ? changes.config : currentConfig;
    if (chainFeature) {
      const { closeFence, openFence, preserveReservedConfig, readChainConfig, revokeMetadata } = require('../safety/chainReactionFence');
      if (Object.prototype.hasOwnProperty.call(changes, 'config')) {
        const replacement = readChainConfig(changes.config);
        if (!replacement.valid) throw new FeaturePlatformError('INVALID_JSON', 'config must be a JSON object.');
        nextConfig = replacement.config;
      }
      nextConfig = preserveReservedConfig(currentConfig, nextConfig);
      const versionKey = normalizedFeatureKey === 'word_chain' ? 'corpusVersion' : 'parserVersion';
      if (currentConfig[versionKey] !== undefined && nextConfig[versionKey] === undefined) {
        nextConfig[versionKey] = currentConfig[versionKey];
      }
      const previousEnabled = Number(current?.enabled || 0) === 1;
      const previousChannelId = current?.channel_id || null;
      const shouldRevoke = (previousEnabled && !enabled) ||
        (previousChannelId && channelId && previousChannelId !== channelId);
      if (shouldRevoke) {
        const metadata = currentConfig._chainReaction;
        const closed = closeFence({ featureKey: normalizedFeatureKey, guildId: normalizedGuildId,
          channelId: previousChannelId, generation: metadata?.generation });
        if (closed.kind === 'failed') nextConfig._chainReaction = revokeMetadata(metadata);
        else if (metadata) nextConfig._chainReaction = revokeMetadata(metadata);
      }
      if (enabled && (explicitEnable || !previousEnabled || previousChannelId !== channelId)) {
        const table = normalizedFeatureKey === 'word_chain' ? 'text_chain_sessions' : 'number_chain_sessions';
        const session = api.get(`SELECT id, channel_id, created_at FROM ${table}
          WHERE guild_id = ? AND channel_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1`,
          [normalizedGuildId, channelId]);
        if (session) {
          const opened = openFence({ featureKey: normalizedFeatureKey, guildId: normalizedGuildId,
            channelId, sessionId: Number(session.id), sessionCreatedAt: session.created_at });
          if (opened.metadata) nextConfig._chainReaction = opened.metadata;
          else fenceOpenFailed = true;
        } else {
          fenceOpenFailed = true;
        }
        if (fenceOpenFailed) {
          effectiveEnabled = false;
          effectiveChannelId = null;
          delete nextConfig._chainReaction;
        }
      }
    }
    const configJson = serializeJson(nextConfig, 'config');
    const timestamp = toIso(changes.now || new Date(), 'now');

    upsertGuildFeatureSettingWithApi(api, { guildId: normalizedGuildId, featureKey: normalizedFeatureKey,
      enabled: effectiveEnabled, channelId: effectiveChannelId, configJson,
      createdAt: current?.created_at || timestamp, updatedAt: timestamp });

    return { fenceOpenFailed, setting: mapGuildSetting(
      getGuildFeatureSettingRowWithApi(api, normalizedGuildId, normalizedFeatureKey)
    ) };
  });
  if (transactionResult.fenceOpenFailed) {
    throw new FeaturePlatformError('REACTION_FENCE_OPEN_FAILED', 'Chain reaction safety state could not be opened; the feature remains disabled.');
  }
  return transactionResult.setting;
}

function enqueueFeatureOutboxWithApi(api, {
  guildId,
  featureKey,
  eventType,
  dedupeKey,
  payload = {},
  availableAt = new Date(),
  now = new Date(),
}) {
  const normalizedGuildId = requireText(guildId, 'guildId', 80);
  const normalizedFeatureKey = requireFeatureKey(featureKey);
  const normalizedEventType = requireText(eventType, 'eventType', 80);
  const normalizedDedupeKey = requireText(dedupeKey, 'dedupeKey', 200);
  const payloadJson = serializeJson(payload, 'payload');
  const availableAtIso = toIso(availableAt, 'availableAt');
  const timestamp = toIso(now, 'now');

  api.run(
      `INSERT INTO feature_outbox
        (guild_id, feature_key, event_type, dedupe_key, payload_json, available_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id, feature_key, event_type, dedupe_key) DO NOTHING`,
      [
        normalizedGuildId,
        normalizedFeatureKey,
        normalizedEventType,
        normalizedDedupeKey,
        payloadJson,
        availableAtIso,
        timestamp,
        timestamp,
      ]
  );
  const inserted = Number(api.get('SELECT changes() AS count')?.count || 0) === 1;
  const row = api.get(
      `SELECT * FROM feature_outbox
       WHERE guild_id = ? AND feature_key = ? AND event_type = ? AND dedupe_key = ?`,
      [normalizedGuildId, normalizedFeatureKey, normalizedEventType, normalizedDedupeKey]
  );
  return { alreadyEnqueued: !inserted, event: mapOutbox(row) };
}

async function enqueueFeatureOutbox(input) {
  return withCoinTransaction((api) => enqueueFeatureOutboxWithApi(api, input));
}

async function claimFeatureOutbox({ workerId, eventType = null, featureKey = null, limit = 25, leaseMs = 60_000, now = new Date() }) {
  const normalizedWorkerId = requireText(workerId, 'workerId', 120);
  const normalizedEventType = eventType == null ? null : requireText(eventType, 'eventType', 80);
  const normalizedFeatureKey = featureKey == null ? null : requireFeatureKey(featureKey);

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OUTBOX_CLAIM_LIMIT) {
    throw new FeaturePlatformError('INVALID_CLAIM_LIMIT', `limit must be from 1 to ${MAX_OUTBOX_CLAIM_LIMIT}.`);
  }

  if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 24 * 60 * 60 * 1000) {
    throw new FeaturePlatformError('INVALID_LEASE', 'leaseMs must be from 1000 to 86400000.');
  }

  const claimedAt = requireDate(now, 'now');
  const claimedAtIso = claimedAt.toISOString();
  const leaseUntilIso = new Date(claimedAt.getTime() + leaseMs).toISOString();

  return withCoinTransaction((api) => {
    api.run(
      `UPDATE feature_outbox
       SET status = 'pending', claimed_by = NULL, claimed_at = NULL, lease_until = NULL, updated_at = ?
       WHERE status = 'processing' AND lease_until <= ?${normalizedFeatureKey ? ' AND feature_key = ?' : ''}`,
      normalizedFeatureKey ? [claimedAtIso, claimedAtIso, normalizedFeatureKey] : [claimedAtIso, claimedAtIso]
    );
    const filters = [];
    const filterParams = [claimedAtIso];
    if (normalizedEventType) { filters.push('event_type = ?'); filterParams.push(normalizedEventType); }
    if (normalizedFeatureKey) { filters.push('feature_key = ?'); filterParams.push(normalizedFeatureKey); }
    filterParams.push(limit);
    const candidates = api.all(
      `SELECT id FROM feature_outbox
       WHERE status = 'pending' AND available_at <= ?${filters.length ? ` AND ${filters.join(' AND ')}` : ''}
       ORDER BY available_at ASC, id ASC
       LIMIT ?`,
      filterParams
    );

    for (const candidate of candidates) {
      api.run(
        `UPDATE feature_outbox
         SET status = 'processing', attempt_count = attempt_count + 1,
             claimed_by = ?, claimed_at = ?, lease_until = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
        [normalizedWorkerId, claimedAtIso, leaseUntilIso, claimedAtIso, candidate.id]
      );
    }

    if (candidates.length === 0) {
      return [];
    }

    const placeholders = candidates.map(() => '?').join(', ');
    return api
      .all(`SELECT * FROM feature_outbox WHERE id IN (${placeholders}) ORDER BY available_at ASC, id ASC`, candidates.map((row) => row.id))
      .map(mapOutbox);
  });
}

async function markFeatureOutboxDelivered(id, { workerId, now = new Date() }) {
  const eventId = Number(id);
  const normalizedWorkerId = requireText(workerId, 'workerId', 120);
  const timestamp = toIso(now, 'now');

  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    throw new FeaturePlatformError('INVALID_OUTBOX_ID', 'id must be a positive integer.');
  }

  return withCoinTransaction((api) => {
    api.run(
      `UPDATE feature_outbox
       SET status = 'delivered', delivered_at = ?, claimed_by = NULL, claimed_at = NULL,
           lease_until = NULL, last_error = NULL, updated_at = ?
       WHERE id = ? AND status = 'processing' AND claimed_by = ? AND lease_until > ?`,
      [timestamp, timestamp, eventId, normalizedWorkerId, timestamp]
    );
    const updated = Number(api.get('SELECT changes() AS count')?.count || 0) === 1;
    const event = api.get('SELECT * FROM feature_outbox WHERE id = ?', [eventId]);
    if (updated && event) recoverOutboxHealth(api, event.feature_key, timestamp);
    return { updated, event: mapOutbox(event) };
  });
}

// A dead letter marks its feature broken (deadLetterFeatureOutbox). Once an event of the same feature is delivered again
// the feature works, so that mark is lifted; a broken mark set for any other reason stays.
function recoverOutboxHealth(api, featureKey, timestamp) {
  api.run(
    `UPDATE feature_health SET status = 'normal', detail = NULL, updated_at = ?
     WHERE feature_key = ? AND status = 'broken' AND detail LIKE 'outbox dead letter:%'`,
    [timestamp, featureKey]
  );
}

async function markFeatureOutboxDeliveredByDedupe({ guildId, featureKey, eventType, dedupeKey, now = new Date() }) {
  const normalizedGuildId = requireText(guildId, 'guildId', 80);
  const normalizedFeatureKey = requireFeatureKey(featureKey);
  const normalizedEventType = requireText(eventType, 'eventType', 80);
  const normalizedDedupeKey = requireText(dedupeKey, 'dedupeKey', 200);
  const timestamp = toIso(now, 'now');
  return withCoinTransaction((api) => {
    api.run(
      `UPDATE feature_outbox
       SET status = 'delivered', delivered_at = ?, claimed_by = NULL, claimed_at = NULL,
           lease_until = NULL, last_error = NULL, updated_at = ?
       WHERE guild_id = ? AND feature_key = ? AND event_type = ? AND dedupe_key = ?
         AND status = 'pending'`,
      [timestamp, timestamp, normalizedGuildId, normalizedFeatureKey, normalizedEventType, normalizedDedupeKey]
    );
    const updated = Number(api.get('SELECT changes() AS count')?.count || 0) === 1;
    if (updated) recoverOutboxHealth(api, normalizedFeatureKey, timestamp);
    return { updated };
  });
}

// uncounted: the attempt this claim added is given back (the event was not tried, for
// example because its feature was unavailable), so it never moves the event toward its
// attempt limit.
async function retryFeatureOutbox(id, { workerId, error, delayMs = 0, now = new Date(), uncounted = false }) {
  const eventId = Number(id);
  const normalizedWorkerId = requireText(workerId, 'workerId', 120);
  const retryAt = requireDate(now, 'now');

  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    throw new FeaturePlatformError('INVALID_OUTBOX_ID', 'id must be a positive integer.');
  }

  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 7 * 24 * 60 * 60 * 1000) {
    throw new FeaturePlatformError('INVALID_RETRY_DELAY', 'delayMs must be from 0 to 604800000.');
  }

  if (typeof uncounted !== 'boolean') {
    throw new FeaturePlatformError('INVALID_RETRY_COUNT', 'uncounted must be a boolean.');
  }

  const timestamp = retryAt.toISOString();
  const availableAt = new Date(retryAt.getTime() + delayMs).toISOString();
  const lastError = String(error instanceof Error ? error.message : error || 'delivery failed').slice(0, 500);

  return withCoinTransaction((api) => {
    api.run(
      `UPDATE feature_outbox
       SET status = 'pending', available_at = ?, claimed_by = NULL, claimed_at = NULL,
           lease_until = NULL, last_error = ?, updated_at = ?,
           attempt_count = CASE WHEN ? = 1 AND attempt_count > 0 THEN attempt_count - 1 ELSE attempt_count END
       WHERE id = ? AND status = 'processing' AND claimed_by = ? AND lease_until > ?`,
      [availableAt, lastError, timestamp, uncounted ? 1 : 0, eventId, normalizedWorkerId, timestamp]
    );
    const updated = Number(api.get('SELECT changes() AS count')?.count || 0) === 1;
    return { updated, event: mapOutbox(api.get('SELECT * FROM feature_outbox WHERE id = ?', [eventId])) };
  });
}

// affectsHealth: false closes the event without marking its feature broken (an event that
// only aged out says nothing about the feature).
async function deadLetterFeatureOutbox(id, { workerId, error, reason, now = new Date(), affectsHealth = true }) {
  const eventId = Number(id);
  const normalizedWorkerId = requireText(workerId, 'workerId', 120);
  const timestamp = toIso(now, 'now');
  const deadLetterReason = requireText(reason, 'reason', 120);
  const lastError = String(error instanceof Error ? error.message : error || 'delivery failed').slice(0, 500);

  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    throw new FeaturePlatformError('INVALID_OUTBOX_ID', 'id must be a positive integer.');
  }

  if (typeof affectsHealth !== 'boolean') {
    throw new FeaturePlatformError('INVALID_DEAD_LETTER_HEALTH', 'affectsHealth must be a boolean.');
  }

  return withCoinTransaction((api) => {
    const event = api.get(
      `SELECT * FROM feature_outbox
       WHERE id = ? AND status = 'processing' AND claimed_by = ? AND lease_until > ?`,
      [eventId, normalizedWorkerId, timestamp]
    );
    if (!event) return { updated: false, event: null };

    api.run(
      `INSERT INTO feature_outbox_dead_letters
        (original_event_id, guild_id, feature_key, event_type, dedupe_key, payload_json, attempt_count, last_error, dead_letter_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(original_event_id) DO NOTHING`,
      [
        event.id,
        event.guild_id,
        event.feature_key,
        event.event_type,
        event.dedupe_key,
        event.payload_json,
        event.attempt_count,
        lastError,
        deadLetterReason,
        timestamp,
      ]
    );
    const inserted = Number(api.get('SELECT changes() AS count')?.count || 0) === 1;
    if (!inserted) return { updated: false, event: mapOutbox(event) };

    if (affectsHealth) {
      api.run(
        `INSERT INTO feature_health (feature_key, status, detail, updated_at)
         VALUES (?, 'broken', ?, ?)
         ON CONFLICT(feature_key) DO UPDATE SET status = excluded.status, detail = excluded.detail, updated_at = excluded.updated_at`,
        [event.feature_key, `outbox dead letter: ${deadLetterReason}`.slice(0, 500), timestamp]
      );
    }
    api.run('DELETE FROM feature_outbox WHERE id = ?', [eventId]);
    return { updated: true, event: mapOutbox(event) };
  });
}

// Closes, as dead letters, the waiting events of one feature and event type that were
// created at or before createdBefore (wall clock): pending events, and claims whose lease
// has run out. Oldest first, at most `limit` per call; the feature's health is not changed.
// For a feature that cannot judge its events on its own clock right now (for example while
// its ✅ ledger is unavailable), so its events do not pile up without end.
async function expireFeatureOutbox({ featureKey, eventType, createdBefore, reason = 'expired', error = null,
  limit = 25, now = new Date() }) {
  const normalizedFeatureKey = requireFeatureKey(featureKey);
  const normalizedEventType = requireText(eventType, 'eventType', 80);
  const cutoff = toIso(createdBefore, 'createdBefore');
  const deadLetterReason = requireText(reason, 'reason', 120);
  const timestamp = toIso(now, 'now');
  const lastError = String(error instanceof Error ? error.message : error || deadLetterReason).slice(0, 500);

  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OUTBOX_CLAIM_LIMIT) {
    throw new FeaturePlatformError('INVALID_EXPIRE_LIMIT', `limit must be from 1 to ${MAX_OUTBOX_CLAIM_LIMIT}.`);
  }

  return withCoinTransaction((api) => {
    const events = api.all(
      `SELECT * FROM feature_outbox
       WHERE feature_key = ? AND event_type = ? AND created_at <= ?
         AND (status = 'pending' OR (status = 'processing' AND lease_until <= ?))
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
      [normalizedFeatureKey, normalizedEventType, cutoff, timestamp, limit]
    );
    let expired = 0;
    for (const event of events) {
      api.run(
        `INSERT INTO feature_outbox_dead_letters
          (original_event_id, guild_id, feature_key, event_type, dedupe_key, payload_json, attempt_count, last_error, dead_letter_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(original_event_id) DO NOTHING`,
        [
          event.id,
          event.guild_id,
          event.feature_key,
          event.event_type,
          event.dedupe_key,
          event.payload_json,
          event.attempt_count,
          lastError,
          deadLetterReason,
          timestamp,
        ]
      );
      if (Number(api.get('SELECT changes() AS count')?.count || 0) !== 1) continue;
      api.run('DELETE FROM feature_outbox WHERE id = ?', [event.id]);
      expired += 1;
    }
    return { expired };
  });
}

async function recordFeatureUsage(featureKey, metricKey, increment = 1, now = new Date()) {
  const normalizedFeatureKey = requireFeatureKey(featureKey);
  const normalizedMetricKey = requireText(metricKey, 'metricKey', 80);

  if (!FEATURE_USAGE_METRIC_KEYS.includes(normalizedMetricKey)) {
    throw new FeaturePlatformError(
      'INVALID_USAGE_METRIC',
      `metricKey must be one of: ${FEATURE_USAGE_METRIC_KEYS.join(', ')}.`
    );
  }

  if (!Number.isSafeInteger(increment) || increment < 1 || increment > 1_000_000) {
    throw new FeaturePlatformError('INVALID_USAGE_INCREMENT', 'increment must be from 1 to 1000000.');
  }

  const usageDate = getTaipeiDateKey(now);
  const timestamp = toIso(now, 'now');

  return withCoinTransaction((api) => {
    api.run(
      `INSERT INTO feature_usage_daily (usage_date, feature_key, metric_key, usage_count, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(usage_date, feature_key, metric_key) DO UPDATE SET
         usage_count = usage_count + excluded.usage_count,
         updated_at = excluded.updated_at`,
      [usageDate, normalizedFeatureKey, normalizedMetricKey, increment, timestamp]
    );
    const row = api.get(
      'SELECT * FROM feature_usage_daily WHERE usage_date = ? AND feature_key = ? AND metric_key = ?',
      [usageDate, normalizedFeatureKey, normalizedMetricKey]
    );
    return {
      usageDate: row.usage_date,
      featureKey: row.feature_key,
      metricKey: row.metric_key,
      usageCount: Number(row.usage_count),
      updatedAt: row.updated_at,
    };
  });
}

async function listFeatureUsageForDate(usageDate) {
  const normalizedDate = String(usageDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    throw new FeaturePlatformError('INVALID_ARGUMENT', 'usageDate must use YYYY-MM-DD.');
  }

  return withCoinDatabase((api) =>
    api.all(
      `SELECT feature_key, metric_key, usage_count, updated_at
       FROM feature_usage_daily
       WHERE usage_date = ?
       ORDER BY feature_key, metric_key`,
      [normalizedDate]
    ).map((row) => ({
      usageDate: normalizedDate,
      featureKey: row.feature_key,
      metricKey: row.metric_key,
      usageCount: Number(row.usage_count),
      updatedAt: row.updated_at,
    }))
  );
}

// The usage rows of every day from sinceDate (YYYY-MM-DD, Taipei) on, oldest first; with featureKeyPrefix only the
// features whose key starts with it (a prefix compare, so "_" is not a wildcard).
async function listFeatureUsageSince(sinceDate, { featureKeyPrefix = null } = {}) {
  const normalizedDate = String(sinceDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    throw new FeaturePlatformError('INVALID_ARGUMENT', 'sinceDate must use YYYY-MM-DD.');
  }
  const prefix = featureKeyPrefix === null ? null : String(featureKeyPrefix);

  return withCoinDatabase((api) =>
    api.all(
      `SELECT usage_date, feature_key, metric_key, usage_count
       FROM feature_usage_daily
       WHERE usage_date >= ?${prefix === null ? '' : ' AND substr(feature_key, 1, ?) = ?'}
       ORDER BY usage_date, feature_key, metric_key`,
      prefix === null ? [normalizedDate] : [normalizedDate, prefix.length, prefix]
    ).map((row) => ({
      usageDate: row.usage_date,
      featureKey: row.feature_key,
      metricKey: row.metric_key,
      usageCount: Number(row.usage_count),
    }))
  );
}

async function setFeatureHealth(featureKey, status, { detail = null, now = new Date() } = {}) {
  const normalizedFeatureKey = requireFeatureKey(featureKey);

  if (!FEATURE_HEALTH_STATUSES.includes(status)) {
    throw new FeaturePlatformError('INVALID_HEALTH_STATUS', `status must be one of: ${FEATURE_HEALTH_STATUSES.join(', ')}.`);
  }

  const normalizedDetail = detail == null || detail === '' ? null : requireText(detail, 'detail', 500);
  const timestamp = toIso(now, 'now');

  return withCoinTransaction((api) => {
    api.run(
      `INSERT INTO feature_health (feature_key, status, detail, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(feature_key) DO UPDATE SET
         status = excluded.status,
         detail = excluded.detail,
         updated_at = excluded.updated_at`,
      [normalizedFeatureKey, status, normalizedDetail, timestamp]
    );
    const row = api.get('SELECT * FROM feature_health WHERE feature_key = ?', [normalizedFeatureKey]);
    return {
      featureKey: row.feature_key,
      status: row.status,
      detail: row.detail || null,
      updatedAt: row.updated_at,
    };
  });
}

async function listFeatureHealth() {
  return withCoinDatabase((api) =>
    api.all('SELECT * FROM feature_health ORDER BY feature_key').map((row) => ({
      featureKey: row.feature_key,
      status: row.status,
      detail: row.detail || null,
      updatedAt: row.updated_at,
    }))
  );
}

module.exports = {
  FEATURE_HEALTH_STATUSES,
  FEATURE_KEYS,
  FEATURE_USAGE_METRIC_KEYS,
  FeaturePlatformError,
  claimFeatureOutbox,
  deadLetterFeatureOutbox,
  enqueueFeatureOutbox,
  enqueueFeatureOutboxWithApi,
  expireFeatureOutbox,
  getGuildFeatureSetting,
  getGuildFeatureSettingRowWithApi,
  listFeatureHealth,
  listFeatureUsageForDate,
  listFeatureUsageSince,
  listEnabledFeatureChannelsWithApi,
  listGuildFeatureSettings,
  markFeatureOutboxDelivered,
  markFeatureOutboxDeliveredByDedupe,
  recordFeatureUsage,
  retryFeatureOutbox,
  setFeatureHealth,
  setGuildFeatureSetting,
  upsertGuildFeatureSettingWithApi,
};

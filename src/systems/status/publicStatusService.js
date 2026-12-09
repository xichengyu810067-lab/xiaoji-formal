const packageJson = require('../../../package.json');
const { PUBLIC_FEATURE_CATALOG } = require('../../platform/catalogs/statusData');
const { getTaipeiDateKey } = require('../../utils/taipeiClock');
const logger = require('../../utils/logger');
const { serviceStatus } = require('../../platform/serviceHealth');
const { buildCommandStatuses } = require('../../platform/publicCommandStatus');
const {
  listFeatureHealth,
  listFeatureUsageForDate,
  recordFeatureUsage,
} = require('../../services/featurePlatformService');

const PUBLIC_STATUS_SCHEMA_VERSION = 1;
const PUBLIC_USAGE_FEATURE_KEY = 'public_website';
const PUBLIC_USAGE_METRIC_KEY = 'accepted';

const publicFeatureCatalogByKey = new Map(PUBLIC_FEATURE_CATALOG.map((feature) => [feature.key, feature]));

function publicFeature(key, attributes = {}) {
  const feature = publicFeatureCatalogByKey.get(key);
  if (!feature) throw new Error(`Unknown public feature catalog key: ${key}`);
  return Object.freeze({ ...feature, ...attributes });
}

const PUBLIC_FEATURES = Object.freeze([
  // services: the outside services a feature needs (serviceHealth.js). serviceBrokenOnly: the feature still works in some
  // way without the service (chat falls back to another provider), so only a failing service lowers it, not a missing one.
  publicFeature('core_chat', { type: 'ready', critical: true, services: ['claude'], serviceBrokenOnly: true }),
  publicFeature('welcome', { commands: ['set-welcome'] }),
  publicFeature('reminder', { commands: ['remind'] }),
  publicFeature('calendar', { commands: ['calendar'] }),
  publicFeature('poll', { commands: ['poll'] }),
  publicFeature('weather', { commands: ['weather'], services: ['weather'] }),
  publicFeature('economy', { commands: ['coins', 'daily', 'economy'], critical: true, requiresDatabase: true }),
  publicFeature('word_chain', { commands: ['board', 'word-chain'], healthKey: 'word_chain' }),
  publicFeature('number_chain', { commands: ['board', 'number-chain'], healthKey: 'number_chain' }),
  publicFeature('daily_riddle', { commands: ['board', 'daily-riddle'], healthKey: 'daily_riddle' }),
  publicFeature('daily_discussion', { commands: ['daily-discussion'], healthKey: 'daily_discussion' }),
  publicFeature('chat_style', { commands: ['chat-style'], healthKey: 'conversation_style' }),
  publicFeature('romance', { commands: ['romance'], healthKey: 'romance' }),
  publicFeature('student', { commands: ['student'], services: ['claude'] }),
  publicFeature('memory', { commands: ['memory'], services: ['memory_store'] }),
  publicFeature('image_reading', { type: 'ready', services: ['claude'] }),
  publicFeature('web_search', { type: 'ready', services: ['claude'] }),
  // The solo games are played in Discord through /board (soloDiscordRuntime.js). Nothing reports their health on its own;
  // the maintenance rows (game_server_disabled) the retired web game server left behind are deleted whenever the coin
  // database opens (staleGameHealthCleanup.js), so a row for these keys is one an operator set and is shown like any other.
  publicFeature('tetris', { commands: ['board'], healthKey: 'tetris' }),
  publicFeature('number_match', { commands: ['board'], healthKey: 'number_match' }),
  publicFeature('sudoku', { commands: ['board'], healthKey: 'sudoku' }),
  publicFeature('official_website', { healthKey: 'public_website', staticReady: true }),
  publicFeature('status_website', { healthKey: 'status_website', staticReady: true }),
]);

const PUBLIC_STATUS_DETAILS = Object.freeze({
  normal: '功能目前可使用',
  maintenance: '功能正在維護或尚未啟用',
  broken: '功能目前發生異常',
});

function isClientReady(client) {
  try {
    return typeof client?.isReady === 'function' ? client.isReady() : Boolean(client?.readyAt);
  } catch (_error) {
    return false;
  }
}

function areCommandsLoaded(client, commandNames = []) {
  return commandNames.length > 0 && commandNames.every((commandName) => client?.commands?.has?.(commandName));
}

function normalizeHealthRows(rows) {
  const allowedStatuses = new Set(['normal', 'maintenance', 'broken']);
  const map = new Map();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.featureKey !== 'string' || !allowedStatuses.has(row.status)) continue;
    map.set(row.featureKey, {
      status: row.status,
      updatedAt: Number.isFinite(Date.parse(row.updatedAt)) ? new Date(row.updatedAt).toISOString() : null,
    });
  }

  return map;
}

function getProbeStatus(feature, client, ready) {
  if (feature.pending) return 'maintenance';
  if (feature.type === 'ready') return ready ? 'normal' : 'broken';
  if (!ready) return 'maintenance';
  if (feature.staticReady) return 'normal';
  return areCommandsLoaded(client, feature.commands) ? 'normal' : 'broken';
}

// What the protected side effects say about a feature's card (welcome, word_chain,
// number_chain; see src/systems/safety/ledgerAlerts.js): maintenance under the kill switch
// or a test-control policy, broken when its ledger failed closed or stopped while
// running, or null. It can only lower a card that would otherwise be normal.
function protectedEffectStatus(client, key) {
  try {
    const status = client?.protectedEffects?.featureStatus?.(key);
    return status === 'broken' || status === 'maintenance' ? status : null;
  } catch {
    return null;
  }
}

// broken when a service the feature needs keeps failing; maintenance when one is not configured (unless the feature
// works without it); null otherwise.
function serviceFeatureStatus(feature, nowMs) {
  const statuses = (feature.services || []).map((service) => serviceStatus(service, nowMs));
  if (statuses.includes('broken')) return 'broken';
  if (!feature.serviceBrokenOnly && statuses.includes('maintenance')) return 'maintenance';
  return null;
}

function buildFeatureStatuses(
  client,
  healthRows,
  { healthAvailable = true, databaseAvailable = healthAvailable, now = new Date() } = {}
) {
  const ready = isClientReady(client);
  const health = normalizeHealthRows(healthRows);

  return PUBLIC_FEATURES.map((feature) => {
    const override = feature.healthKey ? health.get(feature.healthKey) : null;
    const probeStatus = getProbeStatus(feature, client, ready);
    let status = probeStatus;

    if (override?.status === 'broken' || override?.status === 'maintenance') {
      status = override.status;
    } else if (override?.status === 'normal' && probeStatus === 'normal') {
      status = 'normal';
    }

    if (status === 'normal') status = protectedEffectStatus(client, feature.key) || status;
    // What really happened when the outside services were called (serviceHealth.js).
    if (status === 'normal') status = serviceFeatureStatus(feature, now.getTime()) || status;

    if (!healthAvailable && feature.healthKey && status === 'normal') {
      status = 'maintenance';
    }
    if (feature.requiresHealth && !override && status === 'normal') {
      status = 'maintenance';
    }
    if (!databaseAvailable && feature.requiresDatabase && status === 'normal') {
      status = 'maintenance';
    }

    return {
      key: feature.key,
      name: feature.name,
      category: feature.category,
      status,
      detail: PUBLIC_STATUS_DETAILS[status],
      updatedAt: override?.updatedAt || now.toISOString(),
      critical: Boolean(feature.critical),
    };
  });
}

function summarizeFeatures(features) {
  return features.reduce(
    (summary, feature) => {
      summary[feature.status] += 1;
      return summary;
    },
    { normal: 0, maintenance: 0, broken: 0 }
  );
}

function getOverallBotStatus(client, features, commands = []) {
  if (!isClientReady(client)) return 'outage';
  if (features.some((feature) => feature.critical && feature.status === 'broken')) return 'outage';
  if (features.some((feature) => feature.status === 'broken')) return 'degraded';
  if (commands.some((command) => command.status === 'broken')) return 'degraded';
  if (features.some((feature) => feature.critical && feature.status === 'maintenance')) return 'degraded';
  return 'operational';
}

function getTodayInteractionCount(rows) {
  const row = (Array.isArray(rows) ? rows : []).find(
    (item) => item?.featureKey === PUBLIC_USAGE_FEATURE_KEY && item?.metricKey === PUBLIC_USAGE_METRIC_KEY
  );
  return Number.isSafeInteger(row?.usageCount) && row.usageCount >= 0 ? row.usageCount : 0;
}

async function loadPublicStatusData(now, { healthReader = listFeatureHealth, usageReader = listFeatureUsageForDate } = {}) {
  const usageDate = getTaipeiDateKey(now);
  const [healthResult, usageResult] = await Promise.allSettled([healthReader(), usageReader(usageDate)]);

  return {
    usageDate,
    healthRows: healthResult.status === 'fulfilled' ? healthResult.value : [],
    healthAvailable: healthResult.status === 'fulfilled',
    usageRows: usageResult.status === 'fulfilled' ? usageResult.value : [],
    usageAvailable: usageResult.status === 'fulfilled',
  };
}

// The number of servers the bot is in, from the guilds its Discord connection holds. Only a number: no server name or id
// leaves the bot. It is null (unknown) until the connection is ready, so a start that has not received its servers yet is
// not reported as "0 servers".
function readAdoptedCount(client) {
  const size = client?.guilds?.cache?.size;
  return client?.isReady?.() === true && Number.isSafeInteger(size) && size >= 0 ? size : null;
}

// How many of those servers joined the bot on each Taipei calendar day, from the time Discord reports for each one
// (guild.joinedTimestamp): [{ date: 'YYYY-MM-DD', count }], the oldest day first, one entry per day. Dates and numbers only,
// never a name or an id. It is null (unknown) rather than a guess when the count itself is unknown, when any one server has
// no join time, or when the servers it went through are not the adoptedCount, so the homepage never draws a chart that does
// not add up to its number. A server the bot left is not in the cache, so the list says "the servers still here, by join day"
// and not what each past day was; a server that was removed and invited again counts on the day it was invited again.
// A status worker that predates this field rejects the whole snapshot for it, so the worker is deployed first.
function readJoinedByDay(client, adoptedCount) {
  if (adoptedCount === null) return null;
  const guilds = client?.guilds?.cache;
  if (typeof guilds?.values !== 'function') return null;
  const perDay = new Map();
  let seen = 0;
  for (const guild of guilds.values()) {
    const joinedAt = guild?.joinedTimestamp;
    if (!Number.isSafeInteger(joinedAt) || joinedAt <= 0 || Number.isNaN(new Date(joinedAt).getTime())) return null;
    const date = getTaipeiDateKey(new Date(joinedAt));
    perDay.set(date, (perDay.get(date) || 0) + 1);
    seen += 1;
  }
  if (seen !== adoptedCount || seen === 0) return null;
  return [...perDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, count]) => ({ date, count }));
}

async function buildPublicStatusSnapshot(client, { now = new Date(), healthReader, usageReader } = {}) {
  const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? new Date(now.getTime()) : new Date();
  const data = await loadPublicStatusData(safeNow, { healthReader, usageReader });
  const databaseAvailable = data.healthAvailable && data.usageAvailable;
  const features = buildFeatureStatuses(client, data.healthRows, {
    healthAvailable: data.healthAvailable,
    databaseAvailable,
    now: safeNow,
  });
  // Every public slash command and subcommand (src/platform/publicCommandStatus.js). A status worker older than this list rejects
  // a snapshot with it, so the worker is deployed first.
  const commands = buildCommandStatuses(client, features, { databaseAvailable, now: safeNow });
  const adoptedCount = readAdoptedCount(client);
  return {
    schemaVersion: PUBLIC_STATUS_SCHEMA_VERSION,
    updatedAt: safeNow.toISOString(),
    timezone: 'Asia/Taipei',
    bot: {
      status: getOverallBotStatus(client, features, commands),
      version: packageJson.version,
      latencyMs: null,
    },
    // The worker is deployed before the bot that sends joinedByDay: a worker without it rejects the snapshot.
    guilds: {
      adoptedCount,
      joinedByDay: readJoinedByDay(client, adoptedCount),
    },
    usage: {
      date: data.usageDate,
      todayInteractions: null,
      available: false,
    },
    summary: summarizeFeatures(features),
    features,
    commands,
  };
}

// Watches the public feature statuses and reports a change (a feature that became broken or under maintenance, or
// recovered) to onChange([{ key, name, from, to }]). The first check only records the starting point, so a restart
// does not report every feature. A new status must hold on several checks in a row before it is reported: a feature
// that gets worse on 3 (about 3 minutes, one check a minute), a recovery on 2. A status that goes back before then is
// never reported, so a short trouble that is over before anyone is told sends neither a notice nor its recovery.
const CHECKS_TO_REPORT_WORSE = 3;
const CHECKS_TO_REPORT_RECOVERY = 2;

function createFeatureStatusWatcher({ client, onChange, build = buildPublicStatusSnapshot } = {}) {
  let reported = null;
  const pending = new Map();
  return async function check(now = new Date()) {
    const snapshot = await build(client, { now });
    const current = new Map(snapshot.features.map((feature) => [feature.key, feature]));
    if (!reported) {
      reported = new Map([...current].map(([key, feature]) => [key, feature.status]));
      return [];
    }
    const changes = [];
    for (const [key, feature] of current) {
      const before = reported.get(key);
      if (feature.status === before) {
        pending.delete(key);
        continue;
      }
      const seen = pending.get(key)?.status === feature.status ? pending.get(key).checks + 1 : 1;
      const needed = feature.status === 'normal' ? CHECKS_TO_REPORT_RECOVERY : CHECKS_TO_REPORT_WORSE;
      if (seen < needed) {
        pending.set(key, { status: feature.status, checks: seen });
        continue;
      }
      pending.delete(key);
      reported.set(key, feature.status);
      changes.push({ key, name: feature.name, from: before ?? null, to: feature.status });
    }
    if (changes.length && typeof onChange === 'function') {
      try {
        await onChange(changes);
      } catch (_error) {
        logger.warn('[STATUS_WATCH] A feature status change could not be reported.');
      }
    }
    return changes;
  };
}

async function buildPublicOverviewSnapshot(client, options = {}) {
  const snapshot = await buildPublicStatusSnapshot(client, options);
  return {
    schemaVersion: snapshot.schemaVersion,
    updatedAt: snapshot.updatedAt,
    timezone: snapshot.timezone,
    bot: snapshot.bot,
    guilds: snapshot.guilds,
    usage: snapshot.usage,
    summary: snapshot.summary,
  };
}

async function recordPublicInteraction(now = new Date(), { recorder = recordFeatureUsage, loggerImpl = logger } = {}) {
  try {
    await recorder(PUBLIC_USAGE_FEATURE_KEY, PUBLIC_USAGE_METRIC_KEY, 1, now);
    return true;
  } catch (_error) {
    loggerImpl.warn('[PUBLIC_STATUS] Interaction aggregate update failed.');
    return false;
  }
}

module.exports = {
  CHECKS_TO_REPORT_RECOVERY,
  CHECKS_TO_REPORT_WORSE,
  createFeatureStatusWatcher,
  PUBLIC_FEATURES,
  PUBLIC_STATUS_SCHEMA_VERSION,
  PUBLIC_USAGE_FEATURE_KEY,
  PUBLIC_USAGE_METRIC_KEY,
  buildFeatureStatuses,
  buildPublicOverviewSnapshot,
  buildPublicStatusSnapshot,
  recordPublicInteraction,
};

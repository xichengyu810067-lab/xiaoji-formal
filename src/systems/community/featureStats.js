'use strict';

// How often each slash command ran, for the owner's statistics panel (src/services is frozen, so it lives here). One counter per command and day, kept in the
// same daily usage table as the public interaction total (feature_usage_daily): the feature key is "cmd_<command>"
// (hyphens become underscores) and the metric is "completed" when the command ran to its end or "failed" when it threw.
// Only counts are kept: no user, server, channel or option is stored.

const {
  listFeatureUsageSince,
  recordFeatureUsage,
} = require('../../services/featurePlatformService');
const { PUBLIC_USAGE_FEATURE_KEY, PUBLIC_USAGE_METRIC_KEY } = require('../../services/publicStatusService');
const { getTaipeiDateKey } = require('../../utils/taipeiClock');
const logger = require('../../utils/logger');

const COMMAND_FEATURE_PREFIX = 'cmd_';
const DAY_MS = 24 * 60 * 60 * 1000;
const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/u;

// The feature key of a command, or null for a name that is not a command name.
function commandFeatureKey(commandName) {
  const name = String(commandName || '').trim().toLowerCase();
  return COMMAND_NAME_PATTERN.test(name) ? `${COMMAND_FEATURE_PREFIX}${name.replaceAll('-', '_')}` : null;
}

// Counts one run of a command. Never throws: statistics are not worth failing a command for.
async function recordCommandUsage(commandName, completed, { recorder = recordFeatureUsage, now = new Date(), loggerImpl = logger } = {}) {
  const key = commandFeatureKey(commandName);
  if (!key) return false;
  try {
    await recorder(key, completed ? 'completed' : 'failed', 1, now);
    return true;
  } catch (_error) {
    loggerImpl.warn('[FEATURE_STATS] A command run could not be counted.');
    return false;
  }
}

// The statistics of the last `days` days (today included), in Taipei time:
//   { days, from, to, totalInteractions, byDay: [{ date, count }], commands: [{ key, completed, failed, total }],
//     firstCommandDate }
// commands is most used first; firstCommandDate is the first day that has any per-command count (null when none), which
// is later than `from` for a period that reaches back before the counting began. A day without a count is 0.
async function buildFeatureStats({ days = 7, now = new Date(), reader = listFeatureUsageSince } = {}) {
  const span = Math.min(Math.max(Math.trunc(Number(days)) || 1, 1), 90);
  const to = getTaipeiDateKey(now);
  const from = getTaipeiDateKey(new Date(now.getTime() - (span - 1) * DAY_MS));
  const rows = await reader(from);

  const perDay = new Map();
  const perCommand = new Map();
  let firstCommandDate = null;
  for (const row of rows) {
    if (row.usageDate < from || row.usageDate > to) continue;
    if (row.featureKey === PUBLIC_USAGE_FEATURE_KEY && row.metricKey === PUBLIC_USAGE_METRIC_KEY) {
      perDay.set(row.usageDate, (perDay.get(row.usageDate) || 0) + row.usageCount);
    } else if (row.featureKey.startsWith(COMMAND_FEATURE_PREFIX) && ['completed', 'failed'].includes(row.metricKey)) {
      const entry = perCommand.get(row.featureKey) || { key: row.featureKey, completed: 0, failed: 0, total: 0 };
      entry[row.metricKey] += row.usageCount;
      entry.total += row.usageCount;
      perCommand.set(row.featureKey, entry);
      if (firstCommandDate === null || row.usageDate < firstCommandDate) firstCommandDate = row.usageDate;
    }
  }

  const byDay = [];
  for (let offset = span - 1; offset >= 0; offset -= 1) {
    const date = getTaipeiDateKey(new Date(now.getTime() - offset * DAY_MS));
    byDay.push({ date, count: perDay.get(date) || 0 });
  }
  return {
    days: span,
    from,
    to,
    totalInteractions: byDay.reduce((sum, day) => sum + day.count, 0),
    byDay,
    commands: [...perCommand.values()].sort((left, right) => right.total - left.total || left.key.localeCompare(right.key)),
    firstCommandDate,
  };
}

// "/set-welcome" for the key "cmd_set_welcome": the command of that name the bot has, or the key as a name.
function commandNameOfKey(key, knownCommandNames = []) {
  const known = [...knownCommandNames].find((name) => commandFeatureKey(name) === key);
  return known || String(key).slice(COMMAND_FEATURE_PREFIX.length).replaceAll('_', '-');
}

module.exports = {
  COMMAND_FEATURE_PREFIX,
  buildFeatureStats,
  commandFeatureKey,
  commandNameOfKey,
  recordCommandUsage,
};

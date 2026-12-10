'use strict';

// How often each command ran (src/systems/community/featureStats.js): counting a run, reading a period back, and the
// real daily usage table underneath.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoji-feature-stats-'));
process.env.COIN_DB_PATH = path.join(root, 'synthetic.sqlite');

const { initializeNewCoinDatabase, resetCoinDatabaseForTests } = require('../src/systems/economy/storage/coinDatabase');
const { listFeatureUsageSince, recordFeatureUsage } = require('../src/systems/community/featurePlatformService');
const { recordPublicInteraction } = require('../src/systems/status/publicStatusService');
const {
  buildFeatureStats,
  commandFeatureKey,
  commandNameOfKey,
  recordCommandUsage,
} = require('../src/systems/community/featureStats');

test.before(async () => {
  await initializeNewCoinDatabase({ expectedPath: process.env.COIN_DB_PATH });
});
test.after(() => {
  resetCoinDatabaseForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

const silent = { warn: () => {}, info: () => {}, error: () => {} };
// 2026-11-30 12:00 in Taipei.
const NOW = new Date('2026-11-30T04:00:00Z');
const at = (days) => new Date(NOW.getTime() - days * 24 * 60 * 60_000);

// ---- counting --------------------------------------------------------------------------------

test('a command name becomes a feature key, and anything that is not a command name does not', () => {
  assert.equal(commandFeatureKey('daily'), 'cmd_daily');
  assert.equal(commandFeatureKey('set-welcome'), 'cmd_set_welcome');
  assert.equal(commandFeatureKey('  Chat-Style '), 'cmd_chat_style');
  for (const bad of ['', null, undefined, '1abc', 'a b', 'x'.repeat(33), 'drop;table', '../x']) {
    assert.equal(commandFeatureKey(bad), null, String(bad));
  }
  assert.equal(commandNameOfKey('cmd_set_welcome', ['set-welcome', 'daily']), 'set-welcome');
  assert.equal(commandNameOfKey('cmd_old_thing', ['daily']), 'old-thing');
});

test('a run is counted as completed or failed, only a count with no user in it, and never throws', async () => {
  const calls = [];
  const recorder = async (...args) => { calls.push(args); };
  assert.equal(await recordCommandUsage('set-welcome', true, { recorder, now: NOW }), true);
  assert.equal(await recordCommandUsage('daily', false, { recorder, now: NOW }), true);
  assert.deepEqual(calls, [['cmd_set_welcome', 'completed', 1, NOW], ['cmd_daily', 'failed', 1, NOW]]);

  assert.equal(await recordCommandUsage('not a name', true, { recorder }), false);
  assert.equal(calls.length, 2);
  assert.equal(await recordCommandUsage('daily', true, { recorder: async () => { throw new Error('db locked'); }, loggerImpl: silent }), false);
});

// ---- reading a period ------------------------------------------------------------------------

function row(usageDate, featureKey, metricKey, usageCount) {
  return { usageDate, featureKey, metricKey, usageCount };
}

const ROWS = [
  row('2026-11-24', 'public_website', 'accepted', 10),
  row('2026-11-25', 'cmd_daily', 'completed', 3),
  row('2026-11-27', 'public_website', 'accepted', 40),
  row('2026-11-27', 'cmd_daily', 'completed', 20),
  row('2026-11-27', 'cmd_daily', 'failed', 2),
  row('2026-11-27', 'cmd_board', 'completed', 22),
  row('2026-11-30', 'public_website', 'accepted', 5),
  row('2026-11-30', 'cmd_board', 'completed', 1),
  row('2026-11-30', 'cmd_set_welcome', 'completed', 1),
  row('2026-11-30', 'economy', 'accepted', 99),          // another feature's counter: not a command
  row('2026-11-30', 'cmd_daily', 'reward', 7),            // a metric a command does not have
];

test('a period gives the interaction total, a count for every day, and the commands most used first', async () => {
  const seen = [];
  const stats = await buildFeatureStats({ days: 7, now: NOW, reader: async (from) => { seen.push(from); return ROWS; } });

  assert.deepEqual(seen, ['2026-11-24']);
  assert.deepEqual([stats.days, stats.from, stats.to], [7, '2026-11-24', '2026-11-30']);
  assert.equal(stats.totalInteractions, 55);
  assert.deepEqual(stats.byDay.map((day) => `${day.date}:${day.count}`), [
    '2026-11-24:10', '2026-11-25:0', '2026-11-26:0', '2026-11-27:40', '2026-11-28:0', '2026-11-29:0', '2026-11-30:5',
  ]);
  assert.deepEqual(stats.commands, [
    { key: 'cmd_board', completed: 23, failed: 0, total: 23 },
    { key: 'cmd_daily', completed: 23, failed: 2, total: 25 },
    { key: 'cmd_set_welcome', completed: 1, failed: 0, total: 1 },
  ].sort((a, b) => b.total - a.total || a.key.localeCompare(b.key)));
  assert.equal(stats.commands[0].key, 'cmd_daily');
  assert.equal(stats.firstCommandDate, '2026-11-25');
});

test('today and the last 30 days read the same rows through their own window', async () => {
  const today = await buildFeatureStats({ days: 1, now: NOW, reader: async () => ROWS });
  assert.deepEqual([today.from, today.to, today.totalInteractions], ['2026-11-30', '2026-11-30', 5]);
  assert.deepEqual(today.commands.map((entry) => entry.key), ['cmd_board', 'cmd_set_welcome']);
  assert.equal(today.byDay.length, 1);

  const month = await buildFeatureStats({ days: 30, now: NOW, reader: async () => ROWS });
  assert.equal(month.byDay.length, 30);
  assert.equal(month.from, '2026-11-01');
  assert.equal(month.totalInteractions, 55);
});

test('an empty period is zeros, the length is kept in range, and a day outside the window is ignored', async () => {
  const empty = await buildFeatureStats({ days: 7, now: NOW, reader: async () => [] });
  assert.deepEqual([empty.totalInteractions, empty.commands, empty.firstCommandDate], [0, [], null]);
  assert.equal((await buildFeatureStats({ days: 0, now: NOW, reader: async () => [] })).days, 1);
  assert.equal((await buildFeatureStats({ days: 9999, now: NOW, reader: async () => [] })).days, 90);
  assert.equal((await buildFeatureStats({ days: 'x', now: NOW, reader: async () => [] })).days, 1);

  const stale = await buildFeatureStats({ days: 1, now: NOW, reader: async () => [row('2026-11-01', 'cmd_daily', 'completed', 9), row('2026-12-05', 'cmd_daily', 'completed', 9)] });
  assert.deepEqual(stale.commands, []);
});

test('the Taipei day decides which day a count belongs to', async () => {
  // 2026-11-29 17:00 UTC is already 2026-11-30 in Taipei.
  const late = new Date('2026-11-29T17:00:00Z');
  assert.equal((await buildFeatureStats({ days: 1, now: late, reader: async () => [] })).to, '2026-11-30');
});

// ---- the real table --------------------------------------------------------------------------

test('counts written through the usage table come back as a period, with only the rows from that day on', async () => {
  await recordCommandUsage('daily', true, { now: NOW });
  await recordCommandUsage('daily', true, { now: NOW });
  await recordCommandUsage('daily', false, { now: NOW });
  await recordCommandUsage('set-welcome', true, { now: at(2) });
  await recordCommandUsage('board', true, { now: at(20) });
  await recordPublicInteraction(NOW);
  await recordPublicInteraction(NOW);
  await recordFeatureUsage('economy', 'accepted', 5, NOW);

  const week = await buildFeatureStats({ days: 7, now: NOW });
  assert.equal(week.totalInteractions, 2);
  assert.deepEqual(week.commands.map((entry) => [entry.key, entry.completed, entry.failed]), [
    ['cmd_daily', 2, 1],
    ['cmd_set_welcome', 1, 0],
  ]);

  const month = await buildFeatureStats({ days: 30, now: NOW });
  assert.deepEqual(month.commands.map((entry) => entry.key), ['cmd_daily', 'cmd_board', 'cmd_set_welcome'].sort((a, b) => {
    const total = (key) => month.commands.find((entry) => entry.key === key).total;
    return total(b) - total(a) || a.localeCompare(b);
  }));

  const sinceRows = await listFeatureUsageSince('2026-11-29', { featureKeyPrefix: 'cmd_' });
  assert.ok(sinceRows.every((entry) => entry.featureKey.startsWith('cmd_') && entry.usageDate >= '2026-11-29'));
  assert.ok(!sinceRows.some((entry) => entry.featureKey === 'economy'));
  // "_" in a prefix is a plain character, not a wildcard.
  assert.deepEqual(await listFeatureUsageSince('2026-11-01', { featureKeyPrefix: 'cmdX' }), []);
  await assert.rejects(listFeatureUsageSince('yesterday'), (error) => error.code === 'INVALID_ARGUMENT');
});

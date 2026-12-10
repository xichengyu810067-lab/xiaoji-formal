'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  FAILURES_TO_BREAK,
  SUSTAINED_FAILURE_MS,
  FAILURE_MEMORY_MS,
  recordServiceOutcome,
  registerServiceConfiguration,
  resetServiceHealthForTests,
  serviceStatus,
} = require('../src/platform/serviceHealth');
const { buildPublicStatusSnapshot, createFeatureStatusWatcher } = require('../src/systems/status/publicStatusService');
const { PUBLIC_FEATURE_CATALOG } = require('../src/platform/catalogs/statusData');

const NOW = Date.parse('2026-11-12T12:00:00Z');

function useHealth(t, configured = { claude: true, memory_store: true, weather: true }) {
  resetServiceHealthForTests();
  for (const [service, value] of Object.entries(configured)) registerServiceConfiguration(service, () => value);
  t.after(() => resetServiceHealthForTests());
}

// A ready client that has every command loaded.
const client = {
  isReady: () => true,
  commands: { has: () => true },
};

async function statuses(now = NOW) {
  const snapshot = await buildPublicStatusSnapshot(client, {
    now: new Date(now),
    healthReader: async () => [],
    usageReader: async () => [],
  });
  return Object.fromEntries(snapshot.features.map((feature) => [feature.key, feature.status]));
}

// Failures spread over the sustained window: the first at `start`, the last SUSTAINED_FAILURE_MS later.
function failFor(service, start, count = FAILURES_TO_BREAK) {
  for (let index = 0; index < count; index += 1) {
    recordServiceOutcome(service, false, start + Math.round((SUSTAINED_FAILURE_MS * index) / (count - 1)));
  }
  return start + SUSTAINED_FAILURE_MS;
}

test('a service is broken once its calls have kept failing for 5 minutes, and fine again after one success', (t) => {
  useHealth(t);
  for (let index = 1; index < FAILURES_TO_BREAK; index += 1) recordServiceOutcome('claude', false, NOW);
  assert.equal(serviceStatus('claude', NOW), 'normal');
  const last = failFor('claude', NOW + 1000);
  assert.equal(serviceStatus('claude', last), 'broken');
  assert.equal(serviceStatus('claude', last + FAILURE_MEMORY_MS + 1), 'normal', 'an old failure is forgotten');
  recordServiceOutcome('claude', true, last);
  assert.equal(serviceStatus('claude', last), 'normal');
});

test('a burst of failures in a few seconds, or a burst and then silence, is not a broken service', (t) => {
  useHealth(t);
  // Ten calls time out together in one slow moment of the network.
  for (let index = 0; index < 10; index += 1) recordServiceOutcome('memory_store', false, NOW + index * 100);
  assert.equal(serviceStatus('memory_store', NOW + 1000), 'normal');
  // Nothing more is called: 5, 10 and 14 minutes later it is still not broken.
  for (const later of [SUSTAINED_FAILURE_MS, 2 * SUSTAINED_FAILURE_MS, FAILURE_MEMORY_MS - 60_000]) {
    assert.equal(serviceStatus('memory_store', NOW + later), 'normal', String(later));
  }
  // A success in between starts the count again.
  recordServiceOutcome('memory_store', false, NOW + 60_000);
  recordServiceOutcome('memory_store', true, NOW + 120_000);
  recordServiceOutcome('memory_store', false, NOW + SUSTAINED_FAILURE_MS + 1000);
  recordServiceOutcome('memory_store', false, NOW + SUSTAINED_FAILURE_MS + 2000);
  recordServiceOutcome('memory_store', false, NOW + SUSTAINED_FAILURE_MS + 3000);
  assert.equal(serviceStatus('memory_store', NOW + SUSTAINED_FAILURE_MS + 3000), 'normal');
  // A failure long after an old run starts a new run instead of joining it.
  useHealth(t);
  recordServiceOutcome('weather', false, NOW);
  recordServiceOutcome('weather', false, NOW + 1000);
  recordServiceOutcome('weather', false, NOW + FAILURE_MEMORY_MS + 2000);
  assert.equal(serviceStatus('weather', NOW + FAILURE_MEMORY_MS + 2000), 'normal');
});

test('a service without its settings is under maintenance', (t) => {
  useHealth(t, { claude: false, memory_store: true, weather: true });
  assert.equal(serviceStatus('claude', NOW), 'maintenance');
});

test('the status page lists the new AI features', () => {
  const keys = PUBLIC_FEATURE_CATALOG.map((feature) => feature.key);
  for (const key of ['student', 'memory', 'image_reading', 'web_search']) assert.ok(keys.includes(key), key);
});

test('features follow what really happened with the services behind them', async (t) => {
  useHealth(t);
  assert.deepEqual(
    [(await statuses()).core_chat, (await statuses()).student, (await statuses()).memory, (await statuses()).weather],
    ['normal', 'normal', 'normal', 'normal']);
  failFor('claude', NOW - SUSTAINED_FAILURE_MS);
  failFor('weather', NOW - SUSTAINED_FAILURE_MS);
  const broken = await statuses();
  for (const key of ['core_chat', 'student', 'image_reading', 'web_search', 'weather']) assert.equal(broken[key], 'broken', key);
  assert.equal(broken.memory, 'normal', 'a failing Claude does not touch memory');
  assert.equal(broken.poll, 'normal');
});

test('without a Claude key, chat still works (another provider) but the Claude-only features are under maintenance', async (t) => {
  useHealth(t, { claude: false, memory_store: false, weather: true });
  const result = await statuses();
  assert.equal(result.core_chat, 'normal');
  for (const key of ['student', 'image_reading', 'web_search', 'memory']) assert.equal(result[key], 'maintenance', key);
});

test('the watcher reports a worse status once it holds on three checks, a recovery on two, never on the first check', async (t) => {
  useHealth(t);
  const reported = [];
  const watch = createFeatureStatusWatcher({
    client,
    onChange: (changes) => { reported.push(...changes); },
    build: (c, { now }) => buildPublicStatusSnapshot(c, { now, healthReader: async () => [], usageReader: async () => [] }),
  });
  assert.deepEqual(await watch(new Date(NOW)), []);
  failFor('weather', NOW - SUSTAINED_FAILURE_MS);
  assert.deepEqual(await watch(new Date(NOW + 60_000)), [], 'seen once: not yet');
  assert.deepEqual(await watch(new Date(NOW + 120_000)), [], 'seen twice: not yet');
  const changes = await watch(new Date(NOW + 180_000));
  assert.deepEqual(changes.map(({ key, from, to }) => [key, from, to]), [['weather', 'normal', 'broken']]);
  assert.equal(reported.length, 1);
  // Recovery takes two checks.
  recordServiceOutcome('weather', true, NOW + 190_000);
  assert.deepEqual(await watch(new Date(NOW + 240_000)), []);
  const recovered = await watch(new Date(NOW + 300_000));
  assert.deepEqual(recovered.map(({ key, to }) => [key, to]), [['weather', 'normal']]);
  assert.equal(reported.length, 2);
});

test('a trouble that is over before it was reported sends neither a notice nor its recovery', async (t) => {
  useHealth(t);
  const reported = [];
  const watch = createFeatureStatusWatcher({
    client,
    onChange: (changes) => { reported.push(...changes); },
    build: (c, { now }) => buildPublicStatusSnapshot(c, { now, healthReader: async () => [], usageReader: async () => [] }),
  });
  await watch(new Date(NOW));
  failFor('weather', NOW - SUSTAINED_FAILURE_MS);
  await watch(new Date(NOW + 60_000));
  await watch(new Date(NOW + 120_000));
  recordServiceOutcome('weather', true, NOW + 130_000);
  for (let minute = 3; minute <= 6; minute += 1) await watch(new Date(NOW + minute * 60_000));
  assert.deepEqual(reported, []);
});

test('the snapshot reports how many servers the bot is in, and unknown until the connection is ready', async () => {
  const build = (c) => buildPublicStatusSnapshot(c, { now: new Date(NOW), healthReader: async () => [], usageReader: async () => [] });
  const guilds = (size) => ({ cache: { size } });

  assert.equal((await build({ ...client, guilds: guilds(7) })).guilds.adoptedCount, 7);
  assert.equal((await build({ ...client, guilds: guilds(0) })).guilds.adoptedCount, 0);
  // Not ready yet: the guild cache is still filling, so the count would be too small.
  assert.equal((await build({ ...client, isReady: () => false, guilds: guilds(3) })).guilds.adoptedCount, null);
  assert.equal((await build({ ...client, guilds: undefined })).guilds.adoptedCount, null);
  assert.equal((await build({ ...client, guilds: guilds(-1) })).guilds.adoptedCount, null);
  assert.equal((await build({ ...client, guilds: guilds('7') })).guilds.adoptedCount, null);
  // Only the number and the join days are in the snapshot, never a name or an id; a client that cannot list its servers has no days.
  assert.deepEqual(Object.keys((await build({ ...client, guilds: guilds(7) })).guilds), ['adoptedCount', 'joinedByDay']);
  assert.equal((await build({ ...client, guilds: guilds(7) })).guilds.joinedByDay, null);
});

// A client whose guild cache holds one entry per `joined` time (a number, or something else for a server with no join time).
const SECRET_NAME = 'Secret Guild Name';
const SECRET_ID = '123456789012345678';
function clientJoined(joined) {
  const cache = new Map(joined.map((joinedTimestamp, index) => [
    `${SECRET_ID}${index}`, { id: `${SECRET_ID}${index}`, name: `${SECRET_NAME} ${index}`, memberCount: 99, joinedTimestamp },
  ]));
  return { ...client, guilds: { cache } };
}
const buildSnapshot = (c, at = NOW) => buildPublicStatusSnapshot(c, { now: new Date(at), healthReader: async () => [], usageReader: async () => [] });
const taipei = (text) => Date.parse(`${text}+08:00`);

test('the snapshot counts the servers by the Taipei day each joined, oldest day first, and only dates and numbers', async () => {
  const snapshot = await buildSnapshot(clientJoined([
    taipei('2026-05-18T00:00:00'), taipei('2026-05-17T23:59:59'), taipei('2026-05-17T00:00:00'), taipei('2026-05-17T08:00:00'),
    taipei('2026-09-01T12:00:00'),
  ]));
  // 2026-05-17T16:00Z is already the 18th in Taipei; 2026-05-16T16:00Z is the 17th.
  assert.deepEqual(snapshot.guilds, {
    adoptedCount: 5,
    joinedByDay: [{ date: '2026-05-17', count: 3 }, { date: '2026-05-18', count: 1 }, { date: '2026-09-01', count: 1 }],
  });
  const text = JSON.stringify(snapshot);
  assert.ok(!text.includes(SECRET_NAME) && !text.includes(SECRET_ID), 'no server name or id leaves the bot');
  assert.ok(!text.includes('memberCount') && !text.includes('99'), 'no member count either');
  assert.equal(snapshot.guilds.joinedByDay.reduce((sum, day) => sum + day.count, 0), snapshot.guilds.adoptedCount);
});

test('the snapshot gives no days at all when any one server has no join time, or the servers are not ready or not the count', async () => {
  const good = taipei('2026-05-17T08:00:00');
  for (const missing of [undefined, null, 0, -5, NaN, '1700000000000', 1.5, Number.MAX_SAFE_INTEGER]) {
    const snapshot = await buildSnapshot(clientJoined([good, missing, good]));
    assert.equal(snapshot.guilds.adoptedCount, 3, String(missing));
    assert.equal(snapshot.guilds.joinedByDay, null, `a server whose join time is ${String(missing)} is never guessed`);
  }
  assert.equal((await buildSnapshot({ ...clientJoined([good]), isReady: () => false })).guilds.joinedByDay, null, 'not ready');
  assert.equal((await buildSnapshot(clientJoined([]))).guilds.joinedByDay, null, 'no servers, no chart');
  assert.equal((await buildSnapshot(clientJoined([good, good]))).guilds.joinedByDay.length, 1);
  // A cache whose size is not what iterating it gives: the days would not add up to the count.
  const odd = clientJoined([good, good]);
  Object.defineProperty(odd.guilds.cache, 'size', { value: 5 });
  assert.equal((await buildSnapshot(odd)).guilds.joinedByDay, null);
});

// The snapshot as a bot sends it, with `guilds` replaced; `at` is the observation time.
async function withGuilds(guilds, at = NOW) {
  const snapshot = await buildSnapshot(clientJoined([]), at);
  return { ...snapshot, guilds };
}

test('the status worker keeps joinedByDay only when it is well formed and adds up to the count', async () => {
  const { validatePublicSnapshot } = await import('../cloudflare/status-worker/src/index.mjs');
  const days = (...entries) => entries.map(([date, count]) => ({ date, count }));
  const kept = async (adoptedCount, joinedByDay) => validatePublicSnapshot(await withGuilds({ adoptedCount, joinedByDay }))?.guilds.joinedByDay;

  const good = days(['2026-05-17', 3], ['2026-05-18', 1], ['2026-11-12', 2]);
  assert.deepEqual(await kept(6, good), good, 'a list that adds up is kept as it is');
  assert.deepEqual(await kept(1, days(['2026-11-12', 1])), days(['2026-11-12', 1]), 'a day as late as the snapshot day (Taipei) is fine');

  // Anything else is null, and the snapshot itself is still accepted: the days only decorate the count.
  const bad = [
    ['the total is more than the count', 5, good],
    ['the total is less than the count', 7, good],
    ['the count is unknown', null, good],
    ['an empty list', 0, []],
    ['not a list', 6, { '2026-05-17': 6 }],
    ['a string', 6, '2026-05-17'],
    ['a day twice', 6, days(['2026-05-17', 3], ['2026-05-17', 3])],
    ['days out of order', 6, days(['2026-05-18', 3], ['2026-05-17', 3])],
    ['a day with no server', 3, days(['2026-05-17', 3], ['2026-05-18', 0])],
    ['a negative count', 3, days(['2026-05-17', 4], ['2026-05-18', -1])],
    ['a fractional count', 3, days(['2026-05-17', 1.5], ['2026-05-18', 1.5])],
    ['a count that is a string', 3, days(['2026-05-17', '3'])],
    ['a date that is not a day', 3, days(['2026-02-31', 3])],
    ['a date in another shape', 3, days(['2026-5-17', 3])],
    ['a date after the snapshot', 3, days(['2026-11-14', 3])],
    ['an extra key', 3, [{ date: '2026-05-17', count: 3, name: 'x' }]],
    ['a missing key', 3, [{ date: '2026-05-17' }]],
    ['an entry that is not an object', 3, ['2026-05-17']],
    ['a list that is too long', 1001, Array.from({ length: 1001 }, (_, i) => ({ date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), count: 1 }))],
  ];
  for (const [label, adoptedCount, joinedByDay] of bad) {
    const accepted = validatePublicSnapshot(await withGuilds({ adoptedCount, joinedByDay }));
    assert.ok(accepted, `${label}: the snapshot is still accepted`);
    assert.equal(accepted.guilds.adoptedCount, adoptedCount, label);
    assert.equal(accepted.guilds.joinedByDay, null, label);
  }
  // 1000 days is the most that is kept.
  const thousand = Array.from({ length: 1000 }, (_, i) => ({ date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), count: 1 }));
  assert.equal((await kept(1000, thousand)).length, 1000);
  // Another key in guilds is still a malformed snapshot, and so is a malformed count.
  assert.equal(validatePublicSnapshot(await withGuilds({ adoptedCount: 6, joinedByDay: good, names: [] })), null);
  assert.equal(validatePublicSnapshot(await withGuilds({ adoptedCount: -1, joinedByDay: null })), null);
});

test('the status worker still accepts a bot that sends no joinedByDay, and the stored form round-trips', async () => {
  const { validatePublicSnapshot } = await import('../cloudflare/status-worker/src/index.mjs');
  const legacy = await withGuilds({ adoptedCount: 12 });
  assert.deepEqual(validatePublicSnapshot(legacy)?.guilds, { adoptedCount: 12, joinedByDay: null }, 'the bot of the release before this one');
  assert.deepEqual(validatePublicSnapshot({ ...legacy, guilds: { adoptedCount: null } })?.guilds, { adoptedCount: null, joinedByDay: null });

  const days = [{ date: '2026-05-17', count: 2 }, { date: '2026-06-01', count: 1 }];
  const accepted = validatePublicSnapshot(await withGuilds({ adoptedCount: 3, joinedByDay: days }));
  assert.deepEqual(accepted.guilds.joinedByDay, days);
  // What the worker stores is read back through the same rules (allowStored), and a row stored before the field existed too.
  assert.deepEqual(validatePublicSnapshot(JSON.parse(JSON.stringify(accepted)), { allowStored: true }).guilds, accepted.guilds);
  const oldRow = JSON.parse(JSON.stringify(accepted));
  oldRow.guilds = { adoptedCount: 3 };
  assert.deepEqual(validatePublicSnapshot(oldRow, { allowStored: true }).guilds, { adoptedCount: 3, joinedByDay: null });
});

test('the public views carry joinedByDay while the snapshot is fresh, and null with the count once it is stale or unknown', async () => {
  const worker = (await import('../cloudflare/status-worker/src/index.mjs')).default;
  const { validatePublicSnapshot } = await import('../cloudflare/status-worker/src/index.mjs');
  const days = [{ date: '2026-05-17', count: 2 }, { date: '2026-06-01', count: 1 }];
  const stored = async (observedAt, guilds = { adoptedCount: 3, joinedByDay: days }) => ({
    observed_at: observedAt.toISOString(),
    payload_json: JSON.stringify(validatePublicSnapshot(await withGuilds(guilds, observedAt))),
  });
  const read = async (row, path) => {
    const env = { STATUS_DB: { prepare: () => ({ first: async () => row }) } };
    const response = await worker.fetch(new Request(`https://status.example/api/public/${path}`), env);
    return { response, body: await response.json() };
  };
  const fresh = new Date();
  const stale = new Date(Date.now() - 10 * 60_000);
  const none = { adoptedCount: null, joinedByDay: null };

  for (const path of ['overview', 'status']) {
    assert.deepEqual((await read(await stored(fresh), path)).body.guilds, { adoptedCount: 3, joinedByDay: days }, path);
    assert.deepEqual((await read(await stored(stale), path)).body.guilds, none, `${path}: a chart that stopped arriving is unknown, not old`);
    assert.deepEqual((await read(null, path)).body.guilds, none, `${path}: nothing stored`);
    assert.deepEqual((await read(await stored(fresh, { adoptedCount: 3, joinedByDay: null }), path)).body.guilds, { adoptedCount: 3, joinedByDay: null }, path);
  }
  // A row stored by the worker before this field existed still reads, with no days.
  const old = await stored(fresh);
  const payload = JSON.parse(old.payload_json);
  payload.guilds = { adoptedCount: 3 };
  assert.deepEqual((await read({ ...old, payload_json: JSON.stringify(payload) }, 'overview')).body.guilds, { adoptedCount: 3, joinedByDay: null });
  // A database that cannot be read: the unknown snapshot, still without days.
  const broken = { STATUS_DB: { prepare: () => ({ first: async () => { throw new Error('down'); } }) } };
  const failed = await worker.fetch(new Request('https://status.example/api/public/overview'), broken);
  assert.equal(failed.status, 503);
  assert.deepEqual((await failed.json()).guilds, none);
  // The public text never carries a name, an id or a member count.
  const text = JSON.stringify((await read(await stored(fresh), 'status')).body);
  assert.ok(!text.includes(SECRET_NAME) && !text.includes(SECRET_ID));
});

test('the status worker keeps the count a fresh snapshot carries, shows it on the overview, and blanks it when stale', async () => {
  const worker = (await import('../cloudflare/status-worker/src/index.mjs')).default;
  const { validatePublicSnapshot } = await import('../cloudflare/status-worker/src/index.mjs');
  // The snapshot the bot really builds, so the worker's own rules decide whether it is accepted.
  const snapshot = (count, observedAt) => buildPublicStatusSnapshot({ ...client, guilds: { cache: { size: count } } }, {
    now: observedAt, healthReader: async () => [], usageReader: async () => [],
  });
  const at = new Date(NOW);
  assert.equal(validatePublicSnapshot(await snapshot(12, at))?.guilds.adoptedCount, 12);
  assert.equal(validatePublicSnapshot(await snapshot(0, at))?.guilds.adoptedCount, 0);
  assert.equal(validatePublicSnapshot(await snapshot(null, at))?.guilds.adoptedCount, null);
  for (const bad of [-1, 1.5, '12']) {
    const broken = await snapshot(12, at);
    broken.guilds.adoptedCount = bad;
    assert.equal(validatePublicSnapshot(broken), null, String(bad));
  }

  // The overview the homepage reads: a fresh snapshot gives the count, one that stopped arriving does not.
  const overview = async (stored) => {
    const env = { STATUS_DB: { prepare: () => ({ first: async () => stored }) } };
    const response = await worker.fetch(new Request('https://status.example/api/public/overview'), env);
    assert.equal(response.status, 200);
    return response.json();
  };
  // What the worker stores is the snapshot as it accepted it.
  const stored = async (count, observedAt) => ({
    observed_at: observedAt.toISOString(),
    payload_json: JSON.stringify(validatePublicSnapshot(await snapshot(count, observedAt))),
  });
  const fresh = new Date();
  const stale = new Date(Date.now() - 10 * 60_000);
  assert.equal((await overview(await stored(12, fresh))).guilds.adoptedCount, 12);
  assert.equal((await overview(await stored(12, stale))).guilds.adoptedCount, null, 'a count that stopped arriving is unknown, not old');
  assert.equal((await overview(null)).guilds.adoptedCount, null);
});

test('the status worker accepts the old and the new feature list, and nothing else', async () => {
  const { validatePublicSnapshot } = await import('../cloudflare/status-worker/src/index.mjs');
  const snapshot = (features) => ({
    schemaVersion: 1,
    updatedAt: new Date(NOW).toISOString(),
    timezone: 'Asia/Taipei',
    bot: { status: 'operational', version: '1.3.0', latencyMs: null },
    guilds: { adoptedCount: null },
    usage: { date: '2026-11-12', todayInteractions: 0, available: true },
    summary: { normal: features.length, maintenance: 0, broken: 0 },
    features: features.map((key) => ({
      key, name: key, category: 'c', status: 'normal', detail: 'd', updatedAt: new Date(NOW).toISOString(), critical: false,
    })),
  });
  const current = (await buildPublicStatusSnapshot(client, { now: new Date(NOW), healthReader: async () => [], usageReader: async () => [] }))
    .features.map((feature) => feature.key);
  const legacy = current.filter((key) => !['student', 'memory', 'image_reading', 'web_search'].includes(key));
  assert.ok(validatePublicSnapshot(snapshot(current)), 'the list this bot sends');
  assert.ok(validatePublicSnapshot(snapshot(legacy)), 'the list the bot before it sends');
  assert.equal(validatePublicSnapshot(snapshot([...legacy.slice(1), 'student'])), null, 'a mixed list');
});

test('the README status badge tells only the overall state', async () => {
  const { publicBadge } = await import('../cloudflare/status-worker/src/index.mjs');
  const view = (status, summary, updatedAt = '2026-11-14T00:00:00Z') => publicBadge({ updatedAt, bot: { status }, summary });
  const message = (badge) => [badge.label, badge.message, badge.color];
  assert.deepEqual(message(view('operational', { normal: 22, maintenance: 0, broken: 0 })), ['小吉狀態', '正常運作', '3f9c80']);
  assert.deepEqual(message(view('operational', { normal: 20, maintenance: 0, broken: 2 })), ['小吉狀態', '2 項功能異常', 'e05d44']);
  assert.deepEqual(message(view('operational', { normal: 21, maintenance: 1, broken: 0 })), ['小吉狀態', '1 項維護中', 'f0a020']);
  assert.deepEqual(message(view('degraded', { normal: 22, maintenance: 0, broken: 0 })), ['小吉狀態', '部分功能異常', 'f0a020']);
  assert.deepEqual(message(view('outage', { normal: 0, maintenance: 0, broken: 0 })), ['小吉狀態', '暫停服務', 'e05d44']);
  assert.deepEqual(message(view('unknown', { normal: 0, maintenance: 0, broken: 0 }, null)), ['小吉狀態', '暫時無法確認', 'lightgrey']);
  assert.equal(view('operational', { normal: 1, maintenance: 0, broken: 0 }).schemaVersion, 1);
});

test('the solo games played through /board are normal without a report from the retired web game server', async (t) => {
  useHealth(t);
  const now = await statuses();
  for (const key of ['tetris', 'number_match', 'sudoku']) assert.equal(now[key], 'normal', key);

  // A reward that broke its contract still lowers the card.
  const snapshot = await buildPublicStatusSnapshot(client, {
    now: new Date(NOW),
    healthReader: async () => [{ featureKey: 'sudoku', status: 'broken', updatedAt: new Date(NOW).toISOString() }],
    usageReader: async () => [],
  });
  assert.equal(snapshot.features.find((feature) => feature.key === 'sudoku').status, 'broken');
});

test('a maintenance row for a solo game is shown, now that the coin database deletes the stale ones on open', async (t) => {
  useHealth(t);
  const at = '2026-11-12T11:00:00.000Z';
  const snapshot = await buildPublicStatusSnapshot(client, {
    now: new Date(NOW),
    healthReader: async () => [
      { featureKey: 'tetris', status: 'broken', detail: 'reward_contract_invalid', updatedAt: at },
      { featureKey: 'number_match', status: 'maintenance', detail: 'operator_pause', updatedAt: at },
      { featureKey: 'daily_riddle', status: 'maintenance', detail: 'paused', updatedAt: at },
    ],
    usageReader: async () => [],
  });
  const cards = Object.fromEntries(snapshot.features.map((feature) => [feature.key, feature]));
  assert.equal(cards.tetris.status, 'broken');
  assert.equal(cards.number_match.status, 'maintenance');
  assert.equal(cards.number_match.updatedAt, at);
  assert.equal(cards.sudoku.status, 'normal');
  assert.equal(cards.daily_riddle.status, 'maintenance');
});

test('no public code reports health for the solo games on its own', () => {
  // featurePlatformService.js stores whatever a caller reports, and the coin database storage creates and migrates the
  // table; every other writer reports for its own feature key. None of them names a solo game key, so a maintenance row
  // for these cards can only come from an operator.
  const root = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(root);
  const relative = (file) => path.relative(root, file).split(path.sep).join('/');
  const store = 'systems/community/featurePlatformService.js';
  const writers = files.filter((file) => {
    const name = relative(file);
    if (name === store || name.startsWith('systems/economy/storage/')) return false;
    const source = fs.readFileSync(file, 'utf8');
    return /setFeatureHealth|healthReporter|(?:INSERT INTO|UPDATE)\s+feature_health/u.test(source);
  });
  assert.ok(writers.length >= 4, writers.map(relative).join(', '));
  for (const file of writers) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /['"`](?:tetris|number_match|sudoku)['"`]/u, relative(file));
  }
  assert.doesNotMatch(fs.readFileSync(path.join(root, store), 'utf8'), /(?:INSERT INTO|UPDATE)\s+feature_health[^`]*(?:tetris|number_match|sudoku)/u);
});

test('with every service configured and nothing failing, every card is normal', async (t) => {
  useHealth(t);
  const now = await statuses();
  assert.deepEqual(Object.entries(now).filter(([, status]) => status !== 'normal'), []);
});

test('a Claude call we cancelled ourselves is not a failure of the service, whatever error the SDK throws', () => {
  const AnthropicSdk = require('@anthropic-ai/sdk');
  const { isCancelledCall } = require('../src/systems/conversation/provider');
  // The SDK's own cancellation is named plain "Error", so a check of the name alone counted it as a failure.
  assert.equal(new AnthropicSdk.APIUserAbortError().name, 'Error');
  assert.equal(isCancelledCall(new AnthropicSdk.APIUserAbortError()), true);
  assert.equal(isCancelledCall(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
  for (const error of [new Error('upstream 500'), new AnthropicSdk.APIConnectionTimeoutError(), null, undefined]) {
    assert.equal(isCancelledCall(error), false, String(error));
  }
});

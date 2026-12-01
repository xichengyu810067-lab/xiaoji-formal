'use strict';

// The homepage card "使用小吉的伺服器": website/app.js shows the server count the overview API carries, and only a
// real count. app.js is a browser script, so it runs here inside a vm with a minimal page around it. The wall and the replay
// under the card are website/guildWall.js (test/guildWall.test.js); app.js only hands them the same payload.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSource = fs.readFileSync(path.join(__dirname, '..', 'website', 'app.js'), 'utf8');

function element() {
  return { textContent: '', hidden: false, content: '', classList: { add() {}, remove() {} } };
}

// Runs app.js against a page whose overview request answers `respond()`, and returns the elements it filled in.
// `wall` stands in for window.XiaojiGuildWall: a function that is given every payload app.js renders.
async function runHomepage(respond, wall) {
  const page = new Map([
    ['[data-metric="version"]', element()],
    ['[data-metric="guilds"]', element()],
    ['[data-metric="status"]', element()],
    ['[data-metric="status-detail"]', element()],
    ['[data-freshness]', element()],
    ['[data-nav-status-dot]', element()],
    ['[data-data-notice]', element()],
    ['[data-current-year]', element()],
    ['meta[name="xiaoji-api-base"]', { ...element(), content: 'https://status.example' }],
  ]);
  const context = {
    document: { querySelector: (selector) => page.get(selector) ?? null },
    window: { setTimeout: () => 0, clearTimeout: () => {}, ...(wall ? { XiaojiGuildWall: { render: wall } } : {}) },
    fetch: async () => respond(),
    AbortController,
    Intl,
    Date,
    Object,
    String,
    Number,
    Promise,
    Error,
  };
  vm.runInNewContext(appSource, context, { filename: 'website/app.js' });
  // loadOverview awaits the fetch and the JSON body; let those settle.
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  return page;
}

const overview = (guilds) => ({
  ok: true,
  json: async () => ({
    schemaVersion: 1,
    updatedAt: '2026-11-30T00:00:00.000Z',
    bot: { status: 'operational', version: '1.3.5' },
    guilds,
  }),
});

test('the homepage shows the number of servers the overview reports', async () => {
  assert.equal((await runHomepage(() => overview({ adoptedCount: 12 }))).get('[data-metric="guilds"]').textContent, '12 個');
  assert.equal((await runHomepage(() => overview({ adoptedCount: 0 }))).get('[data-metric="guilds"]').textContent, '0 個');
  assert.equal((await runHomepage(() => overview({ adoptedCount: 1234 }))).get('[data-metric="guilds"]').textContent, '1,234 個');
});

test('the homepage never shows a guess: a missing or odd count stays a dash', async () => {
  for (const guilds of [{}, undefined, null, { adoptedCount: -1 }, { adoptedCount: 1.5 }, { adoptedCount: '12' },
    { adoptedCount: Number.NaN }]) {
    const page = await runHomepage(() => overview(guilds));
    assert.equal(page.get('[data-metric="guilds"]').textContent, '—', JSON.stringify(guilds));
  }
});

test('a count the overview reports as null is "暫時無法確認": not a dash that looks like missing data, not 0, not an old number', async () => {
  const page = await runHomepage(() => overview({ adoptedCount: null, joinedByDay: null }));
  assert.equal(page.get('[data-metric="guilds"]').textContent, '暫時無法確認');
  // It is marked, so the page can draw the longer text smaller.
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'website', 'styles.css'), 'utf8'), /\.metric-card strong\.is-unconfirmed \{[^}]*font-size/u);
});

test('the homepage hands the wall the payload it rendered, and a payload with no servers when the overview cannot be read', async () => {
  const seen = [];
  await runHomepage(() => overview({ adoptedCount: 3, joinedByDay: [{ date: '2026-05-17', count: 3 }] }), (payload) => seen.push(payload));
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].guilds, { adoptedCount: 3, joinedByDay: [{ date: '2026-05-17', count: 3 }] });
  assert.equal(seen[0].updatedAt, '2026-11-30T00:00:00.000Z');

  const failed = [];
  await runHomepage(() => ({ ok: false }), (payload) => failed.push(payload));
  assert.equal(failed.length, 1);
  assert.equal(failed[0].guilds, undefined, 'nothing to draw: the wall hides itself');
});

test('the homepage works without the wall script, and the card never reads joinedByDay', async () => {
  const page = await runHomepage(() => overview({ adoptedCount: 2, joinedByDay: [{ date: '2026-05-17', count: 2 }] }));
  assert.equal(page.get('[data-metric="guilds"]').textContent, '2 個');
  assert.ok(!/joinedByDay/u.test(appSource), 'the card shows the count; the days belong to guildWall.js');
});

test('when the overview cannot be read, the count is a dash and the notice says why', async () => {
  const page = await runHomepage(() => ({ ok: false }));
  assert.equal(page.get('[data-metric="guilds"]').textContent, '—');
  assert.equal(page.get('[data-data-notice]').hidden, false);
});

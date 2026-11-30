'use strict';

// The homepage card "使用小吉的伺服器": website/app.js shows the server count the overview API carries, and only a
// real count. app.js is a browser script, so it runs here inside a vm with a minimal page around it.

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
async function runHomepage(respond) {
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
    window: { setTimeout: () => 0, clearTimeout: () => {} },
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
  for (const guilds of [{ adoptedCount: null }, {}, undefined, { adoptedCount: -1 }, { adoptedCount: 1.5 }, { adoptedCount: '12' },
    { adoptedCount: Number.NaN }]) {
    assert.equal((await runHomepage(() => overview(guilds))).get('[data-metric="guilds"]').textContent, '—', JSON.stringify(guilds));
  }
});

test('when the overview cannot be read, the count is a dash and the notice says why', async () => {
  const page = await runHomepage(() => ({ ok: false }));
  assert.equal(page.get('[data-metric="guilds"]').textContent, '—');
  assert.equal(page.get('[data-data-notice]').hidden, false);
});

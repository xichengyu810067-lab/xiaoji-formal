'use strict';

// The homepage server wall and replay (website/guildWall.js, guildWall.css). The logic is tested directly; the page part
// runs against a small fake page so the reduced-motion rule can be checked the way a visitor meets it: nothing hidden, no
// delay, no play button, nothing moving, whatever order the setting and the page load come in.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/gu, '\n');
const wall = require('../website/guildWall.js');

const UPDATED = '2026-12-01T03:00:00.000Z'; // 2026-12-01 11:00 in Taipei
const TODAY = '2026-12-01';
const days = (...entries) => entries.map(([date, count]) => ({ date, count }));
const payload = (adoptedCount, joinedByDay, updatedAt = UPDATED) => ({
  schemaVersion: 1, updatedAt, bot: { status: 'operational', version: '1.3.5' }, guilds: { adoptedCount, joinedByDay },
});
// 13 servers: 4 older than three months, 1 two months ago, 4 last month, 2 this month, in join order.
const READY_DAYS = days(['2026-05-17', 3], ['2026-05-18', 1], ['2026-09-30', 2], ['2026-10-15', 1], ['2026-11-02', 4], ['2026-12-01', 2]);
const READY = payload(13, READY_DAYS);

// ---- The data -----------------------------------------------------------------------------------------------------

test('what the overview says decides what is drawn: nothing, "暫時無法確認", a plain wall, or the whole picture', () => {
  assert.equal(wall.readGuildData(undefined).state, 'absent');
  assert.equal(wall.readGuildData({}).state, 'absent', 'no guilds: the overview could not be read');
  assert.equal(wall.readGuildData({ guilds: null }).state, 'absent');
  for (const odd of [-1, 1.5, '12', Number.NaN, undefined]) {
    assert.equal(wall.readGuildData(payload(odd, null)).state, 'absent', String(odd));
  }
  // A count of null is not 0 and not an old number.
  assert.deepEqual(wall.readGuildData(payload(null, null)), { state: 'unknown', updatedAt: UPDATED });
  assert.equal(wall.readGuildData(payload(null, READY_DAYS)).state, 'unknown', 'days without a count are never drawn');
  assert.equal(wall.readGuildData(payload(0, null)).state, 'plain');
  assert.equal(wall.readGuildData(payload(22, undefined)).state, 'plain', 'a worker or bot without the days');

  const ready = wall.readGuildData(READY);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.today, TODAY);
  assert.deepEqual(ready.days, READY_DAYS);
});

test('days that do not add up to the count are never drawn: the wall falls back to one colour', () => {
  const bad = [
    ['the total is less than the count', payload(14, READY_DAYS)],
    ['the total is more than the count', payload(12, READY_DAYS)],
    ['an empty list', payload(13, [])],
    ['not a list', payload(13, { '2026-05-17': 13 })],
    ['a day twice', payload(6, days(['2026-05-17', 3], ['2026-05-17', 3]))],
    ['days out of order', payload(6, days(['2026-05-18', 3], ['2026-05-17', 3]))],
    ['a day with no server', payload(3, days(['2026-05-17', 3], ['2026-05-18', 0]))],
    ['a fractional count', payload(3, days(['2026-05-17', 1.5], ['2026-05-18', 1.5]))],
    ['a date that is not a day', payload(3, days(['2026-02-31', 3]))],
    ['a day after the snapshot', payload(3, days(['2026-12-02', 3]))],
    ['an entry that is not an object', payload(3, ['2026-05-17'])],
    ['a list of 1001 days', payload(1001, Array.from({ length: 1001 }, (_, i) => ({ date: wall.taipeiDateOf(Date.UTC(2020, 0, 1 + i)), count: 1 })))],
  ];
  for (const [label, body] of bad) assert.equal(wall.readGuildData(body).state, 'plain', label);
  // Without a usable observation time the page cannot tell which month is "this" one.
  assert.equal(wall.readGuildData(payload(13, READY_DAYS, 'yesterday')).state, 'plain');
  assert.equal(wall.readGuildData({ ...payload(13, READY_DAYS), updatedAt: undefined }).state, 'plain');
});

test('the days are Taipei calendar days: a server that joined after 16:00 UTC is on the next day', () => {
  assert.equal(wall.taipeiDateOf(Date.parse('2026-05-17T15:59:59Z')), '2026-05-17');
  assert.equal(wall.taipeiDateOf(Date.parse('2026-05-17T16:00:00Z')), '2026-05-18');
  assert.equal(wall.readGuildData(payload(1, days(['2026-12-01', 1]), '2026-11-30T16:30:00.000Z')).today, '2026-12-01');
});

test('the colour step is the Taipei calendar month: this month, last month, the month before, and anything older', () => {
  assert.deepEqual(['2026-12-01', '2026-11-30', '2026-10-01', '2026-09-30', '2025-12-31'].map((date) => wall.tierOf(date, '2026-12-31')), [0, 1, 2, 3, 3]);
  assert.deepEqual(['2027-01-01', '2026-12-31', '2026-11-01', '2026-10-31'].map((date) => wall.tierOf(date, '2027-01-02')), [0, 1, 2, 3], 'across a new year');
  assert.deepEqual(wall.monthLabels('2026-12-01'), ['12 月（本月）', '11 月', '10 月', '9 月以前']);
  assert.deepEqual(wall.monthLabels('2027-02-10'), ['2 月（本月）', '1 月', '12 月', '11 月以前']);
});

test('the series has one entry per day from the first join to today and ends on the full count', () => {
  const series = wall.buildSeries(READY_DAYS, TODAY);
  assert.equal(series.length, 199, '2026-05-17 to 2026-12-01 inclusive');
  assert.deepEqual(series[0], { date: '2026-05-17', added: 3, total: 3 });
  assert.deepEqual(series.find((point) => point.date === '2026-09-29'), { date: '2026-09-29', added: 0, total: 4 });
  assert.deepEqual(series[series.length - 1], { date: '2026-12-01', added: 2, total: 13 });
  assert.equal(series.reduce((sum, point) => sum + point.added, 0), 13);
  for (let index = 1; index < series.length; index += 1) assert.ok(series[index].total >= series[index - 1].total);
});

// ---- The wall -----------------------------------------------------------------------------------------------------

test('the wall always holds as many cells as the next milestone, and the columns grow with the cells, never the cells', () => {
  const layout = (count) => wall.wallLayout(count);
  assert.deepEqual(layout(22), { unit: 1, milestone: 25, cells: 25, cols: 5 }, '22 servers: 25 cells, 22 lit, 5 columns');
  assert.deepEqual(layout(0), { unit: 1, milestone: 25, cells: 25, cols: 5 });
  assert.equal(layout(24).milestone, 25);
  assert.equal(layout(25).milestone, 50, 'at 25 the next stop is 50: nothing is locked in as an achievement');
  assert.deepEqual(layout(49), { unit: 1, milestone: 50, cells: 50, cols: 10 });
  assert.deepEqual(layout(99), { unit: 1, milestone: 100, cells: 100, cols: 10 });
  assert.deepEqual(layout(100), { unit: 1, milestone: 250, cells: 250, cols: 25 });
  assert.equal(layout(250).milestone, 500);
  assert.deepEqual(layout(500), { unit: 1, milestone: 1000, cells: 1000, cols: 25 }, 'one cell per server up to 500');
  assert.deepEqual(layout(501), { unit: 10, milestone: 1000, cells: 100, cols: 10 }, 'beyond 500 one cell is 10 servers');
  assert.deepEqual(layout(1000), { unit: 10, milestone: 2000, cells: 200, cols: 25 });
  // Falling back under a milestone moves the next stop back with it.
  assert.equal(layout(24).milestone, 25);
  assert.equal(layout(51).milestone, 100);
});

test('the lit cells follow the servers in join order, a cell for several servers takes its newest one, and a part cell is marked', () => {
  assert.deepEqual(wall.litCells(22, 1), { full: 22, partial: false });
  assert.deepEqual(wall.litCells(553, 10), { full: 55, partial: true });
  assert.deepEqual(wall.litCells(0, 1), { full: 0, partial: false });
  assert.deepEqual(wall.cellTiers(READY_DAYS, TODAY, 1), [3, 3, 3, 3, 3, 3, 2, 1, 1, 1, 1, 0, 0]);
  // Ten to a cell: the second cell holds servers 11 to 13, the newest of which joined this month.
  assert.deepEqual(wall.cellTiers(READY_DAYS, TODAY, 10), [1, 0]);
  assert.equal(wall.cellTiers(READY_DAYS, TODAY, 1).length, 13);
});

test('the chart ends on the count: its last point is the top of the plot and the line reaches the right edge', () => {
  const series = wall.buildSeries(READY_DAYS, TODAY);
  const geometry = wall.chartGeometry(series, 480, 230);
  assert.equal(geometry.yMax, 13, 'the top of the axis is the count the card shows');
  assert.equal(geometry.y(13), geometry.plot.top);
  assert.equal(geometry.y(0), 230 - geometry.plot.bottom);
  assert.equal(geometry.x(geometry.last), 480 - geometry.plot.right);
  assert.ok(geometry.line.endsWith(`H${geometry.x(geometry.last).toFixed(1)}`));
  assert.ok(geometry.line.includes(`V${geometry.plot.top.toFixed(1)}`), 'the last step goes up to the full count');
  assert.deepEqual(geometry.ticks[0], { index: 0, label: '5/17', anchor: 'start' });
  assert.deepEqual(geometry.ticks[geometry.ticks.length - 1], { index: 198, label: '12/1', anchor: 'end' });
  const xs = geometry.ticks.map((tick) => geometry.x(tick.index));
  for (let index = 1; index < xs.length; index += 1) assert.ok(xs[index] - xs[index - 1] >= 60, 'labels do not overlap');
  // Narrow (a phone): still ends on the count, with fewer labels.
  const narrow = wall.chartGeometry(series, 300, 190);
  assert.equal(narrow.y(13), narrow.plot.top);
  assert.ok(narrow.ticks.length <= geometry.ticks.length);
  // Years appear in the labels only when the days cross one.
  const crossing = wall.buildSeries(days(['2025-12-30', 1], ['2026-01-02', 1]), '2026-01-03');
  assert.equal(wall.chartGeometry(crossing, 480, 230).ticks[0].label, '2025/12/30');
});

test('the words say only what is known: the summary, the slider text and the replay line', () => {
  const ready = wall.readGuildData(READY);
  assert.equal(wall.summaryText(ready), '小吉目前在 13 個伺服器，最近一個在 12 月 1 日加入');
  assert.equal(wall.summaryText({ state: 'plain', count: 22 }), '小吉目前在 22 個伺服器', 'no join date is claimed without days');
  const series = wall.buildSeries(days(['2026-08-28', 8], ['2026-09-01', 2]), '2026-09-02');
  assert.equal(wall.valueText(series, 0), '8/28，已有 8 個');
  assert.equal(wall.replayText(series, 0), '8/28，已有 8 個（當天新加入 8 個）');
  assert.equal(wall.replayText(series, 1), '8/29，已有 8 個', 'a day nobody joined adds no clause');
  assert.equal(wall.replayText(series, 4), '9/1，已有 10 個（當天新加入 2 個）');
  assert.match(wall.lastUpdatedText(UPDATED), /^最後更新：12\/01\s11:00$/u);
  assert.equal(wall.lastUpdatedText(null), '更新時間未提供');
});

// ---- Motion: the player and the policy --------------------------------------------------------------------------

function fakeTimers() {
  const queue = [];
  let nextId = 1;
  return {
    queue,
    setTimeout(fn, ms) { const id = nextId; nextId += 1; queue.push({ id, fn, ms }); return id; },
    clearTimeout(id) { const at = queue.findIndex((entry) => entry.id === id); if (at >= 0) queue.splice(at, 1); },
    runNext() { const entry = queue.shift(); entry?.fn(); return Boolean(entry); },
    runAll(limit = 5000) { let runs = 0; while (queue.length && runs < limit) { this.runNext(); runs += 1; } return runs; },
  };
}

function playerHarness({ lastIndex = 198, reduced = false } = {}) {
  const state = { index: lastIndex, reduced, states: [] };
  const timers = fakeTimers();
  const player = wall.createPlayer({
    lastIndex,
    getIndex: () => state.index,
    setIndex: (index) => { state.index = index; },
    isReduced: () => state.reduced,
    timers,
    onChange: (playing) => state.states.push(playing),
  });
  return { state, timers, player };
}

test('the replay moves only when the visitor presses play, restarts from the first day at the end, and stops at the last', () => {
  const { state, timers, player } = playerHarness();
  assert.equal(timers.queue.length, 0, 'nothing runs by itself');
  assert.equal(player.play(), true);
  assert.equal(state.index, 0, 'at the end it starts again from the first day');
  assert.deepEqual(state.states, [true]);
  const seen = [];
  while (timers.queue.length) { timers.runNext(); seen.push(state.index); }
  assert.equal(state.index, 198, 'ends on the last day, which is the full count');
  assert.deepEqual(state.states, [true, false]);
  assert.equal(player.isPlaying(), false);
  assert.ok(seen.every((value, i) => i === 0 || value >= seen[i - 1]), 'never goes back');
  // 198 days: 3 to 8 seconds in 60 ms steps.
  assert.ok(seen.length * 60 >= 3000 && seen.length * 60 <= 8100, `${seen.length} ticks`);
});

test('pausing and dragging stop it where it is', () => {
  const { state, timers, player } = playerHarness();
  state.index = 10;
  player.play();
  timers.runNext(); timers.runNext();
  const stoppedAt = state.index;
  player.stop();
  assert.equal(timers.queue.length, 0);
  assert.equal(state.index, stoppedAt);
  assert.equal(player.toggle(), true, 'toggle plays again from here');
  assert.equal(player.toggle(), undefined, 'and toggle stops');
  assert.equal(timers.queue.length, 0);
});

test('under reduced motion the replay never starts, and one running is stopped on its next step', () => {
  const idle = playerHarness({ reduced: true });
  assert.equal(idle.player.play(), false);
  assert.equal(idle.timers.queue.length, 0, 'no timer is even scheduled');
  assert.deepEqual(idle.state.states, []);

  const { state, timers, player } = playerHarness();
  state.index = 0;
  player.play();
  timers.runNext(); timers.runNext();
  const at = state.index;
  state.reduced = true; // the visitor turns on reduced motion in the middle of the replay
  timers.runNext();
  assert.equal(state.index, at, 'not one more step');
  assert.equal(timers.queue.length, 0);
  assert.equal(player.isPlaying(), false);
  assert.deepEqual(state.states, [true, false]);
});

test('the motion policy asks matchMedia, and without a working one it says "reduced"', () => {
  const asked = [];
  const query = { matches: false, listeners: [], addEventListener(type, fn) { this.listeners.push([type, fn]); } };
  const policy = wall.createMotionPolicy((text) => { asked.push(text); return query; });
  assert.deepEqual(asked, ['(prefers-reduced-motion: reduce)']);
  assert.equal(policy.reduced(), false);
  query.matches = true;
  assert.equal(policy.reduced(), true, 'read each time, not once');
  const listener = () => {};
  policy.onChange(listener);
  assert.deepEqual(query.listeners, [['change', listener]]);
  // Older Safari only has addListener.
  const old = { matches: false, added: [], addListener(fn) { this.added.push(fn); } };
  wall.createMotionPolicy(() => old).onChange(listener);
  assert.deepEqual(old.added, [listener]);
  // No matchMedia, or one that throws: no motion.
  assert.equal(wall.createMotionPolicy(undefined).reduced(), true);
  assert.equal(wall.createMotionPolicy(() => { throw new Error('no'); }).reduced(), true);
  assert.equal(wall.createMotionPolicy(() => ({ matches: false })).reduced(), false);
});

// ---- The page, against a small fake page -------------------------------------------------------------------------------

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.classes = new Set();
    this.styleProps = {};
    this.style = { setProperty: (name, value) => { this.styleProps[name] = value; } };
    this.hidden = false;
    this.checked = false;
    this.value = '';
    this.clientWidth = 480;
    this.ownText = '';
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      toggle: (name, force) => { if (force === undefined ? !this.classes.has(name) : force) this.classes.add(name); else this.classes.delete(name); },
      contains: (name) => this.classes.has(name),
    };
  }

  setAttribute(name, value) { this.attributes[name] = String(value); if (name === 'class') this.className = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  dispatch(type) { (this.listeners[type] || []).forEach((listener) => listener({ target: this })); }
  set className(value) { this.classes = new Set(String(value).split(/\s+/u).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  get textContent() { return this.ownText + this.children.map((child) => child.textContent).join(''); }
  is(name) { return this.classes.has(name); }
}

const PARTS = ['sub', 'next', 'milestone', 'remaining', 'unknown', 'unknown-detail', 'body', 'figure', 'wall', 'ladder', 'legend', 'plain',
  'single', 'unit', 'month', 'month-note', 'replay', 'chart', 'play', 'slider', 'replay-text', 'table', 'table-body', 'limits'];

// A page with the panel of index.html, a window whose reduced-motion setting, timers and IntersectionObserver the test controls.
function fakePage({ reduced = false, observer = true } = {}) {
  const parts = Object.fromEntries(PARTS.map((name) => [name, new FakeElement(name === 'month' ? 'input' : 'div')]));
  parts.wall.dataset.intro = 'done';
  parts.table.hidden = false;
  const panel = new FakeElement('section');
  panel.hidden = true;
  panel.querySelector = (selector) => {
    const name = selector.match(/^\[data-guild-([a-z-]+)\]$/u)?.[1];
    return (name && parts[name]) || null;
  };
  const doc = {
    querySelector: (selector) => (selector === '[data-guild-panel]' ? panel : null),
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
  };
  const timers = fakeTimers();
  const query = { matches: reduced, listeners: [], addEventListener(type, fn) { this.listeners.push(fn); } };
  const observers = [];
  const win = {
    matchMedia: () => query,
    setTimeout: (fn, ms) => timers.setTimeout(fn, ms),
    clearTimeout: (id) => timers.clearTimeout(id),
    addEventListener() {},
  };
  if (observer) {
    win.IntersectionObserver = class {
      constructor(callback) { this.callback = callback; this.disconnected = false; this.targets = []; observers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.disconnected = true; }
      fire(isIntersecting = true) { this.callback([{ isIntersecting }]); }
    };
  }
  const page = wall.mountPage(win, doc);
  return {
    page, parts, panel, timers, query, observers,
    setReduced(value) { query.matches = value; query.listeners.forEach((listener) => listener({ matches: value })); },
    render: (body) => page.render(body),
    litCells: () => parts.wall.children.filter((cell) => cell.is('is-lit')),
    cells: () => parts.wall.children,
  };
}

test('a ready picture: the wall, the milestone, the legend, the table and the replay all say the same count', () => {
  const t = fakePage();
  t.render(READY);
  assert.equal(t.panel.hidden, false);
  assert.equal(t.parts.body.hidden, false);
  assert.equal(t.parts.unknown.hidden, true);
  assert.equal(t.cells().length, 25, 'the next milestone is 25');
  assert.equal(t.litCells().length, 13);
  assert.equal(t.parts.wall.dataset.cols, '5');
  assert.equal(t.parts.milestone.textContent, '25');
  assert.equal(t.parts.remaining.textContent, '還差 12 個');
  assert.deepEqual(t.litCells().map((cell) => Number(cell.dataset.tier)), [3, 3, 3, 3, 3, 3, 2, 1, 1, 1, 1, 0, 0]);
  assert.ok(t.cells().filter((cell) => !cell.is('is-lit')).every((cell) => cell.dataset.tier === undefined), 'an empty cell has no colour');
  assert.equal(t.parts.figure.getAttribute('aria-label'), '小吉目前在 13 個伺服器，最近一個在 12 月 1 日加入');
  assert.equal(t.parts.legend.children.length, 4);
  assert.equal(t.parts.legend.children[0].textContent, '12 月（本月）');
  assert.equal(t.parts.legend.hidden, false);
  assert.equal(t.parts.plain.hidden, true);
  assert.equal(t.parts.unit.hidden, true);
  assert.deepEqual(t.parts.ladder.children.map((item) => [item.textContent, item.className]), [
    ['25', 'is-next'], ['50', ''], ['100', ''], ['250', ''], ['500', ''], ['1000', ''],
  ]);

  // The replay starts on the last day, whose number is the count.
  assert.equal(t.parts.replay.hidden, false);
  assert.equal(t.parts.slider.max, '198');
  assert.equal(t.parts.slider.value, '198');
  assert.equal(t.parts.slider.getAttribute('aria-valuetext'), '12/1，已有 13 個');
  assert.equal(t.parts['replay-text'].textContent, '12/1，已有 13 個（當天新加入 2 個）');
  assert.match(t.parts.chart.getAttribute('aria-label'), /累計到 2026\/12\/1 的 13 個$/u);

  // The table is the same days.
  const rows = t.parts['table-body'].children.map((row) => row.children.map((cell) => cell.textContent));
  assert.deepEqual(rows, [['2026-05-17', '3', '3'], ['2026-05-18', '1', '4'], ['2026-09-30', '2', '6'], ['2026-10-15', '1', '7'], ['2026-11-02', '4', '11'], ['2026-12-01', '2', '13']]);
  assert.equal(t.parts.table.hidden, false);
  assert.equal(t.parts.limits.hidden, false);
});

test('dragging the slider takes the wall and the chart back to that day, and the last day is the full count again', () => {
  const t = fakePage();
  t.render(READY);
  t.parts.slider.value = '0';
  t.parts.slider.dispatch('input');
  assert.equal(t.litCells().length, 3);
  assert.equal(t.parts['replay-text'].textContent, '5/17，已有 3 個（當天新加入 3 個）');
  assert.equal(t.parts.slider.getAttribute('aria-valuetext'), '5/17，已有 3 個');
  assert.equal(t.cells().length, 25, 'the wall keeps its size');
  t.parts.slider.value = '136'; // 2026-09-30
  t.parts.slider.dispatch('input');
  assert.equal(t.litCells().length, 6);
  assert.equal(t.parts.slider.getAttribute('aria-valuetext'), '9/30，已有 6 個');
  t.parts.slider.value = '198';
  t.parts.slider.dispatch('input');
  assert.equal(t.litCells().length, 13);
  // The colours stay what they are today: a cell never changes colour in the replay, it only goes out.
  assert.deepEqual(t.litCells().map((cell) => Number(cell.dataset.tier)), [3, 3, 3, 3, 3, 3, 2, 1, 1, 1, 1, 0, 0]);
});

test('the chart is drawn at the width it has, and again when that changes', () => {
  const t = fakePage();
  t.render(READY);
  const svg = t.parts.chart.children[0];
  assert.equal(svg.tagName, 'svg');
  assert.equal(svg.attributes.width, '480');
  assert.equal(svg.attributes['aria-hidden'], 'true');
  const labels = svg.children.filter((node) => node.tagName === 'text').map((node) => node.textContent);
  assert.ok(labels.includes('13') && labels.includes('0') && labels.includes('5/17') && labels.includes('12/1'));
  t.parts.chart.clientWidth = 300;
  t.render(READY);
  assert.equal(t.parts.chart.children[0].attributes.width, '300');
});

test('no days, or days that do not add up: a wall of one colour, no legend, no replay, and it says why', () => {
  for (const body of [payload(22, null), payload(22, undefined), payload(22, days(['2026-05-17', 3]))]) {
    const t = fakePage();
    t.render(body);
    assert.equal(t.litCells().length, 22);
    assert.ok(t.cells().every((cell) => cell.dataset.tier === undefined));
    assert.ok(t.parts.wall.classes.has('is-plain'));
    assert.equal(t.parts.legend.hidden, true);
    assert.equal(t.parts.replay.hidden, true);
    assert.equal(t.parts.table.hidden, true);
    assert.equal(t.parts.limits.hidden, true);
    assert.equal(t.parts.plain.hidden, false);
    assert.equal(t.parts.figure.getAttribute('aria-label'), '小吉目前在 22 個伺服器', 'no join date is claimed');
    assert.equal(t.parts.milestone.textContent, '25');
  }
  const none = fakePage();
  none.render(payload(0, null));
  assert.equal(none.litCells().length, 0);
  assert.equal(none.parts.plain.hidden, true, 'no servers, nothing to say about their dates');
});

test('all servers on one day: the wall and the words, no chart', () => {
  const t = fakePage();
  t.render(payload(7, days(['2026-11-20', 7])));
  assert.equal(t.litCells().length, 7);
  assert.equal(t.parts.replay.hidden, true);
  assert.equal(t.parts.single.hidden, false);
  assert.equal(t.parts.legend.hidden, false);
  assert.equal(t.parts.table.hidden, false);
  assert.equal(t.parts.slider.value, '', 'the slider is never set up');
});

test('past 500 one cell is 10 servers, said on the wall, and the last cell may be part full', () => {
  const t = fakePage();
  const joined = Array.from({ length: 553 }, (_, i) => ({ date: wall.taipeiDateOf(Date.UTC(2025, 4, 1 + i)), count: 1 }));
  t.render(payload(553, joined));
  assert.equal(t.cells().length, 100);
  assert.equal(t.parts.wall.dataset.cols, '10');
  assert.equal(t.litCells().length, 56, '55 full cells and one that is part full');
  assert.equal(t.litCells().filter((cell) => cell.is('is-partial')).length, 1);
  assert.equal(t.parts.unit.hidden, false);
  assert.equal(t.parts.unit.textContent, '1 格 = 10 個');
  assert.equal(t.parts.milestone.textContent, '1000');
});

test('a count that is null shows "暫時無法確認" and the last update, never 0, the old wall or the old chart', () => {
  const t = fakePage();
  t.render(READY);
  assert.equal(t.litCells().length, 13);
  t.render(payload(null, null, '2026-12-01T03:00:00.000Z'));
  assert.equal(t.panel.hidden, false);
  assert.equal(t.parts.unknown.hidden, false);
  assert.equal(t.parts.body.hidden, true, 'the wall, the legend, the chart and the table are all behind it');
  assert.equal(t.parts.next.hidden, true);
  assert.match(t.parts['unknown-detail'].textContent, /^最後更新：12\/01\s11:00。/u);
  assert.doesNotMatch(t.parts['unknown-detail'].textContent, /\d+ 個/u, 'no number of servers');
  assert.equal(t.cells().length, 0, 'the old wall is taken down, not just covered');
  assert.equal(t.parts.chart.children.length, 0, 'and so is the old chart');
  assert.equal(t.parts['table-body'].children.length, 0);
  assert.equal(t.parts.figure.getAttribute('aria-label'), '');
  // The page then recovers when a real count comes back.
  t.render(READY);
  assert.equal(t.parts.unknown.hidden, true);
  assert.equal(t.parts.body.hidden, false);
});

test('when the overview cannot be read at all the panel is hidden, and a stale player does not keep running', () => {
  const t = fakePage();
  t.render(READY);
  t.parts.play.dispatch('click');
  assert.ok(t.timers.queue.length > 0);
  t.render({ bot: { status: 'unknown' } });
  assert.equal(t.panel.hidden, true);
  assert.equal(t.timers.queue.length, 0, 'the replay was stopped with the panel');
  assert.equal(t.cells().length, 0, 'nothing of the old wall is left');
});

test('"本月資料": this month\'s cells are marked, and the page says so plainly when there are none', () => {
  const t = fakePage();
  t.render(READY);
  assert.equal(t.parts.wall.dataset.month, 'off');
  t.parts.month.checked = true;
  t.parts.month.dispatch('change');
  assert.equal(t.parts.wall.dataset.month, 'on');
  assert.equal(t.parts['month-note'].textContent, '本月新加入的伺服器已經標出來了');
  assert.equal(t.cells().filter((cell) => cell.dataset.tier === '0').length, 2);
  // Looking back at a day before this month: the page says there is nothing of this month to see yet.
  t.parts.slider.value = '100';
  t.parts.slider.dispatch('input');
  assert.equal(t.parts['month-note'].textContent, '回放到的這一天，還看不到本月加入的伺服器');
  t.parts.month.checked = false;
  t.parts.month.dispatch('change');
  assert.equal(t.parts.wall.dataset.month, 'off');
  assert.equal(t.parts['month-note'].textContent, '');

  const early = fakePage();
  early.render(payload(5, days(['2026-10-01', 2], ['2026-11-30', 3])));
  early.parts.month.checked = true;
  early.parts.month.dispatch('change');
  assert.equal(early.parts['month-note'].textContent, '本月還沒有新加入的伺服器');
  assert.equal(early.cells().filter((cell) => cell.dataset.tier === '0').length, 0, 'nothing to mark, so nothing animates');
  // A wall without dates cannot mark a month.
  const plain = fakePage();
  plain.render(payload(5, null));
  plain.parts.month.checked = true;
  plain.parts.month.dispatch('change');
  assert.match(plain.parts['month-note'].textContent, /暫時無法確認/u);
});

test('reduced motion: the page is its final picture from the first frame, with no hidden state, no timer and no play button', () => {
  const t = fakePage({ reduced: true });
  t.render(READY);
  assert.equal(t.parts.wall.dataset.intro, 'done', 'never "pending": nothing is hidden waiting for an animation');
  assert.equal(t.observers.length, 0, 'not even an observer waits for the wall to be seen');
  assert.equal(t.timers.queue.length, 0, 'no delay of any kind');
  assert.equal(t.parts.play.hidden, true, 'no play button');
  assert.equal(t.litCells().length, 13);
  // The slider still works.
  t.parts.slider.value = '0';
  t.parts.slider.dispatch('input');
  assert.equal(t.litCells().length, 3);
  // The play button, if something clicked it anyway, does nothing.
  t.parts.play.dispatch('click');
  assert.equal(t.timers.queue.length, 0);
  assert.equal(t.parts.slider.value, '0');
  // Ticking "本月資料" sets the still marker only; the cells are not asked to animate by script.
  t.parts.month.checked = true;
  t.parts.month.dispatch('change');
  assert.equal(t.timers.queue.length, 0);
});

test('with no matchMedia at all the page treats it as reduced motion', () => {
  const parts = Object.fromEntries(PARTS.map((name) => [name, new FakeElement('div')]));
  const panel = new FakeElement('section');
  panel.querySelector = (selector) => parts[selector.match(/^\[data-guild-([a-z-]+)\]$/u)?.[1]] || null;
  const timers = fakeTimers();
  const page = wall.mountPage({ setTimeout: (fn, ms) => timers.setTimeout(fn, ms), clearTimeout: (id) => timers.clearTimeout(id), IntersectionObserver: class { constructor() { throw new Error('must not be used'); } } },
    { querySelector: () => panel, createElement: (tag) => new FakeElement(tag), createElementNS: (_n, tag) => new FakeElement(tag) });
  page.render(READY);
  assert.equal(parts.wall.dataset.intro, 'done');
  assert.equal(parts.play.hidden, true);
  assert.equal(timers.queue.length, 0);
});

test('no reduced-motion request: the cells wait, pop in once when first seen, and never again', () => {
  const t = fakePage({ reduced: false });
  t.render(READY);
  assert.equal(t.parts.wall.dataset.intro, 'pending');
  assert.equal(t.observers.length, 1);
  assert.equal(t.parts.play.hidden, false);
  // Not on screen yet: nothing happens.
  t.observers[0].fire(false);
  assert.equal(t.parts.wall.dataset.intro, 'pending');
  // The first time it is seen: it plays, then settles.
  t.observers[0].fire(true);
  assert.equal(t.parts.wall.dataset.intro, 'playing');
  assert.equal(t.observers[0].disconnected, true);
  assert.equal(t.timers.queue.length, 1);
  t.timers.runNext();
  assert.equal(t.parts.wall.dataset.intro, 'done');
  // Drawing again (a refresh of the data) does not replay it.
  t.render(READY);
  assert.equal(t.parts.wall.dataset.intro, 'done');
  assert.equal(t.observers.length, 1);
  // The pop is spread over about 1.2 seconds in all.
  const step = Number.parseFloat(t.parts.wall.styleProps['--pop-step']);
  const popMs = Number.parseFloat(t.parts.wall.styleProps['--pop-ms']);
  assert.ok(Math.abs(step * 12 + popMs - 1200) < 1, `${step} ms a cell`);
});

test('turning reduced motion on while the cells are waiting or the replay is running ends both at once', () => {
  const waiting = fakePage();
  waiting.render(READY);
  assert.equal(waiting.parts.wall.dataset.intro, 'pending');
  waiting.setReduced(true);
  assert.equal(waiting.parts.wall.dataset.intro, 'done', 'the hidden state is dropped immediately');
  assert.equal(waiting.parts.play.hidden, true);
  assert.equal(waiting.observers[0].disconnected, true);

  const playing = fakePage();
  playing.render(READY);
  playing.observers[0].fire(true);
  playing.timers.runNext();
  playing.parts.play.dispatch('click');
  assert.equal(playing.parts.play.textContent, '暫停');
  playing.timers.runNext(); playing.timers.runNext();
  const at = playing.parts.slider.value;
  playing.setReduced(true);
  assert.equal(playing.parts.play.hidden, true);
  assert.equal(playing.parts.play.textContent, '播放');
  assert.equal(playing.timers.queue.length, 0, 'the replay stopped and left no timer behind');
  assert.equal(playing.parts.slider.value, at, 'it stays where it was');
  // And back: the button returns, nothing starts by itself.
  playing.setReduced(false);
  assert.equal(playing.parts.play.hidden, false);
  assert.equal(playing.timers.queue.length, 0);
});

test('a visitor playing the replay watches the wall fill up to the count, and dragging stops it', () => {
  const t = fakePage();
  t.render(READY);
  t.observers[0].fire(true);
  t.timers.runNext();
  t.parts.play.dispatch('click');
  assert.equal(t.parts.slider.value, '0', 'from the first day');
  assert.equal(t.litCells().length, 3);
  assert.equal(t.parts.play.textContent, '暫停');
  t.timers.runNext(); t.timers.runNext(); t.timers.runNext();
  t.parts.slider.value = String(Number(t.parts.slider.value));
  t.parts.slider.dispatch('input');
  assert.equal(t.parts.play.textContent, '播放', 'dragging stops the playing');
  assert.equal(t.timers.queue.length, 0);
  t.parts.play.dispatch('click');
  t.timers.runAll();
  assert.equal(t.parts.slider.value, '198');
  assert.equal(t.litCells().length, 13, 'the last day is the count on the card');
  assert.equal(t.parts.play.textContent, '播放');
});

test('the page never carries a name, an id or a member count, only dates and numbers', () => {
  const t = fakePage();
  t.render(payload(13, READY_DAYS));
  const text = [];
  const walk = (node) => { text.push(node.ownText, ...Object.values(node.attributes)); node.children.forEach(walk); };
  Object.values(t.parts).forEach(walk);
  assert.doesNotMatch(text.join(' '), /\b\d{17,20}\b/u);
});

// ---- Static checks of the files ---------------------------------------------------------------------------------------

function matchingBrace(text, open) {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error('unbalanced braces');
}

function atBlocks(css, kind) {
  const found = [];
  const pattern = new RegExp(`@${kind}\\s+([^{]+)\\{`, 'gu');
  for (const match of css.matchAll(pattern)) {
    const open = match.index + match[0].length - 1;
    const close = matchingBrace(css, open);
    found.push({ header: match[1].trim(), start: match.index, end: close + 1, body: css.slice(open + 1, close) });
  }
  return found;
}

function withoutBlocks(css, blocks) {
  let result = css;
  for (const block of [...blocks].sort((a, b) => b.start - a.start)) result = result.slice(0, block.start) + result.slice(block.end);
  return result;
}

const WEBSITE_CSS = fs.readdirSync(path.join(ROOT, 'website')).filter((file) => file.endsWith('.css')).map((file) => [file, read(`website/${file}`)]);
// The animations the site had before the wall (every page loads styles.css, whose global reduced-motion rule covers them).
const EARLIER_KEYFRAMES = new Set(['breathe', 'happy-hop', 'heart-rise', 'companion-pop', 'status-spin']);

test('every new animation lives only under prefers-reduced-motion: no-preference, so reduced motion never sees it', () => {
  let checked = 0;
  for (const [file, css] of WEBSITE_CSS) {
    const noPreference = atBlocks(css, 'media').filter((block) => /prefers-reduced-motion:\s*no-preference/u.test(block.header));
    const outside = withoutBlocks(css, [...noPreference, ...atBlocks(css, 'keyframes')]);
    for (const { header } of atBlocks(css, 'keyframes')) {
      if (EARLIER_KEYFRAMES.has(header)) continue;
      checked += 1;
      const inNoPreference = noPreference.some((block) => new RegExp(`animation[^;]*\\b${header}\\b`, 'u').test(block.body));
      assert.ok(inNoPreference, `${file}: @keyframes ${header} is used under no-preference`);
      assert.doesNotMatch(outside, new RegExp(`animation[^;]*\\b${header}\\b`, 'u'), `${file}: ${header} is also used outside the no-preference block`);
    }
  }
  assert.ok(checked >= 2, 'the wall has its two animations');
  // Nothing in the wall's stylesheet animates or transitions outside that block, and no hidden state is set outside it.
  const wallCss = read('website/guildWall.css');
  const motionBlocks = atBlocks(wallCss, 'media').filter((block) => /no-preference|:\s*reduce/u.test(block.header));
  const outsideWall = withoutBlocks(wallCss, [...motionBlocks, ...atBlocks(wallCss, 'keyframes')]).replace(/\/\*[\s\S]*?\*\//gu, '');
  assert.doesNotMatch(outsideWall, /animation|transition/u, 'no animation or transition outside the motion blocks');
  assert.doesNotMatch(outsideWall, /data-intro="pending"/u, 'the waiting look is only set under no-preference');
});

test('the global reduced-motion rule zeroes delays as well as durations, and the wall has its own reduce block', () => {
  const css = read('website/styles.css');
  const reduce = atBlocks(css, 'media').find((block) => /prefers-reduced-motion:\s*reduce/u.test(block.header));
  assert.ok(reduce, 'styles.css has a reduced-motion block');
  assert.match(reduce.body, /animation-duration: 0\.01ms !important/u);
  assert.match(reduce.body, /animation-delay: 0s !important/u, 'a delayed animation would otherwise leave its element hidden');
  assert.match(reduce.body, /transition-delay: 0s !important/u);
  const own = atBlocks(read('website/guildWall.css'), 'media').find((block) => /:\s*reduce/u.test(block.header));
  assert.ok(own, 'guildWall.css has a reduced-motion block');
  assert.match(own.body, /animation: none !important/u);
});

test('guildWall.js moves nothing by script except through the timers its player is given, and asks matchMedia', () => {
  const source = read('website/guildWall.js');
  assert.match(source, /\(prefers-reduced-motion: reduce\)/u);
  assert.match(source, /matchMedia/u);
  for (const forbidden of [/requestAnimationFrame/u, /setInterval/u, /\.animate\(/u, /scrollTo/u, /scrollIntoView/u, /behavior:\s*['"]smooth/u, /innerHTML|outerHTML|insertAdjacentHTML/u]) {
    assert.doesNotMatch(source, forbidden, String(forbidden));
  }
  // Every timer is the one the page hands in (timers.*) or the window's own inside that hand-in.
  const calls = [...source.matchAll(/(\w+)\.(setTimeout|clearTimeout)\(/gu)].map(([, owner]) => owner);
  assert.ok(calls.every((owner) => owner === 'timers' || owner === 'win'), `timers used through ${new Set(calls)}`);
  assert.ok(!/(^|[^.\w])(setTimeout|clearTimeout)\(/u.test(source), 'no bare timer call');
  // There is no setting that forces animation on.
  assert.doesNotMatch(read('website/index.html') + source + read('website/guildWall.css'), /強制|force.?motion|always.?animate/iu);
});

test('the page is its final picture without any script: the wall starts in its done state', () => {
  const html = read('website/index.html');
  const wallTag = html.match(/<div class="guild-wall"[^>]*>/u)[0];
  assert.match(wallTag, /data-intro="done"/u);
  assert.match(wallTag, /aria-hidden="true"/u);
  assert.match(html, /<div class="guild-figure" role="img" data-guild-figure aria-label="">/u);
  assert.match(html, /<section class="guild-panel" data-guild-panel aria-labelledby="guild-title" hidden>/u, 'hidden until the overview answers');
  assert.match(html, /<label for="guild-slider">/u);
  assert.doesNotMatch(html.match(/<button[^>]*data-guild-play[^>]*>/u)[0], /aria-pressed/u, 'the button is named by its text (播放 / 暫停), not also marked pressed');
  assert.match(html, /<input id="guild-slider" class="guild-slider" data-guild-slider type="range"/u);
  assert.ok(html.indexOf('guildWall.js') < html.indexOf('app.js'), 'the wall loads before the script that feeds it');
  assert.match(html, /<link rel="stylesheet" href=".\/guildWall.css" \/>/u);
});

test('touch targets are at least 44 px: the slider, the play button and the "本月資料" row', () => {
  const css = read('website/guildWall.css');
  assert.match(css, /\.guild-slider \{[^}]*height: 44px/u);
  assert.match(css, /\.guild-play \{[^}]*min-height: 44px/u);
  assert.match(css, /\.guild-month-label \{[^}]*min-height: 44px/u);
  assert.match(css, /\.guild-details summary \{[^}]*min-height: 44px/u);
});

// ---- The colours ---------------------------------------------------------------------------------------------------

function cssBlock(css, selector) {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `styles.css has no ${selector} block`);
  const body = css.slice(start, matchingBrace(css, css.indexOf('{', start)));
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/gu)].map(([, name, value]) => [name, value.trim()]));
}

function luminance(hex) {
  const channel = (offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

test('the wall colours hold up in both palettes: the edge reads on the page, and each month is told from the next', () => {
  const css = read('website/styles.css');
  const palettes = { day: cssBlock(css, ':root'), night: cssBlock(css, 'html[data-theme="night"]'), dark: cssBlock(css, '  html:not([data-theme])') };
  for (const [name, tokens] of Object.entries(palettes)) {
    for (const token of ['--wall-month-0', '--wall-month-1', '--wall-month-2', '--wall-older', '--wall-plain', '--bg', '--accent-text']) {
      assert.match(tokens[token] || '', /^#[0-9a-f]{6}$/iu, `${name} ${token} is a plain hex colour`);
    }
    const steps = [tokens['--wall-month-0'], tokens['--wall-month-1'], tokens['--wall-month-2'], tokens['--wall-older']];
    assert.ok(contrast(tokens['--accent-text'], tokens['--bg']) >= 3, `${name}: a lit cell's edge is at least 3:1 against the page`);
    for (let index = 1; index < steps.length; index += 1) {
      assert.ok(contrast(steps[index], steps[index - 1]) >= 1.25, `${name}: month step ${index} is told from step ${index - 1}`);
    }
    assert.ok(contrast(steps[0], tokens['--bg']) >= 3, `${name}: this month's colour is at least 3:1 against the page`);
    assert.ok(contrast(steps[3], tokens['--bg']) >= 1.15, `${name}: the oldest colour is still seen against the page`);
    assert.ok(contrast(tokens['--wall-plain'], tokens['--bg']) >= 1.5, `${name}: the one-colour wall is seen against the page`);
    // Newer is always the stronger step: lighter on the day palette's paper, brighter on the night one's.
    const order = steps.map((step) => contrast(step, tokens['--bg']));
    assert.deepEqual([...order].sort((x, y) => y - x), order, `${name}: this month is the strongest step`);
  }
  assert.deepEqual(palettes.dark, palettes.night, 'the no-JavaScript dark preference repeats the night palette');
});

// ---- The words ---------------------------------------------------------------------------------------------------------

test('the words state facts only, and the chart carries its caption and its limits', () => {
  const html = read('website/index.html');
  const panel = html.match(/<section class="guild-panel"[\s\S]*?<\/section>/u)[0];
  const source = read('website/guildWall.js');
  const words = `${panel}\n${source}`;
  assert.doesNotMatch(words, /已驗證|官方認證|認證|保證|驗證通過/u, 'no claim of verification or certification');
  assert.ok(panel.includes('<figcaption>目前仍在的伺服器，依加入日累計</figcaption>'));
  assert.ok(panel.includes('暫時無法確認') || source.includes('暫時無法確認'));
  assert.ok(source.includes('暫時無法確認') && source.includes('不拿舊的來代替'));
  assert.ok(panel.includes('本月資料') && panel.includes('查看資料表') && panel.includes('這張圖的限制'));
  assert.match(panel, /已經離開的伺服器不在裡面/u);
  assert.match(panel, /重新邀請的那天/u);
  assert.match(panel, /沒有另外保存每一天的歷史紀錄/u);
  assert.match(source, /1 格 = \$\{layout\.unit\} 個/u);
  assert.match(source, /下一站|還差/u);
  assert.ok(html.includes('下一站 <strong data-guild-milestone>'));
  assert.ok(html.includes('只顯示數量與加入日期，不公開任何伺服器名稱'));
});

test('the homepage still carries no live number of its own: every figure comes from the status API', () => {
  const html = read('website/index.html');
  const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/gu, '');
  assert.doesNotMatch(withoutScripts, /\d+\s*(?:個|台|座)\s*(?:伺服器|群組)/u);
  assert.doesNotMatch(withoutScripts, /adoptedCount|joinedByDay/u);
  assert.doesNotMatch(read('website/guildWall.js'), /\b22\b/u, 'no example number in the script');
});

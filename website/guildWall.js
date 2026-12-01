(function exposeGuildWall(root, factory) {
  'use strict';

  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.XiaojiGuildWall = api;
})(typeof globalThis === 'object' ? globalThis : this, function createGuildWall(root) {
  'use strict';

  // The homepage card "使用小吉的伺服器" as a picture (docs/WEBSITE_ARCHITECTURE.md, section 12): a wall with one cell per
  // server, coloured by the Taipei month the server joined; the next milestone; a step chart of the servers still here by
  // join day with a slider to look back at one day; and an outline that spreads from this month's cells.
  //
  // The data is only what the overview API carries: guilds.adoptedCount and guilds.joinedByDay ([{ date, count }], dates and
  // numbers, no name and no id). The page never draws what does not add up: a count that is null is "暫時無法確認" (no
  // wall, no chart, no old numbers), days that do not add up to the count give a wall without colours or a replay, and the
  // chart's last point is always the count the card shows.
  //
  // Motion: prefers-reduced-motion decides everything and nothing overrides it. The page starts as its final picture; the
  // "hidden until it pops in" state is only set when the visitor has not asked for reduced motion, and is dropped the moment
  // they do. The replay is moved by the visitor (a slider, or the play button, which does not exist under reduced motion),
  // never on its own. All timing goes through the `timers` the player is given, so a test can drive it and flip the setting
  // in the middle.

  const MILESTONES = Object.freeze([25, 50, 100, 250, 500, 1000]);
  const MAX_DAYS = 1000;
  const MAX_SPAN_DAYS = 4000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
  const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';
  // The pop-in lasts about 1.2 seconds from the first cell to the last one settling (each cell takes POP_MS).
  const INTRO_MS = 1200;
  const POP_MS = 320;
  const INTRO_SETTLE_MS = 1600;
  const TICK_MS = 60;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // ---- Dates (Taipei calendar days, as 'YYYY-MM-DD') ---------------------------------------------------------------

  function taipeiDateOf(ms) {
    return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
  }

  function dayNumber(date) {
    return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
  }

  function dateOfDayNumber(number) {
    return new Date(number * DAY_MS).toISOString().slice(0, 10);
  }

  function isCalendarDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
    const parsed = Date.parse(`${value}T00:00:00.000Z`);
    return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
  }

  function monthIndex(date) {
    return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
  }

  // 0 for a server that joined this Taipei month, 1 last month, 2 the month before, 3 anything older.
  function tierOf(date, today) {
    return Math.min(3, Math.max(0, monthIndex(today) - monthIndex(date)));
  }

  // "8/28", or "2026/8/28" when the days span more than one year.
  function formatDate(date, withYear) {
    const [year, month, day] = date.split('-').map(Number);
    return withYear ? `${year}/${month}/${day}` : `${month}/${day}`;
  }

  // ---- The data ----------------------------------------------------------------------------------------------------

  // The days of a snapshot: oldest first, one entry per real day, none after today, adding up to the count exactly.
  // null for anything else (the worker already drops such a list, this is the page's own check).
  function validDays(value, count, today) {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DAYS) return null;
    const days = [];
    let total = 0;
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || !isCalendarDate(entry.date) || entry.date > today
        || !Number.isSafeInteger(entry.count) || entry.count < 1) return null;
      if (days.length && entry.date <= days[days.length - 1].date) return null;
      total += entry.count;
      if (total > count) return null;
      days.push({ date: entry.date, count: entry.count });
    }
    if (total !== count) return null;
    return dayNumber(today) - dayNumber(days[0].date) < MAX_SPAN_DAYS ? days : null;
  }

  // What the overview says about the servers:
  //   absent  - no guilds in the payload (the overview could not be read) or an odd count: nothing is drawn
  //   unknown - the count is null (a snapshot that stopped arriving): only "暫時無法確認"
  //   plain   - a real count without usable days: a wall of one colour, no replay
  //   ready   - a real count and days that add up to it
  function readGuildData(payload) {
    const guilds = payload && typeof payload === 'object' ? payload.guilds : undefined;
    if (!guilds || typeof guilds !== 'object') return { state: 'absent' };
    const count = guilds.adoptedCount;
    if (count === null) return { state: 'unknown', updatedAt: payload.updatedAt };
    if (!Number.isSafeInteger(count) || count < 0) return { state: 'absent' };
    const updatedMs = Date.parse(payload.updatedAt);
    const today = Number.isFinite(updatedMs) ? taipeiDateOf(updatedMs) : null;
    const days = today ? validDays(guilds.joinedByDay, count, today) : null;
    return days ? { state: 'ready', count, days, today } : { state: 'plain', count };
  }

  // One entry per calendar day from the first join to today: how many joined that day and how many are there by then.
  function buildSeries(days, today) {
    const added = new Map(days.map((day) => [day.date, day.count]));
    const first = dayNumber(days[0].date);
    const series = [];
    let total = 0;
    for (let number = first; number <= dayNumber(today); number += 1) {
      const date = dateOfDayNumber(number);
      const count = added.get(date) || 0;
      total += count;
      series.push({ date, added: count, total });
    }
    return series;
  }

  // ---- The wall ----------------------------------------------------------------------------------------------------

  function nextMilestone(count) {
    return MILESTONES.find((milestone) => milestone > count) || (Math.floor(count / 1000) + 1) * 1000;
  }

  // One cell per server up to 500, then one per 10 (per 100 beyond 5000). The wall always holds as many cells as the next
  // milestone, so a cell never grows to fill the room: more cells means smaller cells and more columns.
  function wallLayout(count) {
    const unit = count > 5000 ? 100 : count > 500 ? 10 : 1;
    const milestone = nextMilestone(count);
    const cells = milestone / unit;
    return { unit, milestone, cells, cols: cells <= 25 ? 5 : cells <= 100 ? 10 : 25 };
  }

  // How many cells a number of servers lights: the full ones, and whether one more is only partly filled.
  function litCells(servers, unit) {
    return { full: Math.floor(servers / unit), partial: servers % unit > 0 };
  }

  // The colour step of each lit cell, in join order. A cell standing for several servers takes the step of its newest one.
  function cellTiers(days, today, unit) {
    const perServer = [];
    for (const day of days) {
      const tier = tierOf(day.date, today);
      for (let index = 0; index < day.count; index += 1) perServer.push(tier);
    }
    const tiers = [];
    for (let cell = 0; cell * unit < perServer.length; cell += 1) {
      tiers.push(perServer[Math.min((cell + 1) * unit, perServer.length) - 1]);
    }
    return tiers;
  }

  function monthLabels(today) {
    const month = Number(today.slice(5, 7));
    const back = (steps) => ((month - 1 - steps + 24) % 12) + 1;
    return [`${back(0)} 月（本月）`, `${back(1)} 月`, `${back(2)} 月`, `${back(3)} 月以前`];
  }

  // ---- The step chart ----------------------------------------------------------------------------------------------

  // The geometry of the chart in pixels: a step line (the count only changes on a join day) from the first join to today,
  // its last point at the full count. Labels: the first day, today and a few month starts in between that fit.
  function chartGeometry(series, width, height) {
    const plot = { left: 40, right: 14, top: 16, bottom: 30 };
    const last = series.length - 1;
    const yMax = series[last].total;
    const x = (index) => plot.left + ((width - plot.left - plot.right) * index) / Math.max(1, last);
    const y = (value) => plot.top + (height - plot.top - plot.bottom) * (1 - value / Math.max(1, yMax));
    let line = `M${x(0).toFixed(1)} ${y(series[0].total).toFixed(1)}`;
    for (let index = 1; index <= last; index += 1) {
      if (series[index].total !== series[index - 1].total) {
        line += ` H${x(index).toFixed(1)} V${y(series[index].total).toFixed(1)}`;
      }
    }
    line += ` H${x(last).toFixed(1)}`;
    const baseline = y(0).toFixed(1);
    const area = `${line} V${baseline} H${x(0).toFixed(1)} Z`;
    const withYear = series[0].date.slice(0, 4) !== series[last].date.slice(0, 4);
    const ticks = [{ index: 0, label: formatDate(series[0].date, withYear), anchor: 'start' }];
    const minGap = 64;
    let lastX = x(0);
    for (let index = 1; index < last; index += 1) {
      if (series[index].date.endsWith('-01') && x(index) - lastX >= minGap && x(last) - x(index) >= minGap) {
        ticks.push({ index, label: formatDate(series[index].date, withYear), anchor: 'middle' });
        lastX = x(index);
      }
    }
    if (last > 0) ticks.push({ index: last, label: formatDate(series[last].date, withYear), anchor: 'end' });
    return { width, height, plot, x, y, line, area, baseline, yMax, ticks, last };
  }

  // ---- Text --------------------------------------------------------------------------------------------------------

  function summaryText(data) {
    const base = `小吉目前在 ${data.count} 個伺服器`;
    if (data.state !== 'ready') return base;
    const [, month, day] = data.days[data.days.length - 1].date.split('-').map(Number);
    return `${base}，最近一個在 ${month} 月 ${day} 日加入`;
  }

  function chartSummaryText(series) {
    const first = series[0];
    const last = series[series.length - 1];
    return `階梯圖：${formatDate(first.date, true)} 有 ${first.total} 個，累計到 ${formatDate(last.date, true)} 的 ${last.total} 個`;
  }

  function valueText(series, index) {
    const point = series[index];
    const withYear = series[0].date.slice(0, 4) !== series[series.length - 1].date.slice(0, 4);
    return `${formatDate(point.date, withYear)}，已有 ${point.total} 個`;
  }

  function replayText(series, index) {
    const point = series[index];
    return `${valueText(series, index)}${point.added > 0 ? `（當天新加入 ${point.added} 個）` : ''}`;
  }

  function lastUpdatedText(updatedAt) {
    const ms = Date.parse(updatedAt);
    if (!Number.isFinite(ms)) return '更新時間未提供';
    return `最後更新：${new Intl.DateTimeFormat('zh-TW', {
      timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(ms)}`;
  }

  // ---- Motion ------------------------------------------------------------------------------------------------------

  // Reads prefers-reduced-motion. Without a working matchMedia it answers "reduced": no motion is the safe side.
  function createMotionPolicy(matchMedia) {
    let query = null;
    try {
      query = typeof matchMedia === 'function' ? matchMedia(REDUCED_QUERY) : null;
    } catch (_error) {
      query = null;
    }
    return {
      reduced: () => (query ? query.matches === true : true),
      onChange(listener) {
        if (!query) return;
        if (typeof query.addEventListener === 'function') query.addEventListener('change', listener);
        else if (typeof query.addListener === 'function') query.addListener(listener);
      },
    };
  }

  // Plays the replay: moves the index from where it is to the last one, a step every TICK_MS, 3 to 8 seconds in all.
  // It starts only when the visitor presses play and the setting is not "reduced", and stops itself the moment that
  // changes. `timers` is { setTimeout, clearTimeout }.
  function createPlayer({ lastIndex, getIndex, setIndex, isReduced, timers, onChange = () => {} }) {
    let timer = null;
    let position = 0;
    let playing = false;
    const duration = Math.min(8000, Math.max(3000, lastIndex * 40));
    const perTick = lastIndex / (duration / TICK_MS);

    function stop() {
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      if (playing) {
        playing = false;
        onChange(false);
      }
    }

    function tick() {
      timer = null;
      if (isReduced()) {
        stop();
        return;
      }
      position = Math.min(lastIndex, position + perTick);
      setIndex(Math.round(position));
      if (position >= lastIndex) stop();
      else timer = timers.setTimeout(tick, TICK_MS);
    }

    function play() {
      if (playing || lastIndex < 1 || isReduced()) return false;
      if (getIndex() >= lastIndex) setIndex(0);
      position = getIndex();
      playing = true;
      onChange(true);
      timer = timers.setTimeout(tick, TICK_MS);
      return true;
    }

    return { play, stop, toggle: () => (playing ? stop() : play()), isPlaying: () => playing };
  }

  // ---- The page ----------------------------------------------------------------------------------------------------

  function mountPage(win, doc) {
    const panel = doc.querySelector('[data-guild-panel]');
    if (!panel) return { render() {} };
    const part = (name) => panel.querySelector(`[data-guild-${name}]`);
    const el = {
      sub: part('sub'),
      next: part('next'),
      milestone: part('milestone'),
      remaining: part('remaining'),
      unknown: part('unknown'),
      unknownDetail: part('unknown-detail'),
      body: part('body'),
      figure: part('figure'),
      wall: part('wall'),
      ladder: part('ladder'),
      legend: part('legend'),
      plain: part('plain'),
      single: part('single'),
      unit: part('unit'),
      monthBox: part('month'),
      monthNote: part('month-note'),
      replay: part('replay'),
      chart: part('chart'),
      play: part('play'),
      slider: part('slider'),
      replayText: part('replay-text'),
      table: part('table'),
      tableBody: part('table-body'),
      limits: part('limits'),
    };
    const policy = createMotionPolicy(win.matchMedia ? win.matchMedia.bind(win) : null);
    const timers = { setTimeout: (...args) => win.setTimeout(...args), clearTimeout: (...args) => win.clearTimeout(...args) };
    let state = null;
    let introPlayed = false;
    let observer = null;
    let resizeTimer = null;

    function make(tag, attributes = {}, text) {
      const node = doc.createElement(tag);
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function svg(tag, attributes = {}, text) {
      const node = doc.createElementNS(SVG_NS, tag);
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function setIntro(value) {
      if (el.wall) el.wall.dataset.intro = value;
    }

    // The pop-in of the cells, once, the first time the wall is on screen. Only when the visitor has not asked for reduced
    // motion; the "pending" look (cells hidden) exists only under that same condition in the stylesheet.
    function setupIntro() {
      if (observer) observer.disconnect();
      observer = null;
      if (introPlayed || policy.reduced() || typeof win.IntersectionObserver !== 'function') {
        setIntro('done');
        return;
      }
      setIntro('pending');
      observer = new win.IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        observer = null;
        if (policy.reduced()) {
          setIntro('done');
          return;
        }
        introPlayed = true;
        setIntro('playing');
        timers.setTimeout(() => setIntro('done'), INTRO_SETTLE_MS);
      }, { threshold: 0.3 });
      observer.observe(el.wall);
    }

    // Stops the replay and the waiting, and takes down whatever was drawn, so an old wall or chart is never left behind.
    function stopEverything() {
      if (state?.player) state.player.stop();
      if (observer) observer.disconnect();
      observer = null;
      state = null;
      el.wall.replaceChildren();
      el.chart.replaceChildren();
      el.legend.replaceChildren();
      el.tableBody.replaceChildren();
      el.figure.setAttribute('aria-label', '');
    }

    function showOnly(mode) {
      panel.hidden = mode === 'hidden';
      if (el.unknown) el.unknown.hidden = mode !== 'unknown';
      if (el.body) el.body.hidden = mode === 'unknown';
      if (el.next) el.next.hidden = mode === 'unknown';
      if (el.sub) el.sub.hidden = mode === 'unknown';
    }

    function renderUnknown(data) {
      showOnly('unknown');
      el.unknownDetail.textContent = `${lastUpdatedText(data.updatedAt)}。小吉沒有收到新的伺服器資料，所以不顯示數字和圖，也不拿舊的來代替。`;
    }

    function buildWall(data, layout) {
      const wall = el.wall;
      wall.replaceChildren();
      wall.dataset.cols = String(layout.cols);
      wall.dataset.month = 'off';
      wall.classList.toggle('is-plain', data.state !== 'ready');
      const tiers = data.state === 'ready' ? cellTiers(data.days, data.today, layout.unit) : [];
      const lit = litCells(data.count, layout.unit);
      const litCount = lit.full + (lit.partial ? 1 : 0);
      const cells = [];
      for (let index = 0; index < layout.cells; index += 1) {
        const cell = make('span', { class: 'guild-cell' });
        cell.style.setProperty('--i', String(index));
        if (index < litCount) {
          cell.classList.add('is-lit');
          if (data.state === 'ready') cell.dataset.tier = String(tiers[index]);
          if (index === lit.full && lit.partial) cell.classList.add('is-partial');
        }
        cells.push(cell);
      }
      wall.append(...cells);
      wall.style.setProperty('--pop-step', `${((INTRO_MS - POP_MS) / Math.max(1, litCount - 1)).toFixed(1)}ms`);
      wall.style.setProperty('--pop-ms', `${POP_MS}ms`);
      return { cells, tiers, litCount };
    }

    function buildLadder(count, milestone) {
      const steps = MILESTONES.includes(milestone) ? MILESTONES : [...MILESTONES, milestone];
      el.ladder.replaceChildren(...steps.map((step) => {
        const item = make('li', {}, String(step));
        if (step <= count) item.className = 'is-done';
        if (step === milestone) item.className = 'is-next';
        return item;
      }));
    }

    function buildLegend(today) {
      const labels = monthLabels(today);
      el.legend.replaceChildren(...labels.map((label, tier) => {
        const item = make('li');
        item.append(make('span', { class: 'guild-swatch', 'data-tier': String(tier), 'aria-hidden': 'true' }), make('span', {}, label));
        return item;
      }));
    }

    // The same days and numbers as the chart, as a table.
    function buildTable(data) {
      let total = 0;
      el.tableBody.replaceChildren(...data.days.map((day) => {
        total += day.count;
        const row = make('tr');
        row.append(make('td', {}, day.date), make('td', {}, String(day.count)), make('td', {}, String(total)));
        return row;
      }));
    }

    // The chart is drawn at the width it has on screen, so its text stays readable on a phone.
    function drawChart() {
      const chart = state?.chart;
      if (!chart || !state.series) return;
      const width = Math.floor(el.chart.clientWidth || 0);
      if (width < 120) return;
      const height = width < 420 ? 190 : 230;
      const geometry = chartGeometry(state.series, width, height);
      const root = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true', focusable: 'false' });
      root.append(svg('line', {
        class: 'guild-axis', x1: geometry.plot.left, x2: width - geometry.plot.right, y1: geometry.baseline, y2: geometry.baseline,
      }));
      root.append(svg('path', { class: 'guild-area', d: geometry.area }));
      root.append(svg('path', { class: 'guild-line', d: geometry.line, fill: 'none' }));
      root.append(svg('text', { class: 'guild-axis-text', x: geometry.plot.left - 8, y: geometry.y(0) + 4, 'text-anchor': 'end' }, '0'));
      root.append(svg('text', { class: 'guild-axis-text', x: geometry.plot.left - 8, y: geometry.y(geometry.yMax) + 4, 'text-anchor': 'end' }, String(geometry.yMax)));
      for (const tick of geometry.ticks) {
        root.append(svg('text', {
          class: 'guild-axis-text', x: geometry.x(tick.index), y: height - 8, 'text-anchor': tick.anchor,
        }, tick.label));
      }
      // The last point of the line is the count the card shows.
      root.append(svg('circle', { class: 'guild-end', cx: geometry.x(geometry.last), cy: geometry.y(geometry.yMax), r: 4 }));
      const cursor = svg('line', { class: 'guild-cursor', y1: geometry.plot.top, y2: geometry.baseline });
      const dot = svg('circle', { class: 'guild-dot', r: 6 });
      root.append(cursor, dot);
      el.chart.replaceChildren(root);
      state.chart = { geometry, cursor, dot };
      placeCursor(state.index);
    }

    function placeCursor(index) {
      const chart = state?.chart;
      if (!chart?.geometry) return;
      const { geometry, cursor, dot } = chart;
      const x = geometry.x(index);
      cursor.setAttribute('x1', String(x));
      cursor.setAttribute('x2', String(x));
      dot.setAttribute('cx', String(x));
      dot.setAttribute('cy', String(geometry.y(state.series[index].total)));
    }

    function updateMonthNote() {
      if (!state || !el.monthNote) return;
      if (!el.monthBox.checked) {
        el.monthNote.textContent = '';
        return;
      }
      if (state.data.state !== 'ready') {
        el.monthNote.textContent = '加入日期暫時無法確認，沒辦法標出本月的伺服器';
        return;
      }
      const thisMonth = state.tiers.filter((tier) => tier === 0).length;
      if (thisMonth === 0) {
        el.monthNote.textContent = '本月還沒有新加入的伺服器';
        return;
      }
      const seen = state.tiers.filter((tier, index) => tier === 0 && index < state.lit.full + (state.lit.partial ? 1 : 0)).length;
      el.monthNote.textContent = seen === 0 ? '回放到的這一天，還看不到本月加入的伺服器' : '本月新加入的伺服器已經標出來了';
    }

    // Shows the wall and the chart as of one day of the series.
    function setIndex(index) {
      if (!state?.series) return;
      const clamped = Math.max(0, Math.min(state.series.length - 1, index));
      state.index = clamped;
      const lit = litCells(state.series[clamped].total, state.layout.unit);
      state.lit = lit;
      state.cells.forEach((cell, position) => {
        const on = position < state.finalLit && (position < lit.full || (position === lit.full && lit.partial));
        cell.classList.toggle('is-lit', on);
        cell.classList.toggle('is-partial', on && position === lit.full && lit.partial);
      });
      el.slider.value = String(clamped);
      el.slider.setAttribute('aria-valuetext', valueText(state.series, clamped));
      el.replayText.textContent = replayText(state.series, clamped);
      placeCursor(clamped);
      updateMonthNote();
    }

    function setupReplay(data, series) {
      const playable = data.state === 'ready' && data.days.length > 1;
      el.replay.hidden = !playable;
      el.single.hidden = !(data.state === 'ready' && data.days.length === 1);
      if (!playable) return;
      const last = series.length - 1;
      el.slider.min = '0';
      el.slider.max = String(last);
      el.slider.step = '1';
      el.chart.setAttribute('aria-label', chartSummaryText(series));
      state.series = series;
      state.chart = {};
      state.index = last;
      state.player = createPlayer({
        lastIndex: last,
        getIndex: () => state.index,
        setIndex,
        isReduced: policy.reduced,
        timers,
        onChange(playing) {
          el.play.textContent = playing ? '暫停' : '播放';
        },
      });
      el.play.textContent = '播放';
      el.play.hidden = policy.reduced();
      drawChart();
      setIndex(last);
    }

    function render(payload) {
      stopEverything();
      const data = readGuildData(payload);
      if (data.state === 'absent') {
        showOnly('hidden');
        return;
      }
      if (data.state === 'unknown') {
        renderUnknown(data);
        return;
      }
      showOnly('body');
      const layout = wallLayout(data.count);
      const wall = buildWall(data, layout);
      state = { data, layout, cells: wall.cells, tiers: wall.tiers, finalLit: wall.litCount, series: null, chart: null, index: 0, player: null, lit: litCells(data.count, layout.unit) };
      el.milestone.textContent = String(layout.milestone);
      el.remaining.textContent = `還差 ${layout.milestone - data.count} 個`;
      el.figure.setAttribute('aria-label', summaryText(data));
      buildLadder(data.count, layout.milestone);
      el.unit.hidden = layout.unit === 1;
      el.unit.textContent = `1 格 = ${layout.unit} 個`;
      el.legend.hidden = data.state !== 'ready';
      el.plain.hidden = data.state === 'ready' || data.count === 0;
      el.table.hidden = data.state !== 'ready';
      el.limits.hidden = data.state !== 'ready';
      el.monthBox.checked = false;
      el.monthNote.textContent = '';
      if (data.state === 'ready') {
        const series = buildSeries(data.days, data.today);
        buildLegend(data.today);
        buildTable(data);
        setupReplay(data, series);
      } else {
        el.replay.hidden = true;
        el.single.hidden = true;
        el.legend.replaceChildren();
        el.tableBody.replaceChildren();
      }
      setupIntro();
    }

    el.monthBox?.addEventListener('change', () => {
      if (!state) return;
      el.wall.dataset.month = el.monthBox.checked ? 'on' : 'off';
      updateMonthNote();
    });
    el.slider?.addEventListener('input', () => {
      if (!state?.series) return;
      state.player?.stop();
      setIndex(Number(el.slider.value));
    });
    el.play?.addEventListener('click', () => state?.player?.toggle());
    policy.onChange(() => {
      if (policy.reduced()) {
        // From now on the page is its final picture, and nothing is moving.
        state?.player?.stop();
        if (observer) observer.disconnect();
        observer = null;
        setIntro('done');
      }
      if (el.play) el.play.hidden = policy.reduced();
    });
    win.addEventListener?.('resize', () => {
      if (!state?.series) return;
      if (resizeTimer !== null) timers.clearTimeout(resizeTimer);
      resizeTimer = timers.setTimeout(() => { resizeTimer = null; drawChart(); }, 150);
    });

    return { render };
  }

  let page = null;
  function browserPage() {
    if (!page && typeof document === 'object' && root && typeof root.document === 'object') page = mountPage(root, root.document);
    return page || { render() {} };
  }

  return {
    MILESTONES,
    buildSeries,
    cellTiers,
    chartGeometry,
    chartSummaryText,
    createMotionPolicy,
    createPlayer,
    formatDate,
    isCalendarDate,
    lastUpdatedText,
    litCells,
    monthLabels,
    mountPage,
    nextMilestone,
    readGuildData,
    replayText,
    summaryText,
    taipeiDateOf,
    tierOf,
    validDays,
    valueText,
    wallLayout,
    render: (payload) => browserPage().render(payload),
  };
});

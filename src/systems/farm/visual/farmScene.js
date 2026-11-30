'use strict';

// The farm as a picture: a field of up to eight plots under a fence, a shelf with what is in the barn, and a bar with the
// day's sales and the buffs. renderFarmStill draws the farm as it is; the animation functions play one action (water,
// plant, harvest, sell, fertilize, expand, reclaim) and always end on the still of the farm after it, so the picture
// that stays on the message is exactly the last frame of the one that played.
//
// The picture is 144x96 pixels, enlarged by SCALE when it is encoded. It holds no words: names, prices and times are
// in the text under it. Numbers are drawn with the 3x5 font of pixelCanvas.js.

const { FARM_RULES } = require('../farmCatalog');
const { plotStatus } = require('../farmRules');
const {
  blit, createCanvas, drawText, ellipse, put, rect, textWidth,
} = require('./pixelCanvas');
const {
  TILE_SIZE, cropSprite, fertilizerBag, growthStage, pickaxe, rock, smallSprite, soilFor, sparkle, waterDrop, wateringCan,
  coinSprite,
} = require('./farmSprites');
const {
  DELAY, Film, HEIGHT, SCALE, SHELF_TOP, WIDTH, drawBar, drawFrame, drawShelf, shelfLayout,
} = require('./sceneParts');

const MAX_PLOTS = 8;
const COLUMNS = 4;
const GAP = 6;
const LEFT = 15;
const TOP = 22;

let backgroundCache = null;

function background() {
  if (backgroundCache) return backgroundCache;
  const canvas = createCanvas(WIDTH, HEIGHT, 'm');
  for (let y = 0; y < HEIGHT; y += 1) for (let x = 0; x < WIDTH; x += 1) if ((x * 7 + y * 13) % 11 === 0) put(canvas, x, y, 'M');
  for (let x = 3; x < WIDTH - 2; x += 8) {
    rect(canvas, x, 13, 3, 9, 'f');
    rect(canvas, x, 13, 3, 1, 'F');
    rect(canvas, x + 2, 14, 1, 8, 'F');
  }
  rect(canvas, 2, 15, WIDTH - 4, 2, 'f');
  rect(canvas, 2, 18, WIDTH - 4, 1, 'F');
  drawFrame(canvas);
  backgroundCache = canvas;
  return canvas;
}

function slotPosition(index) {
  return [LEFT + (index % COLUMNS) * (TILE_SIZE + GAP), TOP + Math.floor(index / COLUMNS) * (TILE_SIZE + GAP)];
}

// A plot nobody owns yet: a staked-out patch of grass.
let lockedCache = null;
function lockedTile() {
  if (lockedCache) return lockedCache;
  const tile = createCanvas(TILE_SIZE, TILE_SIZE);
  for (let x = 1; x < TILE_SIZE - 1; x += 2) {
    put(tile, x, 1, 'F');
    put(tile, x, TILE_SIZE - 2, 'F');
    put(tile, 1, x, 'F');
    put(tile, TILE_SIZE - 2, x, 'F');
  }
  rect(tile, 11, 8, 2, 9, 'B');
  rect(tile, 7, 6, 10, 5, 'f');
  rect(tile, 7, 10, 10, 1, 'F');
  put(tile, 9, 8, 'k');
  put(tile, 12, 8, 'k');
  put(tile, 14, 8, 'k');
  lockedCache = tile;
  return tile;
}

// ---- what the farm looks like ----

function plotView(plot, now) {
  const status = plotStatus(plot, now);
  const fertilizer = plot.fertilizer || 0;
  if (status === 'wasted') return { tile: 'wasted', fertilizer };
  if (status === 'fallow') return { tile: 'fallow', fertilizer };
  if (status === 'empty') return { tile: 'empty', fertilizer };
  return { tile: plot.boosted ? 'wet' : 'empty', crop: plot.crop, stage: growthStage(plot.plantedAt, plot.readyAt, now), fertilizer };
}

function buildFarmView(state, now) {
  const plots = Array.from({ length: MAX_PLOTS }, (_, index) => (index < state.plots.length ? plotView(state.plots[index], now) : { locked: true }));
  const speed = state.buffs.speed && state.buffs.speed.until > now ? state.buffs.speed.percent : 0;
  return {
    plots,
    barn: { ...state.crops },
    sold: state.daily.sold,
    speed,
    bounty: state.buffs.bounty,
  };
}

function cloneView(view) {
  return { ...view, plots: view.plots.map((plot) => ({ ...plot })), barn: { ...view.barn } };
}

// ---- drawing ----

function drawPlot(canvas, view, index, plot) {
  const [x, y] = slotPosition(index);
  if (plot.locked) {
    blit(canvas, lockedTile(), x, y);
    return;
  }
  if (!plot.hidden) blit(canvas, soilFor(plot.tile), x, y);
  if (plot.crop && !plot.hidden) blit(canvas, cropSprite(plot.crop, plot.stage), x + 4, y + 3 + (plot.dy || 0));
  const bags = plot.fertilizer || 0;
  for (let bag = 0; bag < bags; bag += 1) rect(canvas, x + 3 + bag * 4, y + TILE_SIZE - 5, 3, 2, bags >= FARM_RULES.maxFertilizerPerPlot ? 'r' : 'g');
  if (!plot.noLabel) drawText(canvas, index + 1, x + 2, y + 2, 'w', 'n');
}

// `view` as it should be drawn, plus sprites ({ sprite, x, y }) on top. A plot may carry dy (a hop), hidden, or a crop and stage.
function drawFarm(view, sprites = [], overrides = {}) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  canvas.pixels.set(background().pixels);
  drawBar(canvas, view);
  view.plots.forEach((plot, index) => drawPlot(canvas, view, index, plot));
  drawShelf(canvas, overrides.barn ?? view.barn);
  for (const item of sprites) {
    if (item.text !== undefined) drawText(canvas, item.text, Math.round(item.x), Math.round(item.y), item.key ?? 'w', 'k');
    else blit(canvas, item.sprite, item.x, item.y, { flip: item.flip });
  }
  return canvas;
}

function renderFarmStill(state, now) {
  return drawFarm(buildFarmView(state, now));
}

// ---- animations ----

function plotCentre(index) {
  const [x, y] = slotPosition(index);
  return [x + TILE_SIZE / 2, y + TILE_SIZE / 2];
}

// The can goes over each row that has a crop, one after the other, wetting the soil as it passes.
function waterAnimation({ before, after }) {
  const film = new Film(() => drawFarm(after));
  const view = cloneView(before);
  const can = wateringCan();
  const drop = waterDrop();
  const rows = [0, 1].filter((row) => view.plots.slice(row * COLUMNS, row * COLUMNS + COLUMNS).some((plot) => plot.crop));
  const steps = 12;
  for (const row of rows) {
    for (let step = 0; step <= steps; step += 1) {
      const cx = LEFT - 8 + ((COLUMNS * (TILE_SIZE + GAP)) * step) / steps;
      const cy = TOP + row * (TILE_SIZE + GAP) - 13;
      view.plots.forEach((plot, index) => {
        if (Math.floor(index / COLUMNS) !== row || !plot.crop) return;
        const [px] = slotPosition(index);
        plot.dy = Math.abs(cx + 8 - (px + 12)) < 9 ? -1 : 0;
        if (cx + 8 > px + 8 && after.plots[index].tile === 'wet') plot.tile = 'wet';
      });
      const sprites = [{ sprite: can, x: cx, y: cy }];
      for (let d = 0; d < 3; d += 1) sprites.push({ sprite: drop, x: cx - 1 + d * 2, y: cy + 9 + ((step * 2 + d * 4) % 12) });
      film.add(drawFarm(view, sprites));
    }
    view.plots.forEach((plot) => { plot.dy = 0; });
  }
  return film.finish();
}

const DUST = (() => {
  const sprite = createCanvas(2, 2);
  rect(sprite, 0, 0, 2, 2, 'B');
  return sprite;
})();

// Seeds fall one after the other into the plots that were sown and a puff of dust marks each landing.
function plantAnimation({ before, after, plots }) {
  const film = new Film(() => drawFarm(after));
  const view = cloneView(before);
  const seed = smallSprite(cropSprite('cabbage', 'seed'));
  const fall = 7;
  const total = (plots.length - 1) * 2 + fall + 4;
  for (let frame = 0; frame < total; frame += 1) {
    const sprites = [];
    plots.forEach((index, order) => {
      const local = frame - order * 2;
      const [px, py] = slotPosition(index);
      if (local < 0) return;
      if (local < fall) {
        const t = local / fall;
        sprites.push({ sprite: seed, x: px + 8, y: 18 + (py + 8 - 18) * t * t });
        return;
      }
      view.plots[index] = { ...after.plots[index] };
      const age = local - fall;
      if (age < 3) {
        for (const [dx, dy] of [[-4, -1], [4, -1], [-2, -3], [2, -3]]) sprites.push({ sprite: DUST, x: px + 12 + dx * (age + 1) * 0.6, y: py + 16 + dy * (age + 1) * 0.6 });
      }
    });
    film.add(drawFarm(view, sprites));
  }
  return film.finish();
}

// Ripe plots hop, each crop flies to its place on the shelf, and the shelf counts up as they land.
function harvestAnimation({ before, after, harvested }) {
  const film = new Film(() => drawFarm(after));
  const view = cloneView(before);
  const shown = { ...before.barn };
  const targets = new Map(shelfLayout(after.barn).map((item) => [item.key, item]));
  const flight = 11;
  const lift = 4;
  const total = (harvested.length - 1) * 2 + lift + flight + 2;
  const landed = new Set();
  for (let frame = 0; frame < total; frame += 1) {
    const sprites = [];
    harvested.forEach((entry, order) => {
      const local = frame - order * 2;
      const [px, py] = slotPosition(entry.plot);
      if (local < 0) return;
      const small = smallSprite(cropSprite(entry.crop, 'ready'));
      if (local < lift) {
        view.plots[entry.plot].dy = -local * 2;
        if (local >= 1) sprites.push({ text: `+${entry.count}`, x: px + 12 - textWidth(`+${entry.count}`) / 2, y: py - 2 - local * 2 });
      } else if (local < lift + flight) {
        view.plots[entry.plot] = { ...after.plots[entry.plot] };
        const target = targets.get(entry.crop) ?? { x: 4, y: SHELF_TOP + 5 };
        const t = (local - lift) / flight;
        sprites.push({
          sprite: small,
          x: px + 8 + (target.x - px - 8) * t,
          y: py + 4 + (target.y - py - 4) * t - Math.sin(t * Math.PI) * 14,
        });
      } else {
        view.plots[entry.plot] = { ...after.plots[entry.plot] };
        if (!landed.has(order)) {
          landed.add(order);
          shown[entry.crop] = (shown[entry.crop] || 0) + entry.count;
        }
      }
    });
    film.add(drawFarm(view, sprites, { barn: { ...shown } }));
  }
  return film.finish();
}

// Coins rise from the shelf to the purse while the shelf counts down, and the total shows in the middle.
function sellAnimation({ before, after, sold, total }) {
  const film = new Film(() => drawFarm(after));
  const shown = { ...before.barn };
  const coin = coinSprite();
  const items = shelfLayout(before.barn);
  const steps = 14;
  const view = cloneView(before);
  for (let frame = 0; frame <= steps; frame += 1) {
    const t = frame / steps;
    const sprites = [];
    view.sold = Math.round(before.sold + (after.sold - before.sold) * Math.min(1, t * 1.3));
    for (const entry of sold) {
      const item = items.find((candidate) => candidate.key === entry.key);
      if (!item) continue;
      const start = before.barn[entry.key] || 0;
      const end = after.barn[entry.key] || 0;
      shown[entry.key] = Math.round(start + (end - start) * Math.min(1, t * 1.4));
      for (let piece = 0; piece < 3; piece += 1) {
        const u = Math.min(1, Math.max(0, t * 1.2 - piece * 0.12));
        if (u <= 0 || u >= 1) continue;
        sprites.push({ sprite: coin, x: item.x + (3 - item.x) * u + piece * 2, y: item.y - (item.y - 2) * u - Math.sin(u * Math.PI) * 8 });
      }
    }
    if (t > 0.3) sprites.push({ text: `+${total}`, x: WIDTH / 2 - textWidth(`+${total}`) / 2, y: 40 - Math.round((t - 0.3) * 12), key: 'y' });
    film.add(drawFarm(view, sprites, { barn: { ...shown } }));
  }
  return film.finish();
}

// A sack of fertilizer bobs over the plot and sparkles burst around it; the crop is ripe, or the soil is clear, by the end.
function fertilizeAnimation({ before, after, plot }) {
  const film = new Film(() => drawFarm(after));
  const view = cloneView(before);
  const bag = fertilizerBag();
  const [cx, cy] = plotCentre(plot);
  const total = 18;
  for (let frame = 0; frame < total; frame += 1) {
    const sprites = [{ sprite: bag, x: cx - 5, y: cy - 22 + Math.round(Math.sin(frame * 0.9) * 2) }];
    if (frame > 4) {
      const radius = 2 + (frame - 4) * 0.8;
      for (let spark = 0; spark < 5; spark += 1) {
        const angle = (spark / 5) * Math.PI * 2 + frame * 0.2;
        sprites.push({ sprite: sparkle(1 + ((frame + spark) % 2)), x: cx - 3 + Math.cos(angle) * radius, y: cy - 3 + Math.sin(angle) * radius * 0.7 });
      }
    }
    if (frame >= 9) view.plots[plot] = { ...after.plots[plot] };
    film.add(drawFarm(view, sprites));
  }
  return film.finish();
}

// The new plot drops in from above, bounces, and dust and sparkles settle around it.
function expandAnimation({ before, after, plot }) {
  const film = new Film(() => drawFarm(after));
  const view = cloneView(before);
  const [x, y] = slotPosition(plot);
  const drops = [-30, -22, -12, -4, 0, -3, 0, -1, 0];
  drops.forEach((offset, frame) => {
    const sprites = [];
    sprites.push({ sprite: soilFor('empty'), x, y: y + offset });
    if (frame >= 4) for (const [dx, dy] of [[-1, 0], [1, 0]]) sprites.push({ sprite: sparkle(1 + (frame % 2)), x: x + 11 + dx * (frame - 3) * 4, y: y + 20 + dy });
    film.add(drawFarm(view, sprites), frame === 4 ? 10 : DELAY);
  });
  return film.finish();
}

// The pick swings three times at the wasteland, stones fly, and the plot is clear land again.
function reclaimAnimation({ before, after, plot }) {
  const film = new Film(() => drawFarm(after));
  const view = cloneView(before);
  const tool = pickaxe();
  const stone = rock();
  const [cx, cy] = plotCentre(plot);
  const total = 15;
  for (let frame = 0; frame < total; frame += 1) {
    const swing = frame % 5;
    const sprites = [{ sprite: tool, x: cx - 2 + (swing === 3 ? 0 : -3), y: cy - 14 + (swing === 3 ? 7 : swing === 4 ? 6 : 0), flip: swing > 2 }];
    if (swing >= 3) {
      for (const dir of [-1, 1]) sprites.push({ sprite: stone, x: cx + dir * (3 + (swing - 3) * 4), y: cy + 2 - (swing - 3) * 3 + (swing - 3) * (swing - 3) });
    }
    if (frame >= 10) view.plots[plot] = { ...after.plots[plot] };
    film.add(drawFarm(view, sprites));
  }
  return film.finish();
}

const ANIMATIONS = Object.freeze({
  water: waterAnimation,
  plant: plantAnimation,
  harvest: harvestAnimation,
  sell: sellAnimation,
  fertilize: fertilizeAnimation,
  expand: expandAnimation,
  reclaim: reclaimAnimation,
});

// kind: one of ANIMATIONS. `before` and `after` are the states of the farm on either side of the action, now the moment
// they are drawn at, and the rest what the action did: plots and crop (plant), harvested (harvest), sold and total (sell),
// plot (fertilize, expand, reclaim).
function renderFarmAnimation(kind, { before, after, now, ...details }) {
  const make = ANIMATIONS[kind];
  if (!make) throw new RangeError(`Unknown farm animation "${kind}".`);
  return make({ before: buildFarmView(before, now), after: buildFarmView(after, now), ...details });
}

module.exports = {
  HEIGHT,
  SCALE,
  WIDTH,
  buildFarmView,
  drawFarm,
  renderFarmAnimation,
  renderFarmStill,
  shelfLayout,
};

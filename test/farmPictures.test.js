'use strict';

// The pictures of the farm and the kitchen: the sprites, the scenes drawn from the real farm state, and the animations,
// which must always end on the still of the farm (or kitchen) after the action, so that the picture which replaces the
// GIF on the message is the GIF's own last frame.

const assert = require('node:assert/strict');
const test = require('node:test');

const rules = require('../src/systems/farm/farmRules');
const { FARM_RULES, RECIPES } = require('../src/systems/farm/farmCatalog');
const { KEYS, textWidth } = require('../src/systems/farm/visual/pixelCanvas');
const { CROP_KEYS, STAGES, cropSprite, growthStage, soilFor } = require('../src/systems/farm/visual/farmSprites');
const { DISH_KEYS, dishSprite } = require('../src/systems/farm/visual/kitchenSprites');
const farmScene = require('../src/systems/farm/visual/farmScene');
const kitchenScene = require('../src/systems/farm/visual/kitchenScene');
const { MAX_GIF_FRAMES, encodeGif, encodePng } = require('../src/systems/farm/visual/pixelEncode');
const { SCALE, WIDTH, HEIGHT, shelfLayout } = require('../src/systems/farm/visual/sceneParts');
const { actionPicture, stillPicture } = require('../src/systems/farm/visual/farmPicture');
const { decodeGif, decodePng } = require('./fixtures/pixelDecode');

const T0 = Date.UTC(2026, 10, 30, 2, 0, 0);
const HOUR = 3600 * 1000;

function farmWith(plots = 8) {
  let state = rules.createFarmState();
  while (state.plots.length < plots) state = rules.expandFarm(state).state;
  return state;
}

// A farm with something on every kind of plot: ripe, growing, just sown, empty, fallow and wasted.
function busyFarm() {
  let state = farmWith(8);
  state = rules.plantCrop(state, 'cabbage', 1, T0).state;
  state = rules.plantCrop(state, 'tomato', 2, T0).state;
  state = rules.plantCrop(state, 'pumpkin', 3, T0).state;
  state = rules.plantCrop(state, 'corn', 4, T0).state;
  state.plots[4] = { ...state.plots[4], fallowUntil: T0 + 99 * HOUR };
  state.plots[5] = { ...state.plots[5], wasted: true, fertilizer: 5 };
  state.plots[2] = { ...state.plots[2], fertilizer: 2 };
  state.crops = { cabbage: 7, tomato: 3, corn: 12, pumpkin: 2, rice: 5 };
  state.dishes = { 'cabbage-salad': 2, 'radish-soup': 1, 'tomato-fried-rice': 3 };
  state.gifts = { 'corn-chowder': 1, 'cabbage-salad': 2 };
  state.daily.sold = 240;
  state.buffs = { speed: { percent: 10, until: T0 + 99 * HOUR }, bounty: 2 };
  return state;
}

const RIPE = T0 + 9 * HOUR;
const same = (left, right) => left.width === right.width && left.height === right.height && Buffer.compare(Buffer.from(left.pixels), Buffer.from(right.pixels)) === 0;

test('every crop has a sprite in every stage, and every dish has one: 16x16, drawn with the palette only, outlined', () => {
  for (const crop of CROP_KEYS) {
    for (const stage of STAGES) {
      const sprite = cropSprite(crop, stage);
      assert.equal(sprite.width, 16);
      assert.equal(sprite.height, 16);
      assert.ok(sprite.pixels.some((value) => value !== 0), `${crop} ${stage} is not empty`);
      assert.ok(sprite.pixels.every((value) => value < KEYS.length));
    }
  }
  for (const dish of DISH_KEYS) {
    const sprite = dishSprite(dish);
    assert.deepEqual([sprite.width, sprite.height], [16, 16]);
    assert.ok(sprite.pixels.filter((value) => value !== 0).length > 40, dish);
  }
  assert.deepEqual([...DISH_KEYS].sort(), RECIPES.map((recipe) => recipe.key).sort(), 'a sprite for each recipe of the kitchen');
  assert.throws(() => cropSprite('mango', 'ready'), RangeError);
  assert.throws(() => cropSprite('cabbage', 'wilted'), RangeError);
  assert.throws(() => dishSprite('mud-pie'), RangeError);
  for (const kind of ['empty', 'wet', 'fallow', 'wasted']) assert.equal(soilFor(kind).width, 24);
});

test('a crop is a seed, then a sprout, then growing, and ready from the moment it ripens', () => {
  const planted = 1000;
  const ready = planted + 1000;
  assert.equal(growthStage(planted, ready, planted), 'seed');
  assert.equal(growthStage(planted, ready, planted + 199), 'seed');
  assert.equal(growthStage(planted, ready, planted + 200), 'sprout');
  assert.equal(growthStage(planted, ready, planted + 499), 'sprout');
  assert.equal(growthStage(planted, ready, planted + 500), 'growing');
  assert.equal(growthStage(planted, ready, ready - 1), 'growing');
  assert.equal(growthStage(planted, ready, ready), 'ready');
  assert.equal(growthStage(planted, ready, ready + 5000), 'ready');
});

test('the farm picture shows the farm as it is: the same farm twice is the same picture, a change shows', () => {
  const state = busyFarm();
  const one = farmScene.renderFarmStill(state, RIPE);
  assert.deepEqual([one.width, one.height], [WIDTH, HEIGHT]);
  assert.ok(same(one, farmScene.renderFarmStill(state, RIPE)));
  assert.ok(!same(one, farmScene.renderFarmStill(state, T0 + 10 * 60 * 1000)), 'the crops grow with time');
  const harvested = rules.harvestFarm(state, RIPE).state;
  assert.ok(!same(one, farmScene.renderFarmStill(harvested, RIPE)));
  const fewer = farmScene.renderFarmStill(farmWith(4), RIPE);
  assert.ok(!same(fewer, farmScene.renderFarmStill(farmWith(8), RIPE)), 'a plot not yet bought is drawn as a staked patch');
  const view = farmScene.buildFarmView(state, T0 + 10 * 60 * 1000);
  assert.deepEqual(view.plots.slice(0, 4).map((plot) => plot.crop), ['cabbage', 'tomato', 'pumpkin', 'corn']);
  assert.deepEqual(view.plots.slice(4).map((plot) => plot.tile ?? 'locked'), ['fallow', 'wasted', 'empty', 'empty']);
  assert.equal(view.plots[2].fertilizer, 2);
});

test('the shelf fits in the picture however many crops there are and however large the counts', () => {
  for (const counts of [{}, { cabbage: 1 }, Object.fromEntries(CROP_KEYS.map((key) => [key, 9999])), Object.fromEntries(CROP_KEYS.map((key) => [key, 1]))]) {
    const items = shelfLayout(counts);
    assert.equal(items.length, Object.keys(counts).length);
    for (const item of items) assert.ok(item.x + 9 + textWidth(item.text) <= WIDTH - 1, `${item.key} ends inside the picture`);
  }
});

// What each animation does, with the farm it starts from, the action on it and what the action returns.
function farmActions() {
  const state = busyFarm();
  const cases = [];
  let result = rules.waterFarm(state, T0 + 10 * 60 * 1000);
  cases.push(['water', state, result.state, T0 + 10 * 60 * 1000, {}]);
  result = rules.harvestFarm(state, RIPE);
  cases.push(['harvest', state, result.state, RIPE, { harvested: result.harvested }]);
  const empty = rules.harvestFarm(state, RIPE).state;
  const planted = rules.plantCrop(empty, 'radish', null, RIPE);
  cases.push(['plant', empty, planted.state, RIPE, { plots: planted.plots }]);
  const sold = rules.sellGoods(state, { kind: 'crop' }, RIPE);
  cases.push(['sell', state, sold.state, RIPE, { sold: sold.sold, total: sold.total }]);
  const fertilized = rules.fertilizePlot(state, 2, T0 + 10 * 60 * 1000);
  cases.push(['fertilize', state, fertilized.state, T0 + 10 * 60 * 1000, { plot: 1 }]);
  const small = farmWith(4);
  const expanded = rules.expandFarm(small);
  cases.push(['expand', small, expanded.state, T0, { plot: expanded.plot }]);
  const reclaimed = rules.reclaimPlot(state, 6);
  cases.push(['reclaim', state, reclaimed.state, T0, { plot: 5 }]);
  return cases;
}

test('every farm animation ends on the still of the farm after the action, and stays within what a GIF can hold', () => {
  for (const [kind, before, after, now, details] of farmActions()) {
    const film = farmScene.renderFarmAnimation(kind, { before, after, now, ...details });
    assert.ok(film.frames.length >= 6 && film.frames.length <= MAX_GIF_FRAMES, `${kind}: ${film.frames.length} frames`);
    assert.equal(film.delays.length, film.frames.length);
    assert.ok(film.frames.every((frame) => frame.width === WIDTH && frame.height === HEIGHT));
    assert.ok(same(film.frames.at(-1), farmScene.renderFarmStill(after, now)), `${kind} ends on the farm after it`);
    assert.ok(film.frames.slice(0, -1).some((frame) => !same(frame, film.frames.at(-1))), `${kind} moves`);
    const gif = encodeGif(film.frames, { scale: SCALE, delays: film.delays });
    assert.ok(gif.length < 400 * 1024, `${kind} is ${gif.length} bytes`);
    const decoded = decodeGif(gif);
    assert.equal(decoded.frames.length, film.frames.length);
    assert.deepEqual(decoded.frames.at(-1).pixels, decodePng(encodePng(film.frames.at(-1), { scale: SCALE })).pixels);
  }
});

function kitchenActions() {
  let state = rules.createFarmState();
  state.crops = { cabbage: 9, radish: 4, tomato: 6, corn: 5, rice: 6, strawberry: 4, pumpkin: 2 };
  state.dishes = { 'cabbage-salad': 2, 'radish-soup': 1, 'tomato-fried-rice': 3 };
  state.gifts = { 'corn-chowder': 1, 'cabbage-salad': 2 };
  state.daily.sold = 120;
  state.buffs = { speed: { percent: 10, until: T0 + 99 * HOUR }, bounty: 0 };
  const cases = [];
  const cooked = rules.cookDish(state, 'tomato-veggie-soup', 2, T0);
  cases.push(['cook', state, cooked.state, { recipe: 'tomato-veggie-soup', quantity: 2, ingredients: [{ crop: 'tomato', count: 4 }, { crop: 'radish', count: 2 }, { crop: 'cabbage', count: 2 }] }]);
  const ate = rules.eatDish(state, 'cabbage-salad', T0);
  cases.push(['eat', state, ate.state, { recipe: 'cabbage-salad' }]);
  const bounty = rules.eatDish(state, 'tomato-fried-rice', T0);
  cases.push(['eat', state, bounty.state, { recipe: 'tomato-fried-rice' }]);
  const sold = rules.sellGoods(state, { kind: 'dish' }, T0);
  cases.push(['sell', state, sold.state, { sold: sold.sold, total: sold.total }]);
  const gifted = rules.giftDish(state, rules.createFarmState(), 'tomato-fried-rice', 1, T0);
  cases.push(['gift', state, gifted.giver, { recipe: 'tomato-fried-rice' }]);
  return cases;
}

test('every kitchen animation ends on the still of the kitchen after the action', () => {
  for (const [kind, before, after, details] of kitchenActions()) {
    const film = kitchenScene.renderKitchenAnimation(kind, { before, after, now: T0, ...details });
    assert.ok(film.frames.length >= 6 && film.frames.length <= MAX_GIF_FRAMES, `${kind}: ${film.frames.length} frames`);
    assert.ok(film.frames.every((frame) => frame.width === WIDTH && frame.height === HEIGHT));
    assert.ok(same(film.frames.at(-1), kitchenScene.renderKitchenStill(after, T0)), `${kind} ends on the kitchen after it`);
    assert.ok(film.frames.slice(0, -1).some((frame) => !same(frame, film.frames.at(-1))), `${kind} moves`);
    const gif = encodeGif(film.frames, { scale: SCALE, delays: film.delays });
    assert.ok(gif.length < 400 * 1024, `${kind} is ${gif.length} bytes`);
    assert.equal(decodeGif(gif).frames.length, film.frames.length);
  }
});

test('the kitchen picture shows the dishes made, the gifts received and the buffs that are on', () => {
  const [, before, after] = kitchenActions()[0];
  const still = kitchenScene.renderKitchenStill(before, T0);
  assert.ok(!same(still, kitchenScene.renderKitchenStill(after, T0)));
  const none = rules.createFarmState();
  assert.ok(!same(still, kitchenScene.renderKitchenStill(none, T0)));
  assert.deepEqual(kitchenScene.buildKitchenView(before, T0).dishes, before.dishes);
  assert.equal(kitchenScene.buildKitchenView(before, T0).speed, 10);
  assert.equal(kitchenScene.buildKitchenView(before, T0 + 100 * HOUR).speed, 0, 'a buff that is over is not shown');
});

test('an animation of a kind nobody knows is refused, and so is a scene', () => {
  const state = rules.createFarmState();
  assert.throws(() => farmScene.renderFarmAnimation('dance', { before: state, after: state, now: T0 }), RangeError);
  assert.throws(() => kitchenScene.renderKitchenAnimation('dance', { before: state, after: state, now: T0 }), RangeError);
  assert.throws(() => stillPicture('garden', state, T0), RangeError);
});

test('a picture comes as a file with a name of its own: a PNG still, or a GIF with the PNG of its last frame', () => {
  const state = busyFarm();
  const first = stillPicture('farm', state, RIPE);
  const second = stillPicture('farm', state, RIPE);
  assert.match(first.name, /^farm-\d+\.png$/u);
  assert.notEqual(first.name, second.name);
  assert.equal(first.buffer.subarray(1, 4).toString('ascii'), 'PNG');
  assert.deepEqual([decodePng(first.buffer).width, decodePng(first.buffer).height], [WIDTH * SCALE, HEIGHT * SCALE]);

  const [kind, before, after, now, details] = farmActions()[1];
  const played = actionPicture('farm', kind, { before, after, now, ...details });
  assert.match(played.gif.name, /^farm-harvest-\d+\.gif$/u);
  assert.match(played.png.name, /^farm-\d+\.png$/u);
  assert.equal(played.gif.buffer.subarray(0, 6).toString('ascii'), 'GIF89a');
  assert.equal(played.gif.buffer.at(-1), 0x3b);
  assert.ok(played.playMs >= 1500 && played.playMs <= 6000, `${played.playMs} ms`);
  const lastOfGif = decodeGif(played.gif.buffer).frames.at(-1).pixels;
  assert.deepEqual(lastOfGif, decodePng(played.png.buffer).pixels, 'the PNG is the last frame of the GIF');
  assert.deepEqual(lastOfGif, decodePng(stillPicture('farm', after, now).buffer).pixels, 'and the farm after the action');
});

test('the daily sale cap fills the bar and a farm with every plot owned has no staked patch', () => {
  const state = farmWith(8);
  state.daily.sold = FARM_RULES.dailySaleCap;
  const view = farmScene.buildFarmView(state, T0);
  assert.ok(view.plots.every((plot) => !plot.locked));
  assert.equal(view.sold, FARM_RULES.dailySaleCap);
});

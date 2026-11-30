'use strict';

// Builds the two looping animations of the README (docs/images/readme/farm.gif and kitchen.gif) from the same scenes
// the bot draws: the farm is planted, watered, harvested and sold from, and the kitchen cooks, eats, gives a gift and
// sells. The pictures on a Discord card play once; these play over and over, because a README is scrolled past.
// The farm is a made-up one (no member, no server), so the pictures can be public.
//
//   node scripts/build-readme-animations.js

const fs = require('node:fs');
const path = require('node:path');

const rules = require('../src/systems/farm/farmRules');
const farmScene = require('../src/systems/farm/visual/farmScene');
const kitchenScene = require('../src/systems/farm/visual/kitchenScene');
const { MAX_GIF_FRAMES, encodeGif } = require('../src/systems/farm/visual/pixelEncode');

const OUT = path.join(__dirname, '..', 'docs', 'images', 'readme');
const SCALE = 3;
const HOUR = 3600 * 1000;
const T0 = Date.UTC(2026, 10, 30, 2, 0, 0);
const HOLD_START = 90; // hundredths of a second the first picture of a part stays
const HOLD_END = 260; // and the last picture of the whole animation, before it starts again

// Parts played one after another: each is a film { frames, delays }. The first frame of a part is held a moment, so the
// jump from one part to the next (time passes between watering and harvest) reads as a cut.
function join(films) {
  const frames = [];
  const delays = [];
  films.forEach((film, index) => {
    film.frames.forEach((frame, position) => {
      frames.push(frame);
      delays.push(position === 0 && index > 0 ? Math.max(film.delays[0], HOLD_START) : film.delays[position]);
    });
  });
  delays[0] = Math.max(delays[0], HOLD_START);
  delays[delays.length - 1] = Math.max(delays[delays.length - 1], HOLD_END);
  return { frames, delays };
}

function farmFilm() {
  let start = rules.createFarmState();
  while (start.plots.length < 6) start = rules.expandFarm(start).state;
  start.crops = { cabbage: 7, tomato: 3, corn: 12, pumpkin: 2, rice: 5 };
  start.daily.sold = 120;
  const planted = rules.plantCrop(start, 'tomato', null, T0);
  const sowing = farmScene.renderFarmAnimation('plant', { before: start, after: planted.state, now: T0, plots: planted.plots });
  const wateredAt = T0 + 40 * 60 * 1000;
  const watered = rules.waterFarm(planted.state, wateredAt);
  const watering = farmScene.renderFarmAnimation('water', { before: planted.state, after: watered.state, now: wateredAt });
  const ripeAt = T0 + 9 * HOUR;
  const harvested = rules.harvestFarm(watered.state, ripeAt);
  const harvesting = farmScene.renderFarmAnimation('harvest', { before: watered.state, after: harvested.state, now: ripeAt, harvested: harvested.harvested });
  const sold = rules.sellGoods(harvested.state, { kind: 'crop' }, ripeAt);
  const selling = farmScene.renderFarmAnimation('sell', { before: harvested.state, after: sold.state, now: ripeAt, sold: sold.sold, total: sold.total });
  return join([sowing, watering, harvesting, selling]);
}

function kitchenFilm() {
  const start = rules.createFarmState();
  start.crops = { cabbage: 9, radish: 4, tomato: 6, corn: 5, rice: 6, strawberry: 4, pumpkin: 2 };
  start.dishes = { 'cabbage-salad': 2, 'tomato-fried-rice': 3 };
  start.daily.sold = 120;
  const cooked = rules.cookDish(start, 'tomato-veggie-soup', 2, T0);
  const cooking = kitchenScene.renderKitchenAnimation('cook', {
    before: start, after: cooked.state, now: T0, recipe: 'tomato-veggie-soup', quantity: 2,
    ingredients: [{ crop: 'tomato', count: 4 }, { crop: 'radish', count: 2 }, { crop: 'cabbage', count: 2 }],
  });
  const ate = rules.eatDish(cooked.state, 'cabbage-salad', T0);
  const eating = kitchenScene.renderKitchenAnimation('eat', { before: cooked.state, after: ate.state, now: T0, recipe: 'cabbage-salad' });
  const gifted = rules.giftDish(ate.state, rules.createFarmState(), 'tomato-fried-rice', 1, T0);
  const gifting = kitchenScene.renderKitchenAnimation('gift', { before: ate.state, after: gifted.giver, now: T0, recipe: 'tomato-fried-rice' });
  const sold = rules.sellGoods(gifted.giver, { kind: 'dish' }, T0);
  const selling = kitchenScene.renderKitchenAnimation('sell', { before: gifted.giver, after: sold.state, now: T0, sold: sold.sold, total: sold.total });
  return join([cooking, eating, gifting, selling]);
}

// The two files as bytes, by name: what main() writes and what test/readmeAnimations.test.js compares with the README's.
function renderAll() {
  const result = {};
  for (const [name, film] of [['farm', farmFilm()], ['kitchen', kitchenFilm()]]) {
    if (film.frames.length > MAX_GIF_FRAMES) throw new Error(`${name}: ${film.frames.length} frames, more than a GIF may hold (${MAX_GIF_FRAMES}).`);
    result[`${name}.gif`] = { frames: film.frames.length, buffer: encodeGif(film.frames, { scale: SCALE, delays: film.delays, loop: true }) };
  }
  return result;
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  for (const [file, { frames, buffer }] of Object.entries(renderAll())) {
    fs.writeFileSync(path.join(OUT, file), buffer);
    console.log(`${file}: ${frames} frames, ${(buffer.length / 1024).toFixed(0)} KB`);
  }
}

if (require.main === module) main();

module.exports = { renderAll };

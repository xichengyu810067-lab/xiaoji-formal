'use strict';

// The kitchen as a picture: a stove with the pot on the left, a shelf of the eight dishes on the right (the ones you
// made with a count, the ones you were given marked with a heart), the crops of the barn on the shelf below, and the
// bar at the top with the day's sales and the buffs. The animations (cook, eat, sell, gift) end, like the farm's, on the
// still of the kitchen after the action.

const { FARM_RULES } = require('../farmCatalog');
const {
  blit, colorIndex, copyCanvas, createCanvas, drawText, put, rect, textWidth,
} = require('./pixelCanvas');
const { coinSprite, cropSprite, smallSprite, sparkle } = require('./farmSprites');
const {
  DISH_KEYS, dishSprite, flame, giftBox, heart, potSprite, steam,
} = require('./kitchenSprites');
const {
  DELAY, Film, HEIGHT, SHELF_TOP, WIDTH, bountyIcon, drawBar, drawFrame, drawShelf, shelfLayout, speedIcon,
} = require('./sceneParts');

const POT = { x: 18, y: 38 };
const SLOT_LEFT = 74;
const SLOT_PITCH = 17;
const ROW_TOP = [14, 38];

let backgroundCache = null;

function background() {
  if (backgroundCache) return backgroundCache;
  const canvas = createCanvas(WIDTH, HEIGHT, 'c');
  for (let y = 12; y < 62; y += 1) for (let x = 0; x < WIDTH; x += 1) if (x % 12 === 0 || y % 12 === 0) put(canvas, x, y, 'C');
  // counter and stove
  rect(canvas, 0, 62, WIDTH, SHELF_TOP - 62, 'F');
  rect(canvas, 0, 62, WIDTH, 2, 'f');
  rect(canvas, 0, 61, WIDTH, 1, 'k');
  rect(canvas, 6, 54, 62, SHELF_TOP - 54, 'I');
  rect(canvas, 6, 54, 62, 3, 'i');
  rect(canvas, 6, 54, 62, 1, 'k');
  for (const x of [16, 30, 44, 58]) {
    rect(canvas, x, 66, 5, 5, 'i');
    put(canvas, x + 2, 68, 'k');
  }
  rect(canvas, 12, 72, 50, 4, 'd');
  // the boards the dishes stand on
  for (const top of ROW_TOP) {
    rect(canvas, SLOT_LEFT - 3, top + 16, SLOT_PITCH * 4 + 3, 3, 'F');
    rect(canvas, SLOT_LEFT - 3, top + 16, SLOT_PITCH * 4 + 3, 1, 'f');
  }
  drawFrame(canvas);
  backgroundCache = canvas;
  return canvas;
}

function slotPosition(index) {
  return [SLOT_LEFT + (index % 4) * SLOT_PITCH, ROW_TOP[Math.floor(index / 4)]];
}

// A dish nobody has made yet, as a grey shape on its place.
const silhouetteCache = new Map();
function silhouette(key) {
  if (!silhouetteCache.has(key)) {
    const shape = copyCanvas(dishSprite(key));
    const grey = colorIndex('e');
    for (let index = 0; index < shape.pixels.length; index += 1) if (shape.pixels[index] !== 0) shape.pixels[index] = grey;
    silhouetteCache.set(key, shape);
  }
  return silhouetteCache.get(key);
}

function buildKitchenView(state, now) {
  const speed = state.buffs.speed && state.buffs.speed.until > now ? state.buffs.speed.percent : 0;
  return {
    dishes: { ...state.dishes },
    gifts: { ...state.gifts },
    barn: { ...state.crops },
    sold: state.daily.sold,
    speed,
    bounty: state.buffs.bounty,
  };
}

function cloneView(view) {
  return { ...view, dishes: { ...view.dishes }, gifts: { ...view.gifts }, barn: { ...view.barn } };
}

function drawDishes(canvas, dishes, gifts) {
  DISH_KEYS.forEach((key, index) => {
    const [x, y] = slotPosition(index);
    const own = dishes[key] || 0;
    const given = gifts[key] || 0;
    blit(canvas, own + given > 0 ? dishSprite(key) : silhouette(key), x, y);
    if (own > 0) {
      const text = String(Math.min(99, own));
      drawText(canvas, text, x + 16 - textWidth(text), y + 10, 'w', 'n');
    }
    if (given > 0) {
      const text = String(Math.min(99, given));
      blit(canvas, heart(), x + 15 - textWidth(text) - 5, y + 1);
      drawText(canvas, text, x + 16 - textWidth(text), y + 1, 'p', 'n');
    }
  });
}

// The kitchen as `view` says, then sprites ({ sprite, x, y } or { text, x, y }) on top. overrides can replace the barn
// and the dishes shown (an animation counts them up and down), and `cooking` makes the pot bubble.
function drawKitchen(view, sprites = [], overrides = {}) {
  const canvas = createCanvas(WIDTH, HEIGHT);
  canvas.pixels.set(background().pixels);
  drawBar(canvas, view);
  const flames = overrides.flames ?? 0;
  for (let burner = 0; burner < 4; burner += 1) blit(canvas, flame(flames + burner), POT.x + 2 + burner * 6, POT.y + 17);
  blit(canvas, potSprite(), POT.x, POT.y + (overrides.potDy || 0));
  drawDishes(canvas, overrides.dishes ?? view.dishes, overrides.gifts ?? view.gifts);
  drawShelf(canvas, overrides.barn ?? view.barn);
  for (const item of sprites) {
    if (item.text !== undefined) drawText(canvas, item.text, Math.round(item.x), Math.round(item.y), item.key ?? 'w', 'k');
    else blit(canvas, item.sprite, item.x, item.y);
  }
  return canvas;
}

function renderKitchenStill(state, now) {
  return drawKitchen(buildKitchenView(state, now));
}

// ---- animations ----

function arc(from, to, t, height) {
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t - Math.sin(t * Math.PI) * height];
}

function steamPuffs(frame, count = 3) {
  const puffs = [];
  for (let puff = 0; puff < count; puff += 1) {
    const age = (frame * 2 + puff * 5) % 14;
    puffs.push({ sprite: steam(1 + (age > 6 ? 2 : 1)), x: POT.x + 8 + puff * 7 + Math.round(Math.sin(age * 0.8 + puff) * 2), y: POT.y - 2 - age });
  }
  return puffs;
}

// What the recipe uses goes from the shelf into the pot; the pot bubbles; the dish rises from it and lands on its place.
function cookAnimation({ before, after, recipe, ingredients, quantity }) {
  const film = new Film(() => drawKitchen(after));
  const shown = { ...before.barn };
  const shownDishes = { ...before.dishes };
  const items = shelfLayout(before.barn);
  const pieces = [];
  for (const { crop, count } of ingredients) for (let piece = 0; piece < Math.min(3, count); piece += 1) pieces.push({ crop, count: count / Math.min(3, count) });
  const fly = 8;
  const loading = (pieces.length - 1) * 2 + fly;
  for (let frame = 0; frame < loading; frame += 1) {
    const sprites = [];
    pieces.forEach((piece, order) => {
      const local = frame - order * 2;
      if (local < 0 || local >= fly) return;
      const item = items.find((candidate) => candidate.key === piece.crop) ?? { x: 4, y: SHELF_TOP + 5 };
      const [x, y] = arc([item.x, item.y], [POT.x + 10, POT.y - 4], local / fly, 16);
      sprites.push({ sprite: smallSprite(cropSprite(piece.crop, 'ready')), x, y });
      if (local === 0) shown[piece.crop] = Math.max(after.barn[piece.crop] || 0, Math.round((shown[piece.crop] || 0) - piece.count));
    });
    film.add(drawKitchen(before, sprites, { barn: { ...shown }, flames: frame }));
  }
  for (let frame = 0; frame < 10; frame += 1) {
    film.add(drawKitchen(before, steamPuffs(frame, 3), { barn: { ...after.barn }, flames: frame, potDy: frame % 2 }));
  }
  const slot = DISH_KEYS.indexOf(recipe);
  const target = slotPosition(slot);
  const rise = 10;
  for (let frame = 0; frame <= rise; frame += 1) {
    const t = frame / rise;
    const [x, y] = arc([POT.x + 6, POT.y - 4], target, t, 20);
    const sprites = [{ sprite: dishSprite(recipe), x, y }];
    if (quantity > 1) sprites.push({ text: `x${quantity}`, x: x + 17, y: y + 4 });
    if (frame >= rise - 2) for (const [dx, dy] of [[-3, -2], [18, -1], [8, -4]]) sprites.push({ sprite: sparkle(1 + (frame % 2)), x: target[0] + dx - 2, y: target[1] + dy });
    if (frame < rise) shownDishes[recipe] = before.dishes[recipe] || 0;
    else shownDishes[recipe] = after.dishes[recipe] || 0;
    film.add(drawKitchen(before, sprites, { barn: { ...after.barn }, dishes: { ...shownDishes }, flames: frame }));
  }
  return film.finish();
}

// The dish lifts from its place, sparkles, and the buff it gives appears in the bar.
function eatAnimation({ before, after, recipe }) {
  const film = new Film(() => drawKitchen(after));
  const slot = slotPosition(DISH_KEYS.indexOf(recipe));
  const centre = [WIDTH / 2 - 8, 28];
  const buff = after.speed > before.speed ? speedIcon() : bountyIcon();
  const steps = 16;
  for (let frame = 0; frame <= steps; frame += 1) {
    const t = Math.min(1, frame / 10);
    const [x, y] = arc(slot, centre, t, 6);
    const sprites = [{ sprite: dishSprite(recipe), x, y: y - (frame > 10 ? Math.round(Math.abs(Math.sin(frame))) * 2 : 0) }];
    if (frame > 6) {
      const radius = 4 + (frame - 6) * 0.9;
      for (let spark = 0; spark < 6; spark += 1) {
        const angle = (spark / 6) * Math.PI * 2 + frame * 0.25;
        sprites.push({ sprite: sparkle(1 + ((frame + spark) % 2)), x: centre[0] + 5 + Math.cos(angle) * radius, y: centre[1] + 5 + Math.sin(angle) * radius * 0.7 });
      }
    }
    if (frame > 10) sprites.push({ sprite: buff, x: centre[0] + 3, y: centre[1] - 4 - Math.min(6, (frame - 10) * 2) });
    film.add(drawKitchen(before, sprites, { dishes: { ...after.dishes }, gifts: { ...after.gifts } }));
  }
  return film.finish();
}

// Coins rise from the dishes that are sold to the purse, the shelf counts down, and the total shows.
function sellAnimation({ before, after, sold, total }) {
  const film = new Film(() => drawKitchen(after));
  const coin = coinSprite();
  const shown = { ...before.dishes };
  const view = cloneView(before);
  const steps = 14;
  for (let frame = 0; frame <= steps; frame += 1) {
    const t = frame / steps;
    const sprites = [];
    view.sold = Math.round(before.sold + (after.sold - before.sold) * Math.min(1, t * 1.3));
    for (const entry of sold) {
      const slot = slotPosition(DISH_KEYS.indexOf(entry.key));
      const start = before.dishes[entry.key] || 0;
      const end = after.dishes[entry.key] || 0;
      shown[entry.key] = Math.round(start + (end - start) * Math.min(1, t * 1.4));
      for (let piece = 0; piece < 3; piece += 1) {
        const u = Math.min(1, Math.max(0, t * 1.2 - piece * 0.12));
        if (u <= 0 || u >= 1) continue;
        const [x, y] = arc([slot[0] + 4 + piece * 3, slot[1] + 4], [3, 2], u, 10);
        sprites.push({ sprite: coin, x, y });
      }
    }
    if (t > 0.3) sprites.push({ text: `+${total}`, x: WIDTH / 2 - textWidth(`+${total}`) / 2, y: 58 - Math.round((t - 0.3) * 12), key: 'y' });
    film.add(drawKitchen(view, sprites, { dishes: { ...shown } }));
  }
  return film.finish();
}

// The dish is wrapped, floats off to the right with hearts behind it, and the count goes down.
function giftAnimation({ before, after, recipe }) {
  const film = new Film(() => drawKitchen(after));
  const slot = slotPosition(DISH_KEYS.indexOf(recipe));
  const box = giftBox();
  const little = heart();
  const steps = 16;
  for (let frame = 0; frame <= steps; frame += 1) {
    const t = frame / steps;
    const sprites = [];
    if (frame < 5) sprites.push({ sprite: dishSprite(recipe), x: slot[0], y: slot[1] - frame });
    else {
      const [x, y] = arc([slot[0] + 3, slot[1] - 4], [WIDTH + 4, 8], (frame - 5) / (steps - 5), 24);
      sprites.push({ sprite: box, x, y });
      for (let trail = 1; trail <= 3; trail += 1) {
        const [hx, hy] = arc([slot[0] + 3, slot[1] - 4], [WIDTH + 4, 8], Math.max(0, (frame - 5 - trail * 1.5) / (steps - 5)), 24);
        if (hx > slot[0]) sprites.push({ sprite: little, x: hx + 2, y: hy + 7 + trail });
      }
    }
    film.add(drawKitchen(before, sprites, { dishes: frame < 5 ? { ...before.dishes } : { ...after.dishes } }));
    if (t > 1) break;
  }
  return film.finish();
}

const ANIMATIONS = Object.freeze({
  cook: cookAnimation,
  eat: eatAnimation,
  sell: sellAnimation,
  gift: giftAnimation,
});

// kind: cook, eat, sell or gift. `before` and `after` are the farm states on either side of the action, now the moment
// they are drawn at, and the rest what the action did: recipe key, ingredients ([{ crop, count }]) and quantity (cook),
// recipe (eat, gift), sold ([{ key, quantity }]) and total (sell).
function renderKitchenAnimation(kind, { before, after, now, ...details }) {
  const make = ANIMATIONS[kind];
  if (!make) throw new RangeError(`Unknown kitchen animation "${kind}".`);
  return make({ before: buildKitchenView(before, now), after: buildKitchenView(after, now), ...details });
}

module.exports = {
  buildKitchenView,
  drawKitchen,
  renderKitchenAnimation,
  renderKitchenStill,
};

'use strict';

// The pixel sprites of the farm: a crop in four stages (seed, sprout, growing, ready), the soil of a plot in its
// states, and the small things that move in the animations (watering can, drops, sparkles, coins, a crate). Everything
// is drawn by code from shapes, so there is no image file to ship or to license. Sprites are 16x16, plot tiles 24x24.

const {
  blit, copyCanvas, createCanvas, ellipse, line, outline, put, recolor, rect, spriteFromRows,
} = require('./pixelCanvas');

const SPRITE_SIZE = 16;
const TILE_SIZE = 24;
const CROP_KEYS = Object.freeze(['cabbage', 'radish', 'tomato', 'corn', 'rice', 'strawberry', 'pumpkin']);
const STAGES = Object.freeze(['seed', 'sprout', 'growing', 'ready']);

function newSprite(width = SPRITE_SIZE, height = SPRITE_SIZE) {
  return createCanvas(width, height);
}

// The little heap of soil every plant stands in.
function mound(sprite, y = 14, rx = 5, ry = 1.7) {
  ellipse(sprite, 8, y, rx, ry, 'n');
  ellipse(sprite, 8, y - 0.4, rx - 1, ry - 0.5, 'B');
}

function seedSprite() {
  const sprite = newSprite();
  mound(sprite, 13.5, 4.6, 2.2);
  ellipse(sprite, 8, 12.6, 1.4, 1, 'y');
  put(sprite, 7, 12, 'z');
  outline(sprite);
  return sprite;
}

function sproutSprite() {
  const sprite = newSprite();
  rect(sprite, 8, 8, 1, 6, 'G');
  ellipse(sprite, 5.5, 8, 3, 1.8, 'g');
  ellipse(sprite, 10.7, 6.8, 3, 1.8, 'g');
  put(sprite, 4, 7, 'l');
  put(sprite, 5, 7, 'l');
  put(sprite, 10, 6, 'l');
  put(sprite, 11, 6, 'l');
  mound(sprite, 14, 4.5, 1.8);
  outline(sprite);
  return sprite;
}

// ---- growing (the plant is leafy, nothing to pick yet) ----
const GROWING = {
  cabbage(sprite) {
    ellipse(sprite, 8, 10.5, 5.8, 4, 'G');
    ellipse(sprite, 8, 10, 4.6, 3.2, 'g');
    ellipse(sprite, 8, 9.5, 2.8, 2.2, 'l');
  },
  radish(sprite) {
    for (const [x, tilt] of [[5, -2], [8, 0], [11, 2]]) {
      line(sprite, 8, 12, x + tilt, 4, 'G');
      line(sprite, 8, 12, x + tilt + 1, 4, 'g');
      ellipse(sprite, x + tilt, 5.5, 1.8, 2.2, 'g');
    }
    ellipse(sprite, 8, 12.6, 2, 1.2, 'p');
  },
  tomato(sprite) {
    rect(sprite, 11, 3, 1, 10, 'B');
    ellipse(sprite, 8, 8.5, 5.5, 4.4, 'g');
    ellipse(sprite, 5.5, 7, 2.6, 2.2, 'l');
    ellipse(sprite, 10.5, 9, 3, 2.4, 'G');
    for (const [x, y] of [[6, 9], [9, 6], [11, 8]]) put(sprite, x, y, 'y');
  },
  corn(sprite) {
    rect(sprite, 7, 3, 2, 10, 'G');
    rect(sprite, 7, 3, 1, 10, 'g');
    line(sprite, 8, 11, 2, 8, 'g');
    line(sprite, 8, 9, 14, 5, 'g');
    line(sprite, 8, 7, 3, 4, 'G');
    line(sprite, 8, 6, 13, 3, 'G');
  },
  rice(sprite) {
    for (const [x, top] of [[4, 5], [6, 3], [8, 4], [10, 3], [12, 5]]) {
      line(sprite, 8, 13, x, top, 'g');
      put(sprite, x, top, 'l');
    }
  },
  strawberry(sprite) {
    for (const [x, y] of [[5, 10], [11, 10], [8, 7]]) {
      ellipse(sprite, x, y, 3, 2.2, 'g');
      ellipse(sprite, x, y - 0.4, 1.8, 1.2, 'l');
    }
    put(sprite, 8, 5, 'w');
    put(sprite, 7, 5, 'w');
    put(sprite, 9, 5, 'w');
    put(sprite, 8, 4, 'w');
    put(sprite, 8, 6, 'y');
  },
  pumpkin(sprite) {
    ellipse(sprite, 6, 8, 3.6, 3, 'G');
    ellipse(sprite, 5, 7, 2, 1.6, 'g');
    ellipse(sprite, 11, 6.5, 3, 2.4, 'G');
    ellipse(sprite, 11.5, 11.5, 2.8, 2.4, 'g');
    put(sprite, 10, 10, 'l');
    line(sprite, 8, 10, 11, 8, 'D');
  },
};

// ---- ready (the crop can be picked) ----
const READY = {
  cabbage(sprite) {
    ellipse(sprite, 8, 9.5, 7, 5.8, 'G');
    ellipse(sprite, 8, 9.5, 5.8, 4.8, 'g');
    ellipse(sprite, 8, 9, 4.2, 3.5, 'l');
    ellipse(sprite, 8, 8.5, 2.6, 2.2, 'c');
    for (const [x, y] of [[4, 9], [7, 12], [11, 11], [9, 5]]) put(sprite, x, y, 'G');
    put(sprite, 7, 7, 'w');
    put(sprite, 8, 7, 'w');
  },
  radish(sprite) {
    for (const [x, tilt] of [[5, -2], [8, 0], [11, 2]]) {
      line(sprite, 8, 8, x + tilt, 2, 'G');
      ellipse(sprite, x + tilt, 3.2, 1.6, 2, 'g');
    }
    ellipse(sprite, 8, 11, 4.4, 3.6, 'P');
    ellipse(sprite, 8, 10.6, 3.6, 2.8, 'p');
    ellipse(sprite, 8, 8.6, 2.6, 1.2, 'w');
    put(sprite, 6, 10, 'q');
    put(sprite, 7, 9, 'q');
  },
  tomato(sprite) {
    ellipse(sprite, 8, 6, 6.2, 3.8, 'G');
    ellipse(sprite, 5, 5, 3, 1.8, 'g');
    for (const [x, y, r] of [[5, 10, 3], [11, 10, 3], [8, 7.6, 3.2]]) {
      ellipse(sprite, x, y, r, r - 0.2, 'R');
      ellipse(sprite, x - 0.3, y - 0.3, r - 0.7, r - 0.9, 'r');
      put(sprite, Math.round(x) - 1, Math.round(y) - 1, 'q');
      put(sprite, Math.round(x), Math.round(y) - Math.round(r), 'g');
    }
  },
  corn(sprite) {
    rect(sprite, 7, 2, 2, 11, 'G');
    rect(sprite, 7, 2, 1, 11, 'g');
    line(sprite, 8, 11, 2, 9, 'g');
    line(sprite, 8, 8, 2, 4, 'G');
    put(sprite, 8, 1, 'Y');
    put(sprite, 7, 1, 'y');
    ellipse(sprite, 11.5, 8.6, 2.5, 4.2, 'g');
    ellipse(sprite, 11.5, 7.2, 1.7, 3, 'y');
    for (const [x, y] of [[11, 5], [12, 7], [11, 8], [12, 9]]) put(sprite, x, y, 'Y');
    line(sprite, 11, 12, 13, 13, 'G');
  },
  rice(sprite) {
    for (const [x, top, sway] of [[4, 5, -1], [7, 3, -2], [10, 4, 1], [12, 6, 2]]) {
      line(sprite, 8, 13, x, top, 'g');
      ellipse(sprite, x + sway * 0.6, top + 2.2, 1.4, 3, 'Y');
      ellipse(sprite, x + sway * 0.6 - 0.3, top + 2, 0.8, 2.2, 'y');
    }
  },
  strawberry(sprite) {
    ellipse(sprite, 8, 9, 6.8, 4.8, 'G');
    ellipse(sprite, 5, 8, 3, 2, 'g');
    ellipse(sprite, 11, 8, 3, 2, 'g');
    for (const [x, y] of [[4.5, 11], [8, 9.5], [11.5, 11]]) {
      ellipse(sprite, x, y, 2.4, 2.8, 'R');
      ellipse(sprite, x - 0.2, y - 0.2, 1.8, 2.2, 'r');
      put(sprite, Math.round(x), Math.round(y) - 2, 'g');
      put(sprite, Math.round(x) - 1, Math.round(y) - 2, 'g');
      put(sprite, Math.round(x) - 1, Math.round(y), 'y');
      put(sprite, Math.round(x) + 1, Math.round(y) + 1, 'y');
    }
  },
  pumpkin(sprite) {
    ellipse(sprite, 8, 9.5, 7, 5.2, 'O');
    ellipse(sprite, 5, 9.5, 3, 5, 'o');
    ellipse(sprite, 11, 9.5, 3, 5, 'o');
    ellipse(sprite, 8, 9.5, 2.2, 5.2, 'O');
    ellipse(sprite, 8, 9.5, 1.3, 5.2, 'o');
    rect(sprite, 7, 3, 2, 3, 'G');
    put(sprite, 9, 3, 'g');
    put(sprite, 5, 8, 'y');
    put(sprite, 4, 9, 'y');
  },
};

function buildCrop(cropKey, stage) {
  if (!CROP_KEYS.includes(cropKey)) throw new RangeError(`Unknown crop "${cropKey}".`);
  if (stage === 'seed') return seedSprite();
  if (stage === 'sprout') return sproutSprite();
  const sprite = newSprite();
  (stage === 'ready' ? READY : GROWING)[cropKey](sprite);
  mound(sprite, stage === 'ready' ? 14.4 : 14, 5.2, 1.6);
  outline(sprite);
  return sprite;
}

const cropCache = new Map();

// The sprite of a crop in a stage. The seed and the sprout look alike for every crop. Sprites are shared: copy one
// before changing it.
function cropSprite(cropKey, stage) {
  if (!STAGES.includes(stage)) throw new RangeError(`Unknown stage "${stage}".`);
  const key = stage === 'seed' || stage === 'sprout' ? stage : `${cropKey}:${stage}`;
  if (!cropCache.has(key)) cropCache.set(key, buildCrop(cropKey, stage));
  return cropCache.get(key);
}

// How far a crop has grown, from its planting and ripening times (milliseconds), as one of the four stages.
function growthStage(plantedAt, readyAt, now) {
  if (now >= readyAt) return 'ready';
  const progress = (now - plantedAt) / Math.max(1, readyAt - plantedAt);
  if (progress < 0.2) return 'seed';
  if (progress < 0.5) return 'sprout';
  return 'growing';
}

// ---- soil ----
function soilTile(kind) {
  const tile = createCanvas(TILE_SIZE, TILE_SIZE, 'S');
  const base = kind === 'wasted' ? 'e' : kind === 'fallow' ? 't' : kind === 'wet' ? 'n' : 's';
  const speck = kind === 'wasted' ? 'E' : kind === 'wet' ? 'B' : 'S';
  rect(tile, 1, 1, TILE_SIZE - 2, TILE_SIZE - 2, base);
  for (let index = 0; index < 34; index += 1) put(tile, 2 + ((index * 7 + 3) % 20), 2 + ((index * 11 + 5) % 20), speck);
  if (kind === 'empty' || kind === 'wet') for (let x = 4; x < TILE_SIZE - 3; x += 6) rect(tile, x, 3, 1, TILE_SIZE - 6, kind === 'wet' ? 'B' : 'S');
  if (kind === 'fallow') {
    for (const [x, y] of [[4, 5], [16, 7], [8, 16], [17, 17], [12, 11]]) {
      put(tile, x, y, 'g');
      put(tile, x + 1, y - 1, 'l');
      put(tile, x + 2, y, 'g');
    }
  }
  if (kind === 'wasted') {
    for (const [x, y] of [[5, 4], [6, 5], [7, 6], [8, 7], [9, 8], [9, 9], [15, 13], [16, 14], [17, 13], [14, 15]]) put(tile, x, y, 'k');
    ellipse(tile, 16, 6, 2, 1.4, 'd');
    ellipse(tile, 6, 16, 2.4, 1.6, 'd');
  }
  return tile;
}

const tileCache = new Map();

function soilFor(kind) {
  if (!tileCache.has(kind)) tileCache.set(kind, soilTile(kind));
  return tileCache.get(kind);
}

// ---- things that move ----
function wateringCan() {
  const sprite = newSprite(16, 12);
  rect(sprite, 4, 3, 9, 7, 'u');
  rect(sprite, 4, 3, 9, 2, 'h');
  rect(sprite, 0, 4, 5, 2, 'U');
  rect(sprite, 1, 2, 2, 2, 'U');
  rect(sprite, 12, 4, 3, 5, 'U');
  rect(sprite, 13, 5, 1, 3, '.');
  outline(sprite);
  return sprite;
}

function waterDrop() {
  const sprite = newSprite(3, 4);
  rect(sprite, 1, 0, 1, 3, 'a');
  rect(sprite, 1, 1, 1, 2, 'u');
  return sprite;
}

function sparkle(size) {
  const sprite = newSprite(7, 7);
  const arm = Math.max(1, Math.min(3, size));
  for (let step = -arm; step <= arm; step += 1) {
    put(sprite, 3 + step, 3, step === 0 ? 'w' : 'z');
    put(sprite, 3, 3 + step, step === 0 ? 'w' : 'z');
  }
  return sprite;
}

function coinSprite() {
  const sprite = newSprite(8, 8);
  ellipse(sprite, 4, 4, 3.4, 3.4, 'y');
  ellipse(sprite, 4, 4, 2, 2, 'Y');
  put(sprite, 3, 3, 'w');
  outline(sprite);
  return sprite;
}

// A crop at half size, for the shelf and for what flies to it.
function smallSprite(sprite) {
  const small = newSprite(8, 8);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const value = sprite.pixels[(y * 2 + 1) * sprite.width + x * 2 + 1] || sprite.pixels[y * 2 * sprite.width + x * 2];
      small.pixels[y * 8 + x] = value;
    }
  }
  return small;
}

function fertilizerBag() {
  return spriteFromRows([
    '..kkkkkk..',
    '.kcccccck.',
    '.kcggggck.',
    'kccgwwgcck',
    'kccgwwgcck',
    'kcccggcccK'.replace('K', 'k'),
    'kccccccccK'.replace('K', 'k'),
    '.kcccccck.',
    '..kkkkkk..',
  ]);
}

function pickaxe() {
  const sprite = newSprite(12, 12);
  line(sprite, 3, 10, 9, 4, 'B');
  line(sprite, 4, 10, 10, 4, 'b');
  line(sprite, 6, 1, 11, 6, 'i');
  line(sprite, 6, 2, 10, 6, 'I');
  put(sprite, 5, 2, 'i');
  put(sprite, 11, 7, 'i');
  outline(sprite);
  return sprite;
}

function rock() {
  const sprite = newSprite(5, 4);
  ellipse(sprite, 2.5, 2.2, 2.4, 1.8, 'E');
  put(sprite, 1, 1, 'e');
  outline(sprite, 'd');
  return sprite;
}

module.exports = {
  CROP_KEYS,
  SPRITE_SIZE,
  STAGES,
  TILE_SIZE,
  blit,
  coinSprite,
  copyCanvas,
  cropSprite,
  fertilizerBag,
  growthStage,
  pickaxe,
  recolor,
  rock,
  smallSprite,
  soilFor,
  sparkle,
  waterDrop,
  wateringCan,
};

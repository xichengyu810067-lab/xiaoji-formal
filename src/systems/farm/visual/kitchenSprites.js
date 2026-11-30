'use strict';

// The pixel sprites of the kitchen: the eight dishes (16x16), the pot on the stove, a gift box, a heart, a puff of steam.
// Like the farm's, they are drawn from shapes by code.

const { createCanvas, ellipse, line, outline, put, rect } = require('./pixelCanvas');

const DISH_KEYS = Object.freeze([
  'cabbage-salad', 'radish-soup', 'tomato-veggie-soup', 'corn-chowder',
  'tomato-fried-rice', 'strawberry-daifuku', 'pumpkin-porridge', 'harvest-platter',
]);

function sprite16() {
  return createCanvas(16, 16);
}

// A bowl seen from a little above: its outside, its rim, and `fill` (a key) as what is in it.
function bowl(canvas, { outside = 'u', shade = 'h', fill = 'z' } = {}) {
  ellipse(canvas, 8, 10.5, 6.6, 4.4, outside);
  ellipse(canvas, 6.5, 10.5, 3.6, 3.6, shade);
  ellipse(canvas, 8, 8.2, 6.6, 2.6, 'w');
  ellipse(canvas, 8, 8.5, 5.5, 1.9, fill);
}

function plate(canvas, { rx = 7, ry = 3.2, y = 11 } = {}) {
  ellipse(canvas, 8, y, rx, ry, 'C');
  ellipse(canvas, 8, y - 0.4, rx - 0.8, ry - 0.7, 'w');
}

const DISHES = {
  'cabbage-salad'(canvas) {
    bowl(canvas, { fill: 'G' });
    ellipse(canvas, 8, 7.2, 4.6, 2.4, 'l');
    for (const [x, y] of [[5, 7], [8, 5], [11, 7], [7, 8]]) put(canvas, x, y, 'g');
    put(canvas, 9, 6, 'w');
    put(canvas, 6, 6, 'w');
  },
  'radish-soup'(canvas) {
    bowl(canvas, { fill: 'z' });
    for (const [x, y] of [[5, 8], [9, 8], [7, 6], [11, 7]]) {
      ellipse(canvas, x, y, 1.5, 1.2, 'p');
      put(canvas, x, y, 'w');
    }
    put(canvas, 8, 8, 'g');
    put(canvas, 4, 7, 'g');
  },
  'tomato-veggie-soup'(canvas) {
    bowl(canvas, { outside: 'F', shade: 'f', fill: 'r' });
    for (const [x, y] of [[5, 8], [9, 7], [11, 8]]) put(canvas, x, y, 'o');
    for (const [x, y] of [[7, 8], [4, 7], [10, 9]]) put(canvas, x, y, 'g');
    put(canvas, 8, 6, 'q');
    put(canvas, 7, 6, 'q');
  },
  'corn-chowder'(canvas) {
    bowl(canvas, { outside: 'P', shade: 'p', fill: 'y' });
    for (const [x, y] of [[5, 8], [7, 7], [9, 8], [11, 7], [8, 9], [6, 9]]) put(canvas, x, y, 'Y');
    line(canvas, 5, 6, 10, 6, 'w');
    put(canvas, 8, 7, 'w');
  },
  'tomato-fried-rice'(canvas) {
    plate(canvas);
    ellipse(canvas, 8, 8, 5, 3.6, 'z');
    for (const [x, y] of [[5, 8], [8, 6], [10, 9], [7, 9], [11, 7]]) put(canvas, x, y, 'r');
    for (const [x, y] of [[6, 7], [9, 8], [8, 10], [11, 9]]) put(canvas, x, y, 'y');
    for (const [x, y] of [[7, 5], [10, 6]]) put(canvas, x, y, 'g');
  },
  'strawberry-daifuku'(canvas) {
    plate(canvas, { rx: 6.5, ry: 2.8, y: 12 });
    ellipse(canvas, 8, 9.5, 5, 4, 'C');
    ellipse(canvas, 8, 9, 4.6, 3.6, 'w');
    ellipse(canvas, 8, 6, 2.6, 2.4, 'R');
    ellipse(canvas, 8, 6, 2, 1.8, 'r');
    put(canvas, 7, 5, 'q');
    put(canvas, 8, 3, 'g');
    put(canvas, 9, 3, 'g');
    put(canvas, 6, 10, 'p');
    put(canvas, 10, 10, 'p');
  },
  'pumpkin-porridge'(canvas) {
    bowl(canvas, { outside: 'b', shade: 't', fill: 'o' });
    ellipse(canvas, 6.5, 8, 1.6, 1.2, 'O');
    ellipse(canvas, 10.5, 8.6, 1.5, 1.1, 'O');
    put(canvas, 8, 7, 'y');
    put(canvas, 9, 9, 'y');
    put(canvas, 5, 7, 'y');
  },
  'harvest-platter'(canvas) {
    ellipse(canvas, 8, 10.6, 7.6, 4.2, 'F');
    ellipse(canvas, 8, 10, 7, 3.6, 'f');
    ellipse(canvas, 4.5, 9, 2.2, 2.2, 'r');
    ellipse(canvas, 8, 8, 2.4, 2, 'o');
    ellipse(canvas, 11.5, 9, 2.2, 2, 'g');
    ellipse(canvas, 6.5, 11.5, 2, 1.6, 'p');
    ellipse(canvas, 10.5, 11.8, 1.8, 1.4, 'y');
    put(canvas, 4, 8, 'q');
    put(canvas, 11, 8, 'l');
    put(canvas, 8, 5, 'g');
    put(canvas, 8, 4, 'g');
  },
};

const dishCache = new Map();

function dishSprite(key) {
  const draw = DISHES[key];
  if (!draw) throw new RangeError(`Unknown dish "${key}".`);
  if (!dishCache.has(key)) {
    const canvas = sprite16();
    draw(canvas);
    outline(canvas);
    dishCache.set(key, canvas);
  }
  return dishCache.get(key);
}

// The pot on the stove, 28 wide: iron, a rim, handles and the broth in it (steam is drawn by the scene).
function potSprite() {
  const canvas = createCanvas(28, 18);
  ellipse(canvas, 14, 11, 12, 6.5, 'I');
  ellipse(canvas, 13, 11, 9, 5, 'i');
  rect(canvas, 2, 8, 4, 2, 'I');
  rect(canvas, 22, 8, 4, 2, 'I');
  ellipse(canvas, 14, 7, 11, 3.6, 'I');
  ellipse(canvas, 14, 7.2, 9.6, 2.8, 'o');
  ellipse(canvas, 12, 6.6, 5, 1.2, 'y');
  outline(canvas);
  return canvas;
}

function giftBox() {
  const canvas = createCanvas(10, 10);
  rect(canvas, 1, 3, 8, 6, 'P');
  rect(canvas, 0, 2, 10, 3, 'p');
  rect(canvas, 4, 2, 2, 7, 'r');
  rect(canvas, 0, 3, 10, 1, 'r');
  put(canvas, 3, 1, 'r');
  put(canvas, 6, 1, 'r');
  put(canvas, 2, 0, 'r');
  put(canvas, 7, 0, 'r');
  outline(canvas);
  return canvas;
}

function heart() {
  const canvas = createCanvas(5, 5);
  for (const [x, y] of [[0, 0], [1, 0], [3, 0], [4, 0], [0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [1, 2], [2, 2], [3, 2], [2, 3]]) put(canvas, x, y, 'r');
  put(canvas, 1, 0, 'q');
  return canvas;
}

function steam(size = 3) {
  const canvas = createCanvas(size + 2, size + 2);
  ellipse(canvas, (size + 2) / 2, (size + 2) / 2, size / 2 + 0.5, size / 2 + 0.5, 'j');
  return canvas;
}

function flame(variant) {
  const canvas = createCanvas(5, 5);
  line(canvas, 2, 4, 2, 4 - (variant % 2) * 1 - 2, 'o');
  put(canvas, 1, 3, 'o');
  put(canvas, 3, 3, 'o');
  put(canvas, 2, 3, 'y');
  put(canvas, 2, 4, 'y');
  return canvas;
}

module.exports = {
  DISH_KEYS,
  dishSprite,
  flame,
  giftBox,
  heart,
  potSprite,
  steam,
};

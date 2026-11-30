'use strict';

// What the farm picture and the kitchen picture share: the size, the bar at the top (the day's sales, the buffs), the
// shelf at the bottom with the crops in the barn, and the film an animation is cut into.

const { FARM_RULES } = require('../farmCatalog');
const {
  blit, createCanvas, drawText, ellipse, line, outline, put, rect, textWidth,
} = require('./pixelCanvas');
const { CROP_KEYS, coinSprite, cropSprite, smallSprite } = require('./farmSprites');

const WIDTH = 144;
const HEIGHT = 96;
const SCALE = 4;
const SHELF_TOP = 80;
const DELAY = 6;
const HOLD = 90;

function speedIcon() {
  const icon = createCanvas(9, 9);
  ellipse(icon, 4.5, 4.5, 4, 4, 'G');
  ellipse(icon, 4.5, 4.5, 3, 3, 'g');
  line(icon, 4, 2, 4, 6, 'w');
  put(icon, 3, 3, 'w');
  put(icon, 5, 3, 'w');
  outline(icon);
  return icon;
}

function bountyIcon() {
  const icon = createCanvas(9, 9);
  ellipse(icon, 4.5, 4.5, 4, 4, 'Y');
  ellipse(icon, 4.5, 4.5, 3, 3, 'y');
  put(icon, 4, 2, 'w');
  line(icon, 4, 3, 4, 6, 'O');
  line(icon, 2, 4, 6, 4, 'O');
  outline(icon);
  return icon;
}

// The barn on the shelf: an icon and a count for each crop that is there. When the shelf is too full for "x12" the "x" is
// left out, and when it is still too full the counts show at most 99 (the text under the picture has the exact ones).
function shelfLayout(barn) {
  const entries = CROP_KEYS.filter((key) => (barn[key] || 0) > 0);
  const attempts = [[999, false], [999, true], [99, true]];
  let layout = [];
  for (const [cap, compact] of attempts) {
    let x = 4;
    layout = entries.map((key) => {
      const count = String(Math.min(cap, barn[key]));
      const text = compact ? count : `x${count}`;
      const item = { key, x, y: SHELF_TOP + 5, text };
      x += 8 + 1 + textWidth(text) + (compact ? 2 : 4);
      return item;
    });
    if (x - (compact ? 2 : 4) <= WIDTH - 2) break;
  }
  return layout;
}

// view: { sold, speed, bounty }. The bar fills with the day's sales; the icons show the buffs that are on.
function drawBar(canvas, view) {
  blit(canvas, coinSprite(), 3, 1);
  rect(canvas, 13, 3, 42, 5, 'k');
  rect(canvas, 14, 4, 40, 3, 'F');
  const filled = Math.round((Math.min(view.sold, FARM_RULES.dailySaleCap) / FARM_RULES.dailySaleCap) * 40);
  if (filled > 0) rect(canvas, 14, 4, filled, 3, view.sold >= FARM_RULES.dailySaleCap ? 'r' : 'y');
  let x = WIDTH - 4;
  if (view.bounty > 0) {
    const text = String(Math.min(99, view.bounty));
    x -= textWidth(text);
    drawText(canvas, text, x, 3, 'k');
    x -= 10;
    blit(canvas, bountyIcon(), x, 1);
    x -= 4;
  }
  if (view.speed > 0) {
    x -= 9;
    blit(canvas, speedIcon(), x, 1);
  }
}

function drawShelf(canvas, barn) {
  for (const item of shelfLayout(barn)) {
    blit(canvas, smallSprite(cropSprite(item.key, 'ready')), item.x, item.y);
    drawText(canvas, item.text, item.x + 9, item.y + 2, 'w', 'n');
  }
}

// The wooden strip along the top and the shelf along the bottom, drawn on `canvas` (both scenes put theirs between).
function drawFrame(canvas) {
  rect(canvas, 0, 0, WIDTH, 11, 'f');
  rect(canvas, 0, 10, WIDTH, 1, 'F');
  rect(canvas, 0, 11, WIDTH, 1, 'k');
  rect(canvas, 0, SHELF_TOP, WIDTH, HEIGHT - SHELF_TOP, 'B');
  rect(canvas, 0, SHELF_TOP, WIDTH, 1, 'k');
  rect(canvas, 0, SHELF_TOP + 1, WIDTH, 1, 'b');
}

// The frames of an animation. The last one is the still of the picture after the action, held for a moment.
class Film {
  constructor(drawFinal) {
    this.frames = [];
    this.delays = [];
    this.drawFinal = drawFinal;
  }

  add(canvas, delay = DELAY) {
    this.frames.push(canvas);
    this.delays.push(delay);
  }

  finish() {
    this.add(this.drawFinal(), HOLD);
    return { frames: this.frames, delays: this.delays };
  }
}

module.exports = {
  DELAY,
  Film,
  HEIGHT,
  HOLD,
  SCALE,
  SHELF_TOP,
  WIDTH,
  bountyIcon,
  createCanvas,
  drawBar,
  drawFrame,
  drawShelf,
  shelfLayout,
  speedIcon,
};

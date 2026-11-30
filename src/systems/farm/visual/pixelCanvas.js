'use strict';

// A small indexed-colour canvas for the pixel-art pictures of the farm and the kitchen. Every pixel is an index into
// PALETTE, so a picture never holds more than 256 colours: a GIF can carry the palette as it is, and the PNG and GIF
// encoders (pixelEncode.js) need no quantizing. Index 0 is "no pixel": a sprite is drawn on a canvas of its own and
// blitted onto the scene, and the pixels it leaves unset stay transparent.
//
// Pictures are drawn at a small logical size and enlarged by a whole factor only when they are encoded, so the
// edges stay sharp. Nothing here reads a file or a font: the digits of a count come from a 3x5 font below.

// One character per colour, so a sprite can be written as a few strings.
const PALETTE = Object.freeze({
  '.': null,
  k: '#34261f',
  l: '#b5e36a', g: '#6cc24a', G: '#3f9e3f', D: '#2a6a35',
  r: '#ee5a4d', R: '#b8302f', q: '#ff9b8f',
  o: '#f7a62b', O: '#d86b17', y: '#ffdf55', Y: '#e2ae33', z: '#fff2a8',
  w: '#fffaf0', c: '#f2e8c4', C: '#d9cca0',
  b: '#b17f55', B: '#6f4b30', t: '#9d6d46', s: '#8c5c3b', S: '#75492e', n: '#5a3a24',
  p: '#f6a0bd', P: '#d9648c', v: '#9b5fc0',
  u: '#5aa8ea', U: '#2f78c6', a: '#c4e8ff', h: '#8fd2ff', x: '#eaf6ff',
  e: '#d0cabb', E: '#a49d8d', d: '#77705f', f: '#dcbb7c', F: '#b9944f',
  m: '#86cf74', M: '#74bd63',
  i: '#8d949c', I: '#5d646c', j: '#f5f7fa', N: '#3b2d4a',
});

const KEYS = Object.freeze(Object.keys(PALETTE));
const INDEX = new Map(KEYS.map((key, index) => [key, index]));

function colorIndex(key) {
  const index = INDEX.get(key);
  if (index === undefined) throw new RangeError(`Unknown palette key "${key}".`);
  return index;
}

// The palette as RGB bytes, padded to the 256 entries a GIF or PNG palette holds; the unused ones are magenta.
function paletteBytes() {
  const bytes = new Uint8Array(256 * 3);
  for (let index = 0; index < 256; index += 1) {
    const color = PALETTE[KEYS[index]];
    const rgb = color ? [1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16)) : [255, 0, 255];
    bytes.set(rgb, index * 3);
  }
  return bytes;
}

// width x height pixels, all set to `fill` (a key; '.' leaves a transparent sprite).
function createCanvas(width, height, fill = '.') {
  return { width, height, pixels: new Uint8Array(width * height).fill(colorIndex(fill)) };
}

function copyCanvas(canvas) {
  return { width: canvas.width, height: canvas.height, pixels: canvas.pixels.slice() };
}

function put(canvas, x, y, key) {
  if (key === '.' || x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
  canvas.pixels[Math.trunc(y) * canvas.width + Math.trunc(x)] = colorIndex(key);
}

function rect(canvas, x, y, width, height, key) {
  for (let row = 0; row < height; row += 1) for (let column = 0; column < width; column += 1) put(canvas, x + column, y + row, key);
}

// Filled ellipse; (cx, cy) is its centre in pixel units, so 8 and 8 is the middle of a 16-pixel sprite.
function ellipse(canvas, cx, cy, rx, ry, key) {
  for (let y = 0; y < canvas.height; y += 1) {
    for (let x = 0; x < canvas.width; x += 1) {
      const dx = (x + 0.5 - cx) / rx;
      const dy = (y + 0.5 - cy) / ry;
      if (dx * dx + dy * dy <= 1) put(canvas, x, y, key);
    }
  }
}

function line(canvas, x0, y0, x1, y1, key) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let step = 0; step <= steps; step += 1) put(canvas, Math.round(x0 + ((x1 - x0) * step) / steps), Math.round(y0 + ((y1 - y0) * step) / steps), key);
}

// Draws `source` on `target` with its top-left corner at (x, y); unset pixels of the source stay transparent.
function blit(target, source, x, y, { flip = false } = {}) {
  const left = Math.round(x);
  const top = Math.round(y);
  for (let row = 0; row < source.height; row += 1) {
    for (let column = 0; column < source.width; column += 1) {
      const value = source.pixels[row * source.width + (flip ? source.width - 1 - column : column)];
      if (value === 0) continue;
      const tx = left + column;
      const ty = top + row;
      if (tx >= 0 && ty >= 0 && tx < target.width && ty < target.height) target.pixels[ty * target.width + tx] = value;
    }
  }
}

// Draws a one-pixel border of `key` around everything the canvas has set (the way every sprite is outlined).
function outline(canvas, key = 'k') {
  const before = canvas.pixels.slice();
  const border = colorIndex(key);
  for (let y = 0; y < canvas.height; y += 1) {
    for (let x = 0; x < canvas.width; x += 1) {
      if (before[y * canvas.width + x] !== 0) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= canvas.width || ny >= canvas.height) continue;
        const neighbour = before[ny * canvas.width + nx];
        if (neighbour !== 0 && neighbour !== border) {
          canvas.pixels[y * canvas.width + x] = border;
          break;
        }
      }
    }
  }
}

// Every pixel of colour `from` becomes `to` (a darker soil when it is wet, a ripe colour, ...).
function recolor(canvas, from, to) {
  const source = colorIndex(from);
  const target = colorIndex(to);
  for (let index = 0; index < canvas.pixels.length; index += 1) if (canvas.pixels[index] === source) canvas.pixels[index] = target;
}

// Rows of palette characters, one string per row, all of one length.
function spriteFromRows(rows) {
  const height = rows.length;
  const width = rows[0].length;
  const canvas = createCanvas(width, height);
  rows.forEach((row, y) => {
    if (row.length !== width) throw new RangeError(`Sprite row ${y} is ${row.length} wide, not ${width}.`);
    [...row].forEach((key, x) => put(canvas, x, y, key));
  });
  return canvas;
}

// 3x5 digits for counts and numbers on the picture; 'x', '+', '/' and '-' go with them.
const GLYPHS = Object.freeze({
  0: '111101101101111', 1: '010110010010111', 2: '111001111100111', 3: '111001111001111', 4: '101101111001001',
  5: '111100111001111', 6: '111100111101111', 7: '111001001001001', 8: '111101111101111', 9: '111101111001111',
  x: '000101010101000', '+': '000010111010000', '-': '000000111000000', '/': '001001010100100',
});

function drawText(canvas, text, x, y, key, shadow = null) {
  let cursor = x;
  for (const character of String(text)) {
    const glyph = GLYPHS[character];
    if (glyph) {
      for (let cell = 0; cell < 15; cell += 1) {
        if (glyph[cell] !== '1') continue;
        if (shadow) put(canvas, cursor + (cell % 3) + 1, y + Math.floor(cell / 3) + 1, shadow);
      }
      for (let cell = 0; cell < 15; cell += 1) if (glyph[cell] === '1') put(canvas, cursor + (cell % 3), y + Math.floor(cell / 3), key);
    }
    cursor += 4;
  }
  return cursor;
}

function textWidth(text) {
  return String(text).length * 4 - 1;
}

module.exports = {
  KEYS,
  PALETTE,
  blit,
  colorIndex,
  copyCanvas,
  createCanvas,
  drawText,
  ellipse,
  line,
  outline,
  paletteBytes,
  put,
  recolor,
  rect,
  spriteFromRows,
  textWidth,
};

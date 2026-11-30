'use strict';

// The PNG and GIF encoders of the farm's pixel pictures, checked by decoding what they write: the pixels that come out
// are the pixels that went in, enlarged by the scale, whatever the frames changed or how much noise they hold.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createCanvas, ellipse, put, rect } = require('../src/systems/farm/visual/pixelCanvas');
const { encodeGif, encodePng } = require('../src/systems/farm/visual/pixelEncode');
const { decodeGif, decodePng } = require('./fixtures/pixelDecode');

function scaled(canvas, scale) {
  const width = canvas.width * scale;
  const height = canvas.height * scale;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) out[y * width + x] = canvas.pixels[Math.floor(y / scale) * canvas.width + Math.floor(x / scale)];
  return { width, height, pixels: out };
}

function sceneFrames() {
  const frames = [];
  for (let step = 0; step < 4; step += 1) {
    const canvas = createCanvas(20, 14, 'm');
    rect(canvas, 2, 8, 16, 4, 's');
    ellipse(canvas, 4 + step * 3, 5, 2.5, 2, 'r');
    put(canvas, 10, 2, 'y');
    frames.push(canvas);
  }
  frames.splice(2, 0, frames[1]); // a frame identical to the one before it
  return frames;
}

test('a PNG holds the canvas, enlarged by the scale, in an indexed palette', () => {
  const canvas = createCanvas(9, 7, 'g');
  ellipse(canvas, 4, 3, 3, 2, 'r');
  put(canvas, 0, 0, 'k');
  for (const scale of [1, 3, 4]) {
    const decoded = decodePng(encodePng(canvas, { scale }));
    const expected = scaled(canvas, scale);
    assert.equal(decoded.width, expected.width);
    assert.equal(decoded.height, expected.height);
    assert.deepEqual(decoded.pixels, expected.pixels);
  }
});

test('a GIF plays its frames once, in order, and every frame decodes to the canvas that was given', () => {
  const frames = sceneFrames();
  const decoded = decodeGif(encodeGif(frames, { scale: 3, delays: [5, 6, 7, 8, 9] }));
  assert.equal(decoded.width, 60);
  assert.equal(decoded.height, 42);
  assert.equal(decoded.loops, false);
  assert.deepEqual(decoded.delays, [5, 6, 7, 8, 9]);
  assert.equal(decoded.frames.length, frames.length);
  frames.forEach((frame, index) => assert.deepEqual(decoded.frames[index].pixels, scaled(frame, 3).pixels, `frame ${index}`));
  assert.equal(decodeGif(encodeGif(frames, { scale: 1, loop: true })).loops, true);
});

test('a GIF frame carries only what changed, so a still scene with one moving thing stays small', () => {
  const frames = sceneFrames();
  const withChanges = encodeGif(frames, { scale: 4 });
  const everyFrameWhole = frames.reduce((sum) => sum + encodeGif([frames[0]], { scale: 4 }).length, 0);
  assert.ok(withChanges.length < everyFrameWhole, `${withChanges.length} should be under ${everyFrameWhole}`);
});

test('noise that fills the LZW table many times over still decodes exactly', () => {
  let seed = 12345;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const noisy = () => {
    const canvas = createCanvas(80, 60);
    for (let index = 0; index < canvas.pixels.length; index += 1) canvas.pixels[index] = random() % 200;
    return canvas;
  };
  const frames = [noisy(), noisy()];
  const decoded = decodeGif(encodeGif(frames, { scale: 1 }));
  frames.forEach((frame, index) => assert.deepEqual(decoded.frames[index].pixels, frame.pixels));
});

test('the encoders refuse a bad scale, mixed frame sizes and too many or no frames', () => {
  const canvas = createCanvas(4, 4, 'g');
  assert.throws(() => encodePng(canvas, { scale: 0 }), RangeError);
  assert.throws(() => encodePng(canvas, { scale: 9 }), RangeError);
  assert.throws(() => encodePng(canvas, { scale: 1.5 }), RangeError);
  assert.throws(() => encodeGif([canvas, createCanvas(5, 4)]), /one size/u);
  assert.throws(() => encodeGif([]), RangeError);
  assert.throws(() => encodeGif(Array.from({ length: 121 }, () => canvas)), RangeError);
});

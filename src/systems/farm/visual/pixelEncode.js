'use strict';

// PNG and GIF encoders for the indexed canvases of pixelCanvas.js, with no dependency (zlib is Node's own). A picture
// is enlarged by a whole factor while it is written, and a GIF carries only what changed from one frame to the next
// (a frame is the smallest rectangle that holds the changed pixels), so an animation of a still scene stays small.

const zlib = require('node:zlib');
const { paletteBytes } = require('./pixelCanvas');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_GIF_FRAMES = 120;

function checkScale(scale) {
  if (!Number.isInteger(scale) || scale < 1 || scale > 8) throw new RangeError('scale must be a whole number from 1 to 8.');
  return scale;
}

// The rows of `canvas` between top and bottom (exclusive), columns left..right, enlarged by `scale`, as one buffer.
function scaledRegion(canvas, left, top, right, bottom, scale) {
  const width = (right - left) * scale;
  const height = (bottom - top) * scale;
  const out = Buffer.alloc(width * height);
  for (let y = 0; y < height; y += 1) {
    const sourceRow = (top + Math.floor(y / scale)) * canvas.width;
    for (let x = 0; x < width; x += 1) out[y * width + x] = canvas.pixels[sourceRow + left + Math.floor(x / scale)];
  }
  return { width, height, data: out };
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(canvas, { scale = 1 } = {}) {
  const region = scaledRegion(canvas, 0, 0, canvas.width, canvas.height, checkScale(scale));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(region.width, 0);
  header.writeUInt32BE(region.height, 4);
  header[8] = 8; // bit depth
  header[9] = 3; // indexed colour
  const rows = Buffer.alloc((region.width + 1) * region.height);
  for (let y = 0; y < region.height; y += 1) region.data.copy(rows, y * (region.width + 1) + 1, y * region.width, (y + 1) * region.width);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('PLTE', Buffer.from(paletteBytes())),
    pngChunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// The LZW stream of a GIF image: variable-width codes up to 12 bits, the table cleared when it is full.
function lzwEncode(indices, minCodeSize) {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  const out = [];
  let bits = 0;
  let held = 0;
  let size = minCodeSize + 1;
  let next = end + 1;
  let table = new Map();
  const emit = (code) => {
    held |= code << bits;
    bits += size;
    while (bits >= 8) {
      out.push(held & 0xff);
      held >>>= 8;
      bits -= 8;
    }
  };
  emit(clear);
  let code = indices[0];
  for (let position = 1; position < indices.length; position += 1) {
    const value = indices[position];
    const key = (code << 8) | value;
    const known = table.get(key);
    if (known !== undefined) {
      code = known;
      continue;
    }
    emit(code);
    if (next === 4096) {
      emit(clear);
      table = new Map();
      next = end + 1;
      size = minCodeSize + 1;
    } else {
      if (next >= (1 << size)) size += 1;
      table.set(key, next);
      next += 1;
    }
    code = value;
  }
  emit(code);
  emit(end);
  if (bits > 0) out.push(held & 0xff);
  return Buffer.from(out);
}

function changedBox(previous, current) {
  let left = current.width;
  let top = current.height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < current.height; y += 1) {
    for (let x = 0; x < current.width; x += 1) {
      if (previous.pixels[y * current.width + x] === current.pixels[y * current.width + x]) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  return right < 0 ? null : { left, top, right: right + 1, bottom: bottom + 1 };
}

// Frames of one size; delays are in hundredths of a second (at least 2, which browsers and Discord honour). The
// animation plays once unless `loop` is set.
function encodeGif(frames, { scale = 1, delays = [], loop = false } = {}) {
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > MAX_GIF_FRAMES) throw new RangeError(`A GIF needs 1 to ${MAX_GIF_FRAMES} frames.`);
  checkScale(scale);
  const { width, height } = frames[0];
  if (frames.some((frame) => frame.width !== width || frame.height !== height)) throw new RangeError('All frames must have one size.');
  const parts = [Buffer.from('GIF89a', 'ascii')];
  const screen = Buffer.alloc(7);
  screen.writeUInt16LE(width * scale, 0);
  screen.writeUInt16LE(height * scale, 2);
  screen[4] = 0xf7; // a global palette of 256 colours
  parts.push(screen, Buffer.from(paletteBytes()));
  if (loop) parts.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'ascii'), 3, 1, 0, 0, 0]));
  frames.forEach((frame, index) => {
    const box = index === 0 ? { left: 0, top: 0, right: width, bottom: height } : changedBox(frames[index - 1], frame)
      ?? { left: 0, top: 0, right: 1, bottom: 1 };
    const region = scaledRegion(frame, box.left, box.top, box.right, box.bottom, scale);
    const delay = Math.max(2, Math.min(0xffff, Math.round(delays[index] ?? 8)));
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, delay & 0xff, delay >> 8, 0, 0])); // keep the previous frame beneath
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(box.left * scale, 1);
    descriptor.writeUInt16LE(box.top * scale, 3);
    descriptor.writeUInt16LE(region.width, 5);
    descriptor.writeUInt16LE(region.height, 7);
    parts.push(descriptor, Buffer.from([8]));
    const data = lzwEncode(region.data, 8);
    for (let offset = 0; offset < data.length; offset += 255) {
      const size = Math.min(255, data.length - offset);
      parts.push(Buffer.from([size]), data.subarray(offset, offset + size));
    }
    parts.push(Buffer.from([0]));
  });
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

module.exports = { MAX_GIF_FRAMES, PNG_SIGNATURE, encodeGif, encodePng };

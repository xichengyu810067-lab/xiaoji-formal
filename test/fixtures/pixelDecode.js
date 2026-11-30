'use strict';

// Decoders for the PNG and GIF files of the farm's pictures, so a test can check what an encoder wrote by reading it
// back: the indexed pixels of a PNG, and the frames of a GIF composited the way a viewer does.

const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const { PNG_SIGNATURE } = require('../../src/systems/farm/visual/pixelEncode');

function decodePng(buffer) {
  assert.ok(buffer.subarray(0, 8).equals(PNG_SIGNATURE));
  let offset = 8;
  const chunks = {};
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    assert.equal(buffer.readUInt32BE(offset + 8 + length), zlib.crc32(buffer.subarray(offset + 4, offset + 8 + length)) >>> 0, `${type} CRC`);
    chunks[type] = body;
    offset += 12 + length;
  }
  const width = chunks.IHDR.readUInt32BE(0);
  const height = chunks.IHDR.readUInt32BE(4);
  assert.equal(chunks.IHDR[8], 8);
  assert.equal(chunks.IHDR[9], 3);
  assert.equal(chunks.PLTE.length, 768);
  const raw = zlib.inflateSync(chunks.IDAT);
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    assert.equal(raw[y * (width + 1)], 0, 'filter none');
    pixels.set(raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1)), y * width);
  }
  return { width, height, pixels };
}

function lzwDecode(data, minCode) {
  const clear = 1 << minCode;
  const end = clear + 1;
  const fresh = () => {
    const table = [];
    for (let index = 0; index < clear; index += 1) table.push([index]);
    table.push(null, null);
    return table;
  };
  let table = fresh();
  let size = minCode + 1;
  let bits = 0;
  let held = 0;
  let position = 0;
  let previous = null;
  const out = [];
  for (;;) {
    while (bits < size && position < data.length) {
      held |= data[position] << bits;
      position += 1;
      bits += 8;
    }
    if (bits < size) break;
    const code = held & ((1 << size) - 1);
    held >>>= size;
    bits -= size;
    if (code === clear) {
      table = fresh();
      size = minCode + 1;
      previous = null;
      continue;
    }
    if (code === end) break;
    let entry;
    if (code < table.length) entry = table[code];
    else if (code === table.length && previous) entry = [...previous, previous[0]];
    else throw new Error(`bad LZW code ${code}`);
    for (const value of entry) out.push(value);
    if (previous) table.push([...previous, entry[0]]);
    previous = entry;
    if (table.length === (1 << size) && size < 12) size += 1;
  }
  return out;
}

// Frames composited the way a viewer does: each image is drawn where its descriptor says, over the frame before.
function decodeGif(buffer) {
  assert.equal(buffer.toString('ascii', 0, 6), 'GIF89a');
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  let offset = 13 + (3 << ((buffer[10] & 7) + 1));
  const screen = new Uint8Array(width * height);
  const frames = [];
  const delays = [];
  let loops = false;
  while (buffer[offset] !== 0x3b) {
    if (buffer[offset] === 0x21) {
      const label = buffer[offset + 1];
      if (label === 0xf9) delays.push(buffer.readUInt16LE(offset + 4));
      if (label === 0xff) loops = true;
      offset += 2;
      while (buffer[offset] !== 0) offset += buffer[offset] + 1;
      offset += 1;
    } else {
      assert.equal(buffer[offset], 0x2c);
      const left = buffer.readUInt16LE(offset + 1);
      const top = buffer.readUInt16LE(offset + 3);
      const w = buffer.readUInt16LE(offset + 5);
      const h = buffer.readUInt16LE(offset + 7);
      const minCode = buffer[offset + 10];
      offset += 11;
      const chunks = [];
      while (buffer[offset] !== 0) {
        chunks.push(buffer.subarray(offset + 1, offset + 1 + buffer[offset]));
        offset += buffer[offset] + 1;
      }
      offset += 1;
      const indices = lzwDecode(Buffer.concat(chunks), minCode);
      assert.equal(indices.length, w * h);
      for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) screen[(top + y) * width + left + x] = indices[y * w + x];
      frames.push({ width, height, pixels: screen.slice() });
    }
  }
  return { width, height, frames, delays, loops };
}

module.exports = { decodeGif, decodePng, lzwDecode };

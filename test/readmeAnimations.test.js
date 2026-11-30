'use strict';

// The README's two looping animations (docs/images/readme/farm.gif and kitchen.gif) are drawn by the same scenes the bot
// sends to Discord. When the sprites or scenes change, the README would keep showing the old farm: this fails until
// `node scripts/build-readme-animations.js` has written them again.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { renderAll } = require('../scripts/build-readme-animations');
const { decodeGif } = require('./fixtures/pixelDecode');

const ROOT = path.join(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

test('the README animations are the ones the scenes draw today, and they loop', () => {
  const drawn = renderAll();
  assert.deepEqual(Object.keys(drawn).sort(), ['farm.gif', 'kitchen.gif']);
  for (const [file, { frames, buffer }] of Object.entries(drawn)) {
    const committed = fs.readFileSync(path.join(ROOT, 'docs', 'images', 'readme', file));
    assert.ok(committed.equals(buffer), `${file} is out of date: run node scripts/build-readme-animations.js`);
    assert.equal(committed.subarray(0, 6).toString('ascii'), 'GIF89a');
    assert.ok(committed.includes(Buffer.from('NETSCAPE2.0', 'ascii')), `${file} loops`);
    assert.equal(decodeGif(committed).frames.length, frames);
    assert.ok(committed.length < 400 * 1024, `${file} stays light enough for a README (${committed.length} bytes)`);
    assert.ok(README.includes(`docs/images/readme/${file}`), `the README shows ${file}`);
  }
});

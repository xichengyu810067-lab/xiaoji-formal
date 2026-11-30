'use strict';

// The pictures of the farm and the kitchen as files to send: a still PNG of the farm as it is, or an action as a GIF
// together with the PNG of its last frame (what replaces the GIF once it has played). Every file gets a name of its own
// (farm-17.png), so a message that is edited never shows an older picture from a cache.

const { encodeGif, encodePng } = require('./pixelEncode');
const { SCALE } = require('./sceneParts');
const farmScene = require('./farmScene');
const kitchenScene = require('./kitchenScene');

const SCENES = Object.freeze({
  farm: { still: farmScene.renderFarmStill, animate: farmScene.renderFarmAnimation },
  kitchen: { still: kitchenScene.renderKitchenStill, animate: kitchenScene.renderKitchenAnimation },
});

let counter = 0;

function pictureName(scene, extension) {
  counter = (counter + 1) % 1_000_000;
  return `${scene}-${counter}.${extension}`;
}

function sceneOf(scene) {
  const found = SCENES[scene];
  if (!found) throw new RangeError(`Unknown scene "${scene}".`);
  return found;
}

// { name, buffer } of the PNG of `scene` ('farm' or 'kitchen') for a farm state.
function stillPicture(scene, state, now) {
  return { name: pictureName(scene, 'png'), buffer: encodePng(sceneOf(scene).still(state, now), { scale: SCALE }) };
}

// The GIF of an action ({ name, buffer }), the PNG of its last frame, and how long the GIF plays in milliseconds.
function actionPicture(scene, kind, input) {
  const film = sceneOf(scene).animate(kind, input);
  const last = film.frames[film.frames.length - 1];
  return {
    gif: { name: pictureName(`${scene}-${kind}`, 'gif'), buffer: encodeGif(film.frames, { scale: SCALE, delays: film.delays }) },
    png: { name: pictureName(scene, 'png'), buffer: encodePng(last, { scale: SCALE }) },
    playMs: film.delays.reduce((sum, delay) => sum + delay * 10, 0),
  };
}

module.exports = { actionPicture, stillPicture };

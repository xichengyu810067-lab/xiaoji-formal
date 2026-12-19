'use strict';

// The rules of the member levels (levelService.js): how experience is earned, how much a level needs and what a
// level-up pays. Each member has two levels in each server, one for text and one for voice, kept apart.
//
// - Text: a message counts at most once a minute (TEXT_COOLDOWN_MS) and earns 15 to 25 points. A message whose
//   text has fewer than two visible characters and no attachment or sticker does not count, and neither does one
//   that repeats the last message that counted.
// - Voice: every full minute in a voice or stage channel earns VOICE_POINTS. Any voice channel counts, alone, muted,
//   deafened or in the server's AFK channel alike (the owner's choice, 2026-12-19); only bots never count.
// - Levels: going from level L to L + 1 takes 5L² + 50L + 100 points, so level 3 needs 475 points in all, level 5
//   1150 and level 10 4675.
// - Coins: reaching level L pays 50 + 50 × (L − 3) 吉幣 from level 3 up (50 at 3, 150 at 5, 400 at 10), once for
//   each level, each kind and each server.

const LEVEL_KINDS = Object.freeze(['text', 'voice']);
const KIND_LABELS = Object.freeze({ text: '文字', voice: '語音' });
const TEXT_COOLDOWN_MS = 60 * 1000;
const TEXT_POINTS = Object.freeze({ min: 15, max: 25 });
const VOICE_POINTS = 10;
const VOICE_TICK_MS = 60 * 1000;
const MIN_TEXT_CHARACTERS = 2;
const REWARD_FROM_LEVEL = 3;
const MAX_LEVEL = 1000;
// More than a member can earn in a lifetime (level 1000 needs about 1.7 billion points), and still a safe integer.
const MAX_POINTS = 2_000_000_000;

function pointsToNextLevel(level) {
  return 5 * level * level + 50 * level + 100;
}

// { level, into, needed }: the level a total of points reaches, the points past that level, and what the next one
// needs.
function levelProgress(points) {
  let remaining = Number.isSafeInteger(points) && points > 0 ? Math.min(points, MAX_POINTS) : 0;
  let level = 0;
  while (level < MAX_LEVEL && remaining >= pointsToNextLevel(level)) {
    remaining -= pointsToNextLevel(level);
    level += 1;
  }
  return { level, into: remaining, needed: level >= MAX_LEVEL ? 0 : pointsToNextLevel(level) };
}

function levelFor(points) {
  return levelProgress(points).level;
}

// The 吉幣 reaching a level pays: 0 below level 3.
function levelReward(level) {
  if (!Number.isSafeInteger(level) || level < REWARD_FROM_LEVEL) return 0;
  return 50 + 50 * (level - REWARD_FROM_LEVEL);
}

// The points one counted message earns, random() giving a number in [0, 1).
function textPoints(random = Math.random) {
  let value = Number(random());
  if (!Number.isFinite(value) || value < 0 || value >= 1) value = 0.5;
  return TEXT_POINTS.min + Math.floor(value * (TEXT_POINTS.max - TEXT_POINTS.min + 1));
}

// The text of a message as it is compared and counted: no surrounding spaces, runs of spaces as one.
function textKey(content) {
  return String(content || '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

// Whether a message is substantial enough to count: two visible characters, or an attachment or a sticker.
function isCountableMessage({ content, hasMedia }) {
  if (hasMedia) return true;
  const visible = [...String(content || '').replace(/[\s\u200B-\u200D\u2060\uFEFF]/gu, '')];
  return visible.length >= MIN_TEXT_CHARACTERS;
}

module.exports = {
  KIND_LABELS,
  LEVEL_KINDS,
  MAX_LEVEL,
  MAX_POINTS,
  REWARD_FROM_LEVEL,
  TEXT_COOLDOWN_MS,
  TEXT_POINTS,
  VOICE_POINTS,
  VOICE_TICK_MS,
  isCountableMessage,
  levelFor,
  levelProgress,
  levelReward,
  pointsToNextLevel,
  textKey,
  textPoints,
};

'use strict';

// Helpers of the public-effect authority (src/systems/safety/publicEffectAuthority.js) that the safety runtimes and the
// chain rounds use too: a stable JSON form, SHA-256, and the time a Discord snowflake was made. The authority itself
// moved to the safety system in 1.3.7, so the platform no longer loads safety modules.

const crypto = require('node:crypto');

const SNOWFLAKE = /^\d{17,20}$/u;
const DISCORD_EPOCH = 1_420_070_400_000n;

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function snowflakeTimestamp(value) {
  if (!SNOWFLAKE.test(String(value || ''))) return null;
  try {
    const timestamp = Number((BigInt(value) >> 22n) + DISCORD_EPOCH);
    return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
  } catch {
    return null;
  }
}

module.exports = {
  sha256,
  snowflakeTimestamp,
  stableJson,
  stableValue,
};

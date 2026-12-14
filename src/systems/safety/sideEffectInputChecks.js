'use strict';

// The checks of what callers hand the side-effect ledger facade: SHA-256 and stable JSON, tokens and text, the runtime
// mode, the fixed bot and Owner identity, public purpose identities and expectations, the clock, reaction fence
// bindings, and operation bindings with their budget class and target. Split out of sideEffectLedger.js in 1.3.7.

const crypto = require('node:crypto');
const {
  MAX_BINDING_BYTES,
  MAX_REACTION_FENCE_BYTES,
  MAX_SOURCE_KEY_LENGTH,
  OWNER_BUDGET_POLICIES,
  OWNER_BUDGET_TARGET_SUFFIXES,
  PUBLIC_PURPOSES,
  RUNTIME_MODES,
  SAFE_TOKEN,
  SNOWFLAKE,
} = require('./sideEffectRules');
const {
  fail,
} = require('./sideEffectErrors');

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function stableJson(value) {
  return JSON.stringify(stableValue(value));
}

function requiredToken(value, name, maximum = 256) {
  const normalized = String(value || '').trim();
  if (!normalized || normalized.length > maximum || !SAFE_TOKEN.test(normalized)) {
    fail('SIDE_EFFECT_BINDING_INVALID', `${name} is invalid.`);
  }
  return normalized;
}

function requiredText(value, name, maximum) {
  const normalized = String(value || '').trim();
  if (!normalized || normalized.length > maximum || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    fail('SIDE_EFFECT_BINDING_INVALID', `${name} is invalid.`);
  }
  return normalized;
}

function normalizeRuntimeMode(value) {
  if (!RUNTIME_MODES.includes(value)) fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'Ledger runtime mode is invalid.');
  return value;
}

function normalizeNotificationIdentity(value) {
  const botId = String(value?.botId || '').trim();
  const ownerId = String(value?.ownerId || '').trim();
  if (!SNOWFLAKE.test(botId) || !SNOWFLAKE.test(ownerId) || botId === ownerId) {
    fail('SIDE_EFFECT_IDENTITY_INVALID', 'A distinct fixed bot and Owner identity is required.');
  }
  return Object.freeze({ botId, ownerId });
}

function normalizePublicPurposeIdentity(value) {
  const purposeId = requiredToken(value?.purposeId, 'purposeId', 64);
  const botId = String(value?.botId || '').trim();
  const sourceNamespace = requiredToken(value?.sourceNamespace, 'sourceNamespace', 128);
  const contract = PUBLIC_PURPOSES[purposeId];
  const cutoverValue = Number(contract ? value?.[contract.cutoverField] : NaN);
  const freshSourceProofDigest = String(value?.freshSourceProofDigest || '').trim();
  if (!contract || !SNOWFLAKE.test(botId) ||
      sourceNamespace !== contract.sourceNamespace ||
      !Number.isSafeInteger(cutoverValue) || cutoverValue < 0 ||
      !/^[a-f0-9]{64}$/u.test(freshSourceProofDigest)) {
    fail('SIDE_EFFECT_PURPOSE_IDENTITY_INVALID', 'A fixed public purpose identity is required.');
  }
  return Object.freeze({
    purposeId,
    botId,
    sourceNamespace,
    [contract.cutoverField]: cutoverValue,
    freshSourceProofDigest,
  });
}

function normalizePublicPurposeExpectation(value) {
  const purposeId = requiredToken(value?.purposeId, 'purposeId', 64);
  const botId = String(value?.botId || '').trim();
  const sourceNamespace = requiredToken(value?.sourceNamespace, 'sourceNamespace', 128);
  const contract = PUBLIC_PURPOSES[purposeId];
  if (!contract || !SNOWFLAKE.test(botId) || sourceNamespace !== contract.sourceNamespace) {
    fail('SIDE_EFFECT_PURPOSE_IDENTITY_INVALID', 'A fixed public purpose expectation is required.');
  }
  return Object.freeze({ purposeId, botId, sourceNamespace });
}

function safeNow(now) {
  const value = Number(now());
  if (!Number.isSafeInteger(value) || value < 0) fail('SIDE_EFFECT_CLOCK_INVALID', 'Ledger clock is invalid.');
  return value;
}

function requiredFenceText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function normalizeReactionFence(input, ledgerId, generation) {
  const guildId = String(input?.guildId || '').trim();
  const channelId = String(input?.channelId || '').trim();
  const sessionKey = String(input?.sessionKey || '').trim();
  if (!SNOWFLAKE.test(guildId) || !SNOWFLAKE.test(channelId) || !requiredFenceText(sessionKey)) {
    fail('SIDE_EFFECT_FENCE_INVALID', 'Reaction fence binding is invalid.');
  }
  const sourceFence = digest(stableJson({ ledgerId, guildId, generation, channelId, sessionKey }));
  const fence = { generation, open: true, channelId, sessionKey, sourceFence };
  if (Buffer.byteLength(stableJson(fence)) > MAX_REACTION_FENCE_BYTES) {
    fail('SIDE_EFFECT_BINDING_TOO_LARGE', 'Reaction fence exceeds its fixed limit.');
  }
  return Object.freeze({ guildId, fence });
}

// A durable charge is counted by (purpose, target), so the target is what keeps one budget class
// from being counted into another: each class other than owner-notice must end with its own
// suffix, and an owner-notice target may not end with any of them.
function budgetTargetFits(budgetClass, target) {
  if (Object.hasOwn(OWNER_BUDGET_TARGET_SUFFIXES, budgetClass)) {
    const suffix = OWNER_BUDGET_TARGET_SUFFIXES[budgetClass];
    return target.length > suffix.length && target.endsWith(suffix);
  }
  if (!Object.hasOwn(OWNER_BUDGET_POLICIES, budgetClass)) return true;
  return !Object.values(OWNER_BUDGET_TARGET_SUFFIXES).some((reserved) => target.endsWith(reserved));
}

// Returns the normalized binding plus the exact JSON whose SHA-256 is its digest. An
// optional sourceTimeMs (event time, not wall time) enables cutover and watermark checks.
function bindingParts(input) {
  const payloadJson = stableJson(input?.payload);
  const payloadBytes = Buffer.byteLength(payloadJson || '');
  if (!payloadJson || payloadBytes <= 0 || payloadBytes > MAX_BINDING_BYTES) {
    fail('SIDE_EFFECT_BINDING_TOO_LARGE', 'Normalized payload exceeds the binding limit.');
  }
  const binding = {
    operationId: requiredToken(input.operationId, 'operationId'),
    sourceKey: requiredText(input.sourceKey, 'sourceKey', MAX_SOURCE_KEY_LENGTH),
    sourceEventId: requiredToken(input.sourceEventId, 'sourceEventId'),
    hostPurpose: requiredToken(input.hostPurpose, 'hostPurpose'),
    scope: requiredText(input.scope, 'scope', 1_024),
    action: requiredToken(input.action, 'action'),
    target: requiredToken(input.target, 'target'),
    budgetClass: requiredToken(input.budgetClass, 'budgetClass', 64),
    mergeKey: requiredText(input.mergeKey, 'mergeKey', 2_048),
    payloadDigest: digest(payloadJson),
  };
  if (input.sourceTimeMs !== undefined && input.sourceTimeMs !== null) {
    if (!Number.isSafeInteger(input.sourceTimeMs) || input.sourceTimeMs < 0) {
      fail('SIDE_EFFECT_BINDING_INVALID', 'sourceTimeMs is invalid.');
    }
    binding.sourceTimeMs = input.sourceTimeMs;
  }
  if (binding.budgetClass !== 'none' && !Object.hasOwn(OWNER_BUDGET_POLICIES, binding.budgetClass)) {
    fail('SIDE_EFFECT_BINDING_INVALID', 'budgetClass is invalid.');
  }
  if (!budgetTargetFits(binding.budgetClass, binding.target)) {
    fail('SIDE_EFFECT_BINDING_INVALID', 'target does not fit its budgetClass.');
  }
  const bindingJson = stableJson(binding);
  if (Buffer.byteLength(bindingJson) > MAX_BINDING_BYTES) {
    fail('SIDE_EFFECT_BINDING_TOO_LARGE', 'Complete operation binding exceeds the limit.');
  }
  return Object.freeze({
    binding: Object.freeze({ ...binding, bindingDigest: digest(bindingJson), bindingBytes: Buffer.byteLength(bindingJson) }),
    bindingJson,
  });
}

function normalizeBinding(input) {
  return bindingParts(input).binding;
}

module.exports = {
  digest,
  stableValue,
  stableJson,
  requiredToken,
  requiredText,
  normalizeRuntimeMode,
  normalizeNotificationIdentity,
  normalizePublicPurposeIdentity,
  normalizePublicPurposeExpectation,
  safeNow,
  requiredFenceText,
  normalizeReactionFence,
  budgetTargetFits,
  bindingParts,
  normalizeBinding,
};

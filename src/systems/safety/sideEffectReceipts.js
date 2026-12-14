'use strict';

// The checks of a side-effect ledger's receipt before it is opened: reading the provenance file against its saved
// SHA-256, the fields every receipt must bind, the external continuity witness it names, and, for a ledger opened from
// its coin database registration, the registered paths, the expected identity and the receipt that must match them.
// Split out of sideEffectLedger.js in 1.3.7.

const path = require('node:path');
const {
  FORMAT_VERSION,
  MAX_RECEIPT_BYTES,
  OWNER_PURPOSE_ID,
  PUBLIC_PURPOSES,
  RUNTIME_MODES,
  SAFE_TOKEN,
  SNOWFLAKE,
} = require('./sideEffectRules');
const {
  fail,
  failWithReason,
} = require('./sideEffectErrors');
const {
  digest,
  normalizePublicPurposeIdentity,
} = require('./sideEffectInputChecks');
const {
  assertLocalPaths,
  identity,
  lstat,
  parseJson,
  pathsFor,
  quarantineStampPathFor,
  readBoundedRegularFile,
} = require('./sideEffectFiles');

function readProvenance({ filePath, expectedReceiptSha256 }) {
  assertLocalPaths(filePath);
  if (!path.isAbsolute(String(filePath || '')) || !/^[a-f0-9]{64}$/u.test(expectedReceiptSha256 || '')) {
    fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'Ledger path and independently saved provenance SHA-256 are required.');
  }
  const locations = pathsFor(filePath);
  if (lstat(locations.retainedLockPath)) {
    fail('SIDE_EFFECT_LEDGER_QUARANTINED', 'Ledger was retained after a fault and requires manual review.');
  }
  const receiptRead = readBoundedRegularFile(locations.receiptPath, MAX_RECEIPT_BYTES);
  if (digest(receiptRead.bytes) !== expectedReceiptSha256) {
    fail('SIDE_EFFECT_PROVENANCE_MISMATCH', 'Ledger provenance differs from the trusted digest.');
  }
  return Object.freeze({
    locations,
    receipt: parseJson(receiptRead.bytes, 'SIDE_EFFECT_PROVENANCE_INVALID'),
  });
}

function validateCommonReceipt(receipt, locations, storeKind) {
  if (receipt?.formatVersion !== FORMAT_VERSION || receipt.state !== 'fresh' || receipt.storeKind !== storeKind ||
      !RUNTIME_MODES.includes(receipt.runtimeMode) || !SAFE_TOKEN.test(receipt.ledgerId || '') ||
      identity(receipt.ledger?.filePath || '') !== identity(locations.ledgerPath) ||
      identity(receipt.anchor?.filePath || '') !== identity(locations.anchorPath) ||
      !/^[a-f0-9]{64}$/u.test(receipt.anchor?.initialSha256 || '')) {
    fail('SIDE_EFFECT_PROVENANCE_INVALID', 'Ledger provenance does not bind this format and path.');
  }
}

// The external continuity witness named by a receipt: an absolute path in a directory of
// its own, with its real path and initial digest recorded. Its quarantine stamp blocks the
// open just like the marker beside the ledger.
function receiptContinuityWitness(receipt, locations, message) {
  const witnessPath = String(receipt.continuityWitness?.filePath || '');
  assertLocalPaths(witnessPath);
  if (!path.isAbsolute(witnessPath)) fail('SIDE_EFFECT_PROVENANCE_INVALID', message);
  const continuityWitness = Object.freeze({ filePath: path.resolve(witnessPath) });
  if (identity(receipt.continuityWitness?.realPath || '') !== identity(continuityWitness.filePath) ||
      !/^[a-f0-9]{64}$/u.test(receipt.continuityWitness?.initialSha256 || '') ||
      identity(path.dirname(continuityWitness.filePath)) === identity(path.dirname(locations.ledgerPath))) {
    fail('SIDE_EFFECT_PROVENANCE_INVALID', message);
  }
  if (lstat(quarantineStampPathFor(continuityWitness.filePath))) {
    fail('SIDE_EFFECT_LEDGER_QUARANTINED', 'Ledger was quarantined after a fault and requires manual review.');
  }
  return continuityWitness;
}

function normalizeRegisteredPaths(paths) {
  const resolved = {};
  for (const role of ['database', 'anchor', 'witness', 'receipt']) {
    const value = String(paths?.[role] || '');
    assertLocalPaths(value);
    if (!path.isAbsolute(value)) fail('SIDE_EFFECT_PATH_INVALID', `The registered ${role} path must be absolute.`);
    resolved[role] = path.resolve(value);
  }
  return Object.freeze(resolved);
}

function normalizeRegisteredExpectation(kind, expected) {
  const botId = String(expected?.botId || '');
  const ownerId = expected?.ownerId === undefined || expected?.ownerId === null ? null : String(expected.ownerId);
  const notBefore = expected?.notBefore === undefined || expected?.notBefore === null ? null : expected.notBefore;
  if (!SAFE_TOKEN.test(String(expected?.ledgerId || '')) || !SNOWFLAKE.test(botId) ||
      (kind === 'owner' ? !SNOWFLAKE.test(ownerId || '') || ownerId === botId : ownerId !== null) ||
      !RUNTIME_MODES.includes(expected?.runtimeMode) ||
      !Number.isSafeInteger(expected?.genesisMs) || expected.genesisMs < 0 ||
      !Number.isSafeInteger(expected?.cutoverMs) || expected.cutoverMs < 0) {
    fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'The registered ledger identity is incomplete.');
  }
  return Object.freeze({ ledgerId: expected.ledgerId, botId, ownerId, runtimeMode: expected.runtimeMode,
    genesisMs: expected.genesisMs, cutoverMs: expected.cutoverMs, notBefore });
}

// Compares a receipt with the registration that names it. Each identity field that
// differs is SIDE_EFFECT_IDENTITY_MISMATCH with a fixed reason (kind, ledger-id, purpose,
// bot, owner, runtime-mode, genesis, cutover); a receipt that does not have the expected
// shape or does not name the registered paths is SIDE_EFFECT_PROVENANCE_INVALID.
function validateRegisteredReceipt(receipt, { kind, purposeId, locations, witnessPath, expected }) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.formatVersion !== FORMAT_VERSION ||
      receipt.state !== 'fresh') {
    fail('SIDE_EFFECT_PROVENANCE_INVALID', 'Ledger provenance has an unexpected format.');
  }
  const mismatch = (reason) => failWithReason('SIDE_EFFECT_IDENTITY_MISMATCH',
    'Ledger provenance does not match its registration.', reason);
  if (receipt.storeKind !== kind || receipt.ledgerKind !== (kind === 'owner' ? 'owner-safety' : 'public-purpose')) {
    mismatch('kind');
  }
  if (receipt.ledgerId !== expected.ledgerId) mismatch('ledger-id');
  let cutoverMs;
  if (kind === 'owner') {
    if (receipt.purposeIdentity !== undefined || purposeId !== OWNER_PURPOSE_ID) mismatch('purpose');
    if (receipt.notificationIdentity?.botId !== expected.botId) mismatch('bot');
    if (receipt.notificationIdentity?.ownerId !== expected.ownerId) mismatch('owner');
    cutoverMs = 0;
  } else {
    if (receipt.notificationIdentity !== undefined) mismatch('owner');
    let fixedPurpose;
    try {
      fixedPurpose = normalizePublicPurposeIdentity(receipt.purposeIdentity);
    } catch {
      fail('SIDE_EFFECT_PROVENANCE_INVALID', 'Ledger provenance has no valid purpose identity.');
    }
    if (fixedPurpose.purposeId !== purposeId) mismatch('purpose');
    if (fixedPurpose.botId !== expected.botId) mismatch('bot');
    cutoverMs = fixedPurpose[PUBLIC_PURPOSES[purposeId].cutoverField];
  }
  if (receipt.runtimeMode !== expected.runtimeMode) mismatch('runtime-mode');
  if (receipt.initializedAtMs !== expected.genesisMs) mismatch('genesis');
  if (cutoverMs !== expected.cutoverMs) mismatch('cutover');
  validateCommonReceipt(receipt, locations, kind);
  if (identity(receipt.continuityWitness?.filePath || '') !== identity(witnessPath)) {
    fail('SIDE_EFFECT_PROVENANCE_INVALID', 'Ledger provenance does not name the registered witness.');
  }
  return kind === 'owner'
    ? Object.freeze({ ledgerKind: 'owner-safety',
      notificationIdentity: Object.freeze({ botId: expected.botId, ownerId: expected.ownerId }) })
    : Object.freeze({ ledgerKind: 'public-purpose', purposeIdentity: normalizePublicPurposeIdentity(receipt.purposeIdentity) });
}

module.exports = {
  readProvenance,
  validateCommonReceipt,
  receiptContinuityWitness,
  normalizeRegisteredPaths,
  normalizeRegisteredExpectation,
  validateRegisteredReceipt,
};

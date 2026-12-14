'use strict';

// The errors of the side-effect ledger facade: SideEffectLedgerError and the helpers that throw it, the translation of
// the ledger store's codes (LedgerStoreError) into the facade's own, the store rejections that leave a ledger usable,
// a path-free reason for logs, and the bridge that lets a test's fault injector see the store's steps under the
// facade's labels. Split out of sideEffectLedger.js in 1.3.7.

const {
  LedgerStoreError,
} = require('./ledgerFormat');
const {
  assertTestOnlyOption,
} = require('./ledgerInputChecks');

const STORE_CODE_MAP = Object.freeze({
  LEDGER_IN_USE: 'SIDE_EFFECT_LEDGER_IN_USE',
  LEDGER_PURPOSE_IN_USE: 'SIDE_EFFECT_LEDGER_IN_USE',
  LEDGER_ROLLBACK: 'SIDE_EFFECT_ROLLBACK_DETECTED',
  LEDGER_CAPACITY_EXCEEDED: 'SIDE_EFFECT_CAPACITY_EXCEEDED',
  LEDGER_PATH_LINKED: 'SIDE_EFFECT_FILE_INVALID',
  LEDGER_PATH_INVALID: 'SIDE_EFFECT_PATH_INVALID',
  LEDGER_PATH_REMOTE: 'SIDE_EFFECT_PATH_REMOTE',
  LEDGER_MISSING: 'SIDE_EFFECT_FILE_INVALID',
  LEDGER_EXISTS: 'SIDE_EFFECT_INITIALIZATION_CONFLICT',
  LEDGER_TEMP_PRESENT: 'SIDE_EFFECT_TEMP_PRESENT',
  LEDGER_CORRUPT: 'SIDE_EFFECT_FILE_CORRUPT',
  LEDGER_FORMAT_UNKNOWN: 'SIDE_EFFECT_FORMAT_UNKNOWN',
  LEDGER_FORMAT_OUTDATED: 'SIDE_EFFECT_FORMAT_OUTDATED',
  LEDGER_IDENTITY_MISMATCH: 'SIDE_EFFECT_CONTINUITY_INVALID',
  LEDGER_WITNESS_INVALID: 'SIDE_EFFECT_CONTINUITY_INVALID',
  LEDGER_BINDING_CONFLICT: 'SIDE_EFFECT_BINDING_CONFLICT',
  LEDGER_TRANSITION_REJECTED: 'SIDE_EFFECT_FENCE_REJECTED',
  LEDGER_SOURCE_TERMINAL: 'SIDE_EFFECT_SOURCE_TERMINAL',
  LEDGER_WRITE_FORBIDDEN: 'SIDE_EFFECT_WRITE_FORBIDDEN',
  LEDGER_CLOSED: 'SIDE_EFFECT_LEDGER_CLOSED',
  LEDGER_FAILED: 'SIDE_EFFECT_LEDGER_FAILED',
  LEDGER_CLOCK_INVALID: 'SIDE_EFFECT_CLOCK_INVALID',
  LEDGER_INPUT_INVALID: 'SIDE_EFFECT_BINDING_INVALID',
  LEDGER_PERSIST_FAILED: 'SIDE_EFFECT_PERSIST_FAILED',
});
// Store rejections that leave the ledger usable; anything else fails the handle closed.
const STORE_REJECTIONS = new Set([
  'LEDGER_BINDING_CONFLICT', 'LEDGER_TRANSITION_REJECTED', 'LEDGER_SOURCE_TERMINAL',
  'LEDGER_CAPACITY_EXCEEDED', 'LEDGER_INPUT_INVALID', 'LEDGER_WRITE_FORBIDDEN',
]);
const STORE_FAULT_LABELS = Object.freeze({
  begin: 'begin-dispatch',
  boot: 'recover-attempted',
  'put-reaction-fence': 'open-reaction-fence',
  decide: 'record-not-sent',
  create: 'create-ledger',
});

class SideEffectLedgerError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'SideEffectLedgerError';
    this.code = code;
  }
}

function fail(code, message, options) {
  throw new SideEffectLedgerError(code, message, options);
}

function mapLedgerError(error) {
  if (!(error instanceof LedgerStoreError)) return error;
  const role = String(error.detail?.role || '');
  const code = (error.code === 'LEDGER_PATH_LINKED' || error.code === 'LEDGER_PATH_INVALID') && role.endsWith('-directory')
    ? 'SIDE_EFFECT_PARENT_INVALID'
    : error.code === 'LEDGER_INPUT_INVALID' && error.detail?.reason === 'test-only-option'
      ? 'SIDE_EFFECT_CONFIGURATION_INVALID'
      : STORE_CODE_MAP[error.code] || 'SIDE_EFFECT_PERSIST_FAILED';
  const mapped = new SideEffectLedgerError(code, error.message, { cause: error });
  mapped.storeCode = error.code;
  mapped.retryable = error.retryable === true;
  // Fixed tokens and counters only (reason, role, step counts); never a path or an ID.
  if (error.detail !== undefined) mapped.storeDetail = error.detail;
  return mapped;
}

// An error carrying a fixed reason token, for mismatches found before the store opens.
function failWithReason(code, message, reason) {
  const error = new SideEffectLedgerError(code, message);
  error.detail = Object.freeze({ reason });
  throw error;
}

// A short, path-free reason for logs: the system error code when there is one (file system
// messages embed paths), otherwise the message reduced to safe characters.
function describeErrorCause(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (/^[A-Z][A-Z0-9_]{1,63}$/u.test(code)) return code;
  const message = String(error?.message || error?.name || '').replace(/[^A-Za-z0-9 ._-]/gu, '').trim();
  return message ? message.replace(/\s+/gu, '_').slice(0, 80) : 'unknown';
}

function withStoreErrors(work) {
  try {
    return work();
  } catch (error) {
    throw mapLedgerError(error);
  }
}

// Fault injection exists for tests only; outside the Node test runner it is refused
// before any ledger file is touched (store code LEDGER_INPUT_INVALID).
function normalizeFacadeFaultInjector(faultInjector) {
  if (faultInjector === null || faultInjector === undefined) return null;
  if (typeof faultInjector !== 'function') fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'faultInjector is invalid.');
  withStoreErrors(() => assertTestOnlyOption('faultInjector'));
  return faultInjector;
}

function storeFaultBridge(faultInjector) {
  if (!faultInjector) return null;
  return ({ label, phase }) => faultInjector({
    label: STORE_FAULT_LABELS[label] || label,
    phase: phase === 'before-witness-write' ? 'before-continuity-witness-write' : phase,
  });
}

module.exports = {
  STORE_CODE_MAP,
  STORE_REJECTIONS,
  STORE_FAULT_LABELS,
  SideEffectLedgerError,
  fail,
  mapLedgerError,
  failWithReason,
  describeErrorCause,
  withStoreErrors,
  normalizeFacadeFaultInjector,
  storeFaultBridge,
};

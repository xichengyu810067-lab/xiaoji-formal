'use strict';

// How the ledger store checks what it is given: tokens, text, times, counts and Discord IDs; absolute paths that are
// not remote (UNC and device paths, and network or FUSE file systems); the clock; the test-only options (no-fsync
// durability and fault injection, refused outside the Node test runner); and the logger. Split out of ledgerStore.js in
// 1.3.7.

const fs = require('node:fs');
const path = require('node:path');
const defaultLogger = require('../../utils/logger');
const {
  DURABILITY_FULL,
  DURABILITY_UNSAFE_NO_SYNC,
  TOKEN,
  SNOWFLAKE,
  CONTROL_CHARACTERS,
  REMOTE_PATH_PREFIX,
  REMOTE_FILE_SYSTEM_TYPES,
  storeError,
} = require('./ledgerFormat');

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function invalid(message, detail) {
  return storeError('LEDGER_INPUT_INVALID', message, detail ? { detail } : undefined);
}

function requireToken(value, name, maximum = 256) {
  const normalized = typeof value === 'string' ? value : '';
  if (!normalized || normalized.length > maximum || !TOKEN.test(normalized)) throw invalid(`${name} is invalid.`);
  return normalized;
}

function requireText(value, name, maximum) {
  const normalized = typeof value === 'string' ? value : '';
  if (!normalized || normalized.trim() !== normalized || normalized.length > maximum ||
      CONTROL_CHARACTERS.test(normalized)) {
    throw invalid(`${name} is invalid.`);
  }
  return normalized;
}

function requireTime(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${name} is invalid.`);
  return value;
}

function optionalTime(value, name) {
  if (value === undefined || value === null) return null;
  return requireTime(value, name);
}

function requireCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw invalid(`${name} is invalid.`);
  return value;
}

function requireSnowflake(value, name) {
  if (typeof value !== 'string' || !SNOWFLAKE.test(value)) throw invalid(`${name} is invalid.`);
  return value;
}

// True for a UNC or device path, including one that only becomes one after resolution:
// on Windows "/\server\share" and "\/server/share" resolve to "\\server\share". Pure
// string work; nothing is touched on disk.
function isRemotePath(value) {
  if (typeof value !== 'string') return false;
  if (REMOTE_PATH_PREFIX.test(value)) return true;
  return REMOTE_PATH_PREFIX.test(path.resolve(value));
}

function requireAbsolutePath(value, name) {
  if (isRemotePath(value)) {
    throw storeError('LEDGER_PATH_REMOTE', `${name} must be a local path.`,
      { detail: { role: name, reason: 'unc-prefix' } });
  }
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw storeError('LEDGER_PATH_INVALID', `${name} must be an absolute path.`, { detail: { role: name } });
  }
  return path.resolve(value);
}

const DEFAULT_LOCALITY_PROBE = Object.freeze({
  platform: process.platform,
  realpathNative: (value) => fs.realpathSync.native(value),
  statfs: (value) => fs.statfsSync(value),
});

// Why an existing directory is not local, or null. Windows: the native real path of a
// drive mapped to a network share is that share's UNC path. Linux: the file system type.
// Other platforms (macOS) are checked by prefix only, which is a best-effort guard.
function classifyPathLocality(directory, probe = DEFAULT_LOCALITY_PROBE) {
  if (typeof directory !== 'string' || isRemotePath(directory)) return 'unc-prefix';
  if (probe.platform === 'win32') {
    const real = String(probe.realpathNative(directory) || '');
    return REMOTE_PATH_PREFIX.test(real) ? 'network-drive' : null;
  }
  if (probe.platform === 'linux') {
    const type = Number(probe.statfs(directory)?.type) >>> 0;
    return REMOTE_FILE_SYSTEM_TYPES.has(type) ? `network-${REMOTE_FILE_SYSTEM_TYPES.get(type)}` : null;
  }
  return null;
}

function assertLocalDirectory(directory, role) {
  let reason;
  try {
    reason = classifyPathLocality(directory);
  } catch (error) {
    throw storeError('LEDGER_PATH_INVALID', 'A ledger directory cannot be classified.', { cause: error, detail: { role } });
  }
  if (reason) {
    throw storeError('LEDGER_PATH_REMOTE', 'A ledger directory is not on a local file system.', { detail: { role, reason } });
  }
}

function safeNow(now) {
  const value = Number(now());
  if (!Number.isSafeInteger(value) || value < 0) throw storeError('LEDGER_CLOCK_INVALID', 'Ledger clock is invalid.');
  return value;
}

function testRunnerActive() {
  return typeof process.env.NODE_TEST_CONTEXT === 'string' && process.env.NODE_TEST_CONTEXT.length > 0;
}

// Test-only options (no-fsync durability, fault injection) are refused unless the Node
// test runner started this process, so production configuration cannot enable them.
function assertTestOnlyOption(name) {
  if (!testRunnerActive()) {
    throw invalid(`${name} is accepted only inside the Node test runner.`, { reason: 'test-only-option', option: name });
  }
}

function normalizeDurability(value) {
  if (value === undefined || value === DURABILITY_FULL) return DURABILITY_FULL;
  if (value !== DURABILITY_UNSAFE_NO_SYNC) throw invalid('durability is invalid.');
  assertTestOnlyOption('durability');
  return DURABILITY_UNSAFE_NO_SYNC;
}

function normalizeFaultInjector(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'function') throw invalid('faultInjector is invalid.');
  assertTestOnlyOption('faultInjector');
  return value;
}

function normalizeLogger(value) {
  if (value === undefined || value === null) return defaultLogger;
  if (typeof value !== 'object' || typeof value.warn !== 'function' || typeof value.error !== 'function') {
    throw invalid('logger is invalid.');
  }
  return value;
}

module.exports = {
  invalid,
  requireToken,
  requireText,
  requireTime,
  optionalTime,
  requireCount,
  requireSnowflake,
  isRemotePath,
  requireAbsolutePath,
  classifyPathLocality,
  assertLocalDirectory,
  safeNow,
  assertTestOnlyOption,
  normalizeDurability,
  normalizeFaultInjector,
  normalizeLogger,
};

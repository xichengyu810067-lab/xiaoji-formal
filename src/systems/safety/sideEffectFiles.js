'use strict';

// The file helpers of the side-effect ledger facade: path identity, the legacy file layout around the SQLite database,
// lstat that treats a missing file as null, bounded reads of regular control files, JSON parsing, new durable files,
// the refusal of remote paths, and the quarantine stamp path beside a witness. Split out of sideEffectLedger.js in 1.3.7.

const fs = require('node:fs');
const path = require('node:path');
const {
  fsyncDirectory,
  storeLocations,
} = require('./ledgerFiles');
const {
  isRemotePath,
} = require('./ledgerInputChecks');
const {
  QUARANTINE_STAMP_SUFFIX,
} = require('./sideEffectRules');
const {
  fail,
} = require('./sideEffectErrors');

function identity(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Legacy-compatible file layout. The ledger path itself is now the SQLite database;
// "anchorPath" names the internal two-slot witness kept beside it.
function pathsFor(filePath) {
  const resolved = path.resolve(filePath);
  const store = storeLocations(resolved);
  const retainedLockPath = `${resolved}.retained.lock`;
  return Object.freeze({
    ledgerPath: resolved,
    walPath: store.walPath,
    shmPath: store.shmPath,
    journalPath: store.journalPath,
    anchorPath: `${resolved}.witness`,
    receiptPath: `${resolved}.provenance.json`,
    retainedLockPath,
    // Legacy name: only an explicit close({ retainLock: true }) ever creates this file.
    lockPath: retainedLockPath,
  });
}

function lstat(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('SIDE_EFFECT_PATH_UNREADABLE', 'A ledger path cannot be inspected.', { cause: error });
  }
}

function readBoundedRegularFile(filePath, maximum) {
  const stat = lstat(filePath);
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0 || stat.size > maximum ||
      identity(fs.realpathSync(filePath)) !== identity(filePath)) {
    fail('SIDE_EFFECT_FILE_INVALID', 'A ledger control file is missing, linked, or outside its size limit.');
  }
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    fail('SIDE_EFFECT_FILE_UNREADABLE', 'A ledger control file cannot be read.', { cause: error });
  }
  if (bytes.length !== stat.size) fail('SIDE_EFFECT_FILE_DRIFT', 'A ledger control file changed while being read.');
  return { bytes, stat };
}

function parseJson(bytes, code = 'SIDE_EFFECT_FILE_CORRUPT') {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    fail(code, 'A ledger control file is not valid JSON.', { cause: error });
  }
}

function writeNewDurableFile(filePath, bytes) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, 'wx', 0o600);
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  fsyncDirectory(path.dirname(filePath));
}

// UNC and device paths, including mixed-separator forms that only become one after
// resolution, are refused before any file is touched: their locks and fsync cannot be
// trusted.
function assertLocalPaths(...values) {
  for (const value of values) {
    if (typeof value === 'string' && isRemotePath(value)) fail('SIDE_EFFECT_PATH_REMOTE', 'Ledger paths must be local.');
  }
}

// The quarantine stamp kept beside a ledger's external continuity witness.
function quarantineStampPathFor(witnessPath) {
  return `${path.resolve(witnessPath)}${QUARANTINE_STAMP_SUFFIX}`;
}

module.exports = {
  identity,
  pathsFor,
  lstat,
  readBoundedRegularFile,
  parseJson,
  writeNewDurableFile,
  assertLocalPaths,
  quarantineStampPathFor,
};

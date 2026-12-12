'use strict';

// The files of a ledger on disk: the databases this process holds open (OPEN_DATABASES), real directories and regular
// files with no symbolic links, junctions or hard links in the path, file identity, fsync of a directory, rename with
// retry, where a store's files are (storeLocations) and its witness paths, and the check of the 100-byte SQLite header
// before SQLite touches the file. Split out of ledgerStore.js in 1.3.7.

const fs = require('node:fs');
const path = require('node:path');
const {
  SCHEMA_VERSION,
  OLDEST_KNOWN_SCHEMA_VERSION,
  APPLICATION_ID,
  SQLITE_HEADER_MAGIC,
  storeError,
} = require('./ledgerFormat');
const { invalid, requireAbsolutePath, assertLocalDirectory } = require('./ledgerInputChecks');

// Databases this process holds open, keyed by exact file identity, with the store that holds
// each one (null only while LedgerStore.open runs). A second open is refused before any
// descriptor is touched: on POSIX, closing any descriptor of a file drops every advisory lock
// this process holds on it, including SQLite's. For the same reason a backup running in this
// process takes its copy through the holding store (snapshotOpenLedger), never from the file.
const OPEN_DATABASES = new Map();

// ---------------------------------------------------------------------------
// Path safety: no symbolic links, junctions, or hard links anywhere in the chain
// ---------------------------------------------------------------------------

function pathIdentity(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function lstatOrNull(filePath, role, options) {
  try {
    return fs.lstatSync(filePath, options);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw storeError('LEDGER_PATH_INVALID', 'A ledger path cannot be inspected.', { cause: error, detail: { role } });
  }
}

function realPathIdentity(filePath, role) {
  try {
    return pathIdentity(fs.realpathSync(filePath));
  } catch (error) {
    throw storeError('LEDGER_PATH_INVALID', 'A ledger path cannot be resolved.', { cause: error, detail: { role } });
  }
}

// Node reports Windows junctions as symbolic links through lstat, and realpath resolves
// both, so comparing the real path with the requested path rejects any link in the chain.
function assertRealDirectory(directory, role) {
  const stat = lstatOrNull(directory, role);
  if (!stat) throw storeError('LEDGER_PATH_INVALID', 'A ledger directory is missing.', { detail: { role } });
  if (stat.isSymbolicLink()) {
    throw storeError('LEDGER_PATH_LINKED', 'A ledger directory is a junction or symbolic link.', { detail: { role } });
  }
  if (!stat.isDirectory()) throw storeError('LEDGER_PATH_INVALID', 'A ledger directory is not a directory.', { detail: { role } });
  if (realPathIdentity(directory, role) !== pathIdentity(directory)) {
    throw storeError('LEDGER_PATH_LINKED', 'A ledger directory crosses a junction or symbolic link.', { detail: { role } });
  }
  assertLocalDirectory(directory, role);
}

function assertRegularFile(filePath, { role, required = true, exactSize } = {}) {
  const stat = lstatOrNull(filePath, role);
  if (!stat) {
    if (required) throw storeError('LEDGER_MISSING', 'A required ledger file is missing.', { detail: { role } });
    return null;
  }
  if (stat.isSymbolicLink()) {
    throw storeError('LEDGER_PATH_LINKED', 'A ledger file is a junction or symbolic link.', { detail: { role } });
  }
  if (!stat.isFile()) throw storeError('LEDGER_PATH_INVALID', 'A ledger file is not a regular file.', { detail: { role } });
  if (stat.nlink !== 1) throw storeError('LEDGER_PATH_LINKED', 'A ledger file has additional hard links.', { detail: { role } });
  if (realPathIdentity(filePath, role) !== pathIdentity(filePath)) {
    throw storeError('LEDGER_PATH_LINKED', 'A ledger file resolves through a link.', { detail: { role } });
  }
  if (exactSize !== undefined && stat.size !== exactSize) {
    throw storeError('LEDGER_WITNESS_INVALID', 'A ledger witness has an unexpected size.', { detail: { role } });
  }
  return stat;
}

function assertAbsent(filePath, role) {
  if (lstatOrNull(filePath, role)) {
    throw storeError('LEDGER_EXISTS', 'A ledger target already exists.', { detail: { role } });
  }
}

// Exact identity (BigInt device and file index): JavaScript numbers lose precision on
// large Windows file indexes, which would let two files share one key.
function fileRegistryKey(filePath) {
  const stat = lstatOrNull(filePath, 'database', { bigint: true });
  if (!stat) throw storeError('LEDGER_MISSING', 'A required ledger file is missing.', { detail: { role: 'database' } });
  return `${stat.dev}:${stat.ino}`;
}

function fsyncDirectory(directory) {
  // Windows cannot open a directory for flushing; NTFS journals the metadata itself.
  if (process.platform === 'win32') return;
  const descriptor = fs.openSync(directory, 'r');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

// On Windows a scanner or indexer may hold a just-written file for a moment, so a rename
// refused with EPERM, EBUSY, or EACCES is retried a few times without blocking the event
// loop. Elsewhere those codes are real permission errors and fail at once. The target
// must not exist: callers check that first, because Windows renames replace targets.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function renameWithRetry(from, to, {
  attempts = 8,
  delayMs = 25,
  platform = process.platform,
  rename = fs.renameSync,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let delay = delayMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(from, to);
      return attempt;
    } catch (error) {
      if (platform !== 'win32' || !RENAME_RETRY_CODES.has(error?.code) || attempt >= attempts) throw error;
      await sleep(delay);
      delay = Math.min(delay * 2, 1_000);
    }
  }
}

function storeLocations(filePath) {
  const databasePath = requireAbsolutePath(filePath, 'database');
  return Object.freeze({
    databasePath,
    walPath: `${databasePath}-wal`,
    shmPath: `${databasePath}-shm`,
    journalPath: `${databasePath}-journal`,
  });
}

function normalizeWitnessPaths(value, locations) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    throw invalid('At least one witness path is required.');
  }
  const witnessPaths = value.map((item) => requireAbsolutePath(item, 'witness'));
  const identities = new Set([locations.databasePath, locations.walPath, locations.shmPath, locations.journalPath]
    .map(pathIdentity));
  for (const witnessPath of witnessPaths) {
    const identity = pathIdentity(witnessPath);
    if (identities.has(identity)) throw invalid('Witness paths must be distinct from each other and the database.');
    identities.add(identity);
  }
  return Object.freeze(witnessPaths);
}

// Reads only the 100-byte SQLite header, before SQLite touches the file, so a foreign or
// empty file is refused without being converted to WAL or otherwise modified.
function inspectDatabaseHeader(databasePath) {
  const header = Buffer.alloc(100);
  let bytesRead = 0;
  let descriptor;
  try {
    descriptor = fs.openSync(databasePath, 'r');
    bytesRead = fs.readSync(descriptor, header, 0, header.length, 0);
  } catch (error) {
    throw storeError('LEDGER_PATH_INVALID', 'The ledger database header cannot be read.',
      { cause: error, detail: { role: 'database' } });
  } finally {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
  }
  if (bytesRead < header.length || !header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
    throw storeError('LEDGER_CORRUPT', 'The ledger file is empty or is not a SQLite database.');
  }
  if (header[18] !== 2 || header[19] !== 2 || header.readUInt32BE(68) !== APPLICATION_ID) {
    throw storeError('LEDGER_FORMAT_UNKNOWN', 'The file is not a format-2 side-effect ledger.');
  }
  const schemaVersion = header.readUInt32BE(60);
  if (schemaVersion !== SCHEMA_VERSION) throw schemaVersionError(schemaVersion);
}

// An older known revision is reported as outdated (no migration exists; recreate it),
// anything else as unknown. Neither is treated as corruption.
function schemaVersionError(found) {
  const detail = { found, expected: SCHEMA_VERSION };
  if (Number.isSafeInteger(found) && found >= OLDEST_KNOWN_SCHEMA_VERSION && found < SCHEMA_VERSION) {
    return storeError('LEDGER_FORMAT_OUTDATED',
      `The ledger uses schema revision ${found}; this build requires revision ${SCHEMA_VERSION}.`, { detail });
  }
  return storeError('LEDGER_FORMAT_UNKNOWN', 'The ledger schema revision is not supported.', { detail });
}

module.exports = {
  OPEN_DATABASES,
  pathIdentity,
  lstatOrNull,
  assertRealDirectory,
  assertRegularFile,
  assertAbsent,
  fileRegistryKey,
  fsyncDirectory,
  renameWithRetry,
  storeLocations,
  normalizeWitnessPaths,
  inspectDatabaseHeader,
  schemaVersionError,
};

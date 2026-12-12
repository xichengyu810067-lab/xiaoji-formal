'use strict';

// inspectLedgerStore, the read-only inspection for operators (scripts/safety-ledger.js status), with the two helpers
// only it uses (describeWitness and deepFreeze). Nothing here boots, recovers, prunes or writes a witness. Split out of
// ledgerStore.js in 1.3.7.

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { SQLITE_BUSY, SQLITE_LOCKED } = require('./ledgerFormat');
const { invalid, requireAbsolutePath } = require('./ledgerInputChecks');
const {
  OPEN_DATABASES,
  lstatOrNull,
  assertRealDirectory,
  assertRegularFile,
  fileRegistryKey,
  storeLocations,
  inspectDatabaseHeader,
} = require('./ledgerFiles');
const { witnessIdentityDigest, inspectWitnessFile, assertWitnessContinuity } = require('./ledgerWitness');
const {
  sqlitePrimaryCode,
  sqliteFailure,
  verifySchema,
  readIdentityRow,
  assertRegistrationContinuity,
  normalizeNotBefore,
  rowToOperation,
} = require('./ledgerDatabase');

// An action name counted by the inspection (rows.byAction); any other is left out.
const INSPECTION_ACTION = /^[a-z][a-z0-9.-]{0,63}$/u;
const INSPECTION_SQL = Object.freeze({
  operations: 'SELECT * FROM operations ORDER BY rowid',
  fences: 'SELECT COUNT(*) AS count FROM reaction_fences',
  watermarks: 'SELECT COUNT(*) AS count FROM watermarks',
});

// Read-only inspection for operators (scripts/safety-ledger.js status). Nothing is booted,
// recovered, pruned, or resynchronized, and no witness is written. The checks are: the
// 100-byte header (before SQLite touches the file), the exclusive lock, the schema
// (including sqlite_* objects), PRAGMA integrity_check, every operation row's digests,
// the identity row, each witness's two slots and its continuity with the database, and
// optionally the registration's last recorded state (notBefore). rows.byAction counts the
// operations whose row verifies by their binding's action and state (safety-ledger status reads
// the Owner DM channel preparation from it).
//
// The connection is opened read-write so a WAL left by a crash can be replayed, takes the
// exclusive lock with an empty write transaction, and then switches to query_only. A
// ledger held by another process is reported as inUse 'locked' and nothing else is read;
// one held by this process is reported as inUse 'same-process' without opening any
// descriptor. Limitation: closing checkpoints a replayed WAL into the database file. That
// is a physical write; the logical content does not change.
//
// Findings never throw; only invalid arguments do.
function inspectLedgerStore(options = {}) {
  const locations = storeLocations(options.filePath);
  const witnessPaths = options.witnessPaths === undefined ? [] : options.witnessPaths;
  if (!Array.isArray(witnessPaths) || witnessPaths.length > 4) throw invalid('witnessPaths is invalid.');
  const witnessTargets = witnessPaths.map((item) => requireAbsolutePath(item, 'witness'));
  const notBefore = normalizeNotBefore(options.notBefore);
  const presence = (filePath, role) => Boolean(lstatOrNull(filePath, role));
  const report = {
    database: {
      present: presence(locations.databasePath, 'database'),
      walPresent: presence(locations.walPath, 'wal'),
      shmPresent: presence(locations.shmPath, 'shm'),
      journalPresent: presence(locations.journalPath, 'journal'),
    },
    inUse: null,
    header: null,
    schema: null,
    integrity: null,
    identity: null,
    rows: null,
    neverUsed: null,
    neverOpened: null,
    registration: null,
    witnesses: [],
    problems: [],
  };
  const finish = () => {
    if (!report.witnesses.length) {
      report.witnesses = witnessTargets.map((filePath) => describeWitness(filePath, null, null));
    }
    for (const witness of report.witnesses) {
      if (witness.problem) report.problems.push(`witness-${witness.problem}`);
      else if (witness.continuity && witness.continuity !== 'ok') report.problems.push(`witness-${witness.continuity}`);
    }
    return deepFreeze(report);
  };
  if (!report.database.present) {
    report.problems.push('database-missing');
    return finish();
  }
  try {
    assertRealDirectory(path.dirname(locations.databasePath), 'database-directory');
    assertRegularFile(locations.databasePath, { role: 'database' });
  } catch (error) {
    report.problems.push(String(error?.code || 'LEDGER_PATH_INVALID').toLowerCase().replace(/_/gu, '-'));
    return finish();
  }
  if (OPEN_DATABASES.has(fileRegistryKey(locations.databasePath))) {
    report.inUse = 'same-process';
    report.problems.push('in-use');
    return finish();
  }
  try {
    inspectDatabaseHeader(locations.databasePath);
    report.header = 'ok';
  } catch (error) {
    report.header = error?.code || 'LEDGER_CORRUPT';
    report.problems.push('header');
    return finish();
  }
  const url = pathToFileURL(locations.databasePath);
  url.searchParams.set('mode', 'rw');
  let db;
  try {
    db = new DatabaseSync(url, { timeout: 0, enableDoubleQuotedStringLiterals: false, allowExtension: false,
      defensive: true });
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('COMMIT');
    } catch (error) {
      const primary = sqlitePrimaryCode(error);
      if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) {
        report.inUse = 'locked';
        report.problems.push('in-use');
        return finish();
      }
      throw error;
    }
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA trusted_schema = OFF');
    db.exec('PRAGMA cell_size_check = ON');
    try {
      verifySchema(db);
      report.schema = 'ok';
    } catch (error) {
      report.schema = error?.code || 'LEDGER_CORRUPT';
      report.problems.push('schema');
    }
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check);
    report.integrity = integrity.length === 1 && integrity[0] === 'ok' ? 'ok' : 'failed';
    if (report.integrity !== 'ok') report.problems.push('integrity');
    let identity = null;
    try {
      identity = readIdentityRow(db);
      report.identity = identity;
    } catch {
      report.problems.push('identity');
    }
    if (report.schema === 'ok') {
      const rows = { operations: 0, digestFailures: 0, byState: {}, byAction: {}, fences: 0, watermarks: 0 };
      for (const row of db.prepare(INSPECTION_SQL.operations).iterate()) {
        rows.operations += 1;
        rows.byState[row.state] = (rows.byState[row.state] || 0) + 1;
        let operation;
        try { operation = rowToOperation(row); } catch { rows.digestFailures += 1; continue; }
        const action = operation.binding.action;
        if (typeof action === 'string' && INSPECTION_ACTION.test(action)) {
          const states = Object.hasOwn(rows.byAction, action) ? rows.byAction[action] : (rows.byAction[action] = {});
          states[row.state] = (states[row.state] || 0) + 1;
        }
      }
      rows.fences = Number(db.prepare(INSPECTION_SQL.fences).get().count);
      rows.watermarks = Number(db.prepare(INSPECTION_SQL.watermarks).get().count);
      report.rows = rows;
      if (rows.digestFailures) report.problems.push('row-digest');
      if (identity) {
        report.neverOpened = identity.bootEpoch === 0;
        report.neverUsed = identity.beginSeq === 0 && rows.operations === 0 && rows.fences === 0;
      }
    }
    if (identity) {
      const digest = witnessIdentityDigest(identity);
      report.witnesses = witnessTargets.map((filePath) => describeWitness(filePath, digest, identity));
      if (notBefore) {
        try {
          assertRegistrationContinuity(identity, notBefore);
          report.registration = 'ok';
        } catch (error) {
          report.registration = error.detail?.reason || 'rollback';
          report.problems.push(report.registration);
        }
      }
    }
  } catch (error) {
    const failure = sqliteFailure(error, 'The ledger could not be inspected.');
    report.problems.push(String(failure.code).toLowerCase().replace(/_/gu, '-'));
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
  return finish();
}

function describeWitness(filePath, identityDigest, identity) {
  let inspected;
  try {
    inspected = inspectWitnessFile(filePath, { identityDigest });
  } catch {
    return Object.freeze({ filePath, present: null, problem: 'uninspectable', tornSlots: Object.freeze([]),
      state: null, continuity: null });
  }
  let continuity = null;
  if (identity && !inspected.problem) {
    try {
      assertWitnessContinuity(identity, inspected.state);
      continuity = 'ok';
    } catch (error) {
      continuity = error.detail?.reason || 'rollback';
    }
  }
  return Object.freeze({ filePath, present: inspected.present, problem: inspected.problem,
    tornSlots: inspected.tornSlots, state: inspected.state, continuity });
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

module.exports = {
  inspectLedgerStore,
};

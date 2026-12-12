'use strict';

// The SQLite connection of a ledger: SQLite failures turned into ledger errors, opening the database (exclusive lock,
// WAL, full sync), the schema check, the identity row, the checks of a caller's expected identity and last recorded
// state, the row mappers, the prepared statements, and the checks of an operation's input and result. Split out of
// ledgerStore.js in 1.3.7.

const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const {
  STORE_FORMAT,
  SCHEMA_VERSION,
  APPLICATION_ID,
  LEDGER_KINDS,
  RUNTIME_MODES,
  MAX_BINDING_JSON_BYTES,
  MAX_RESULT_JSON_BYTES,
  DURABILITY_FULL,
  SQLITE_CORRUPT,
  SQLITE_BUSY,
  SQLITE_LOCKED,
  SQLITE_CANTOPEN,
  SQLITE_NOTADB,
  TOKEN,
  SNOWFLAKE,
  HEX64,
  LedgerStoreError,
  storeError,
  sha256Hex,
  normalizeSql,
  SCHEMA,
  AUTOMATIC_INDEXES,
} = require('./ledgerFormat');
const {
  invalid,
  requireToken,
  requireText,
  requireTime,
  optionalTime,
  requireCount,
  requireSnowflake,
} = require('./ledgerInputChecks');
const { schemaVersionError } = require('./ledgerFiles');

// ---------------------------------------------------------------------------
// SQLite connection
// ---------------------------------------------------------------------------

function sqlitePrimaryCode(error) {
  return Number(error?.errcode) & 0xff;
}

function sqliteFailure(error, fallbackMessage) {
  if (error instanceof LedgerStoreError) return error;
  const primary = sqlitePrimaryCode(error);
  if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) {
    // reason 'locked': another process (or connection) holds SQLite's lock. Only this
    // case is worth retrying; 'same-process' (a second open in this process) never is.
    return storeError('LEDGER_IN_USE', 'Another process or connection holds this ledger.',
      { retryable: true, cause: error, detail: { reason: 'locked' } });
  }
  if (primary === SQLITE_NOTADB || primary === SQLITE_CORRUPT) {
    return storeError('LEDGER_CORRUPT', 'The ledger file is not a valid ledger database.', { cause: error });
  }
  if (primary === SQLITE_CANTOPEN) {
    return storeError('LEDGER_MISSING', 'The ledger database cannot be opened.', { cause: error });
  }
  return storeError('LEDGER_PERSIST_FAILED', fallbackMessage, { cause: error });
}

function openDatabase(databasePath, { create, durability }) {
  const url = pathToFileURL(databasePath);
  url.searchParams.set('mode', create ? 'rwc' : 'rw');
  let db;
  try {
    // defensive=true (SQLITE_DBCONFIG_DEFENSIVE) refuses writable_schema and similar
    // schema-corrupting statements on this connection.
    db = new DatabaseSync(url, {
      timeout: 0,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
      defensive: true,
    });
  } catch (error) {
    throw sqliteFailure(error, 'The ledger database cannot be opened.');
  }
  try {
    if (create && process.platform !== 'win32') fs.chmodSync(databasePath, 0o600);
    // EXCLUSIVE must precede the first WAL access so no shared-memory index is created.
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    const journal = db.prepare('PRAGMA journal_mode = WAL').get();
    if (String(journal?.journal_mode || '').toLowerCase() !== 'wal') {
      throw storeError('LEDGER_PERSIST_FAILED', 'WAL journaling is unavailable for the ledger.');
    }
    const syncLevel = durability === DURABILITY_FULL ? 2 : 0;
    db.exec(`PRAGMA synchronous = ${syncLevel === 2 ? 'FULL' : 'OFF'}`);
    if (Number(db.prepare('PRAGMA synchronous').get()?.synchronous) !== syncLevel) {
      throw storeError('LEDGER_PERSIST_FAILED', 'The ledger synchronous level could not be fixed.');
    }
    // REPLACE conflict handling deletes rows; with recursive triggers on, those deletes
    // fire the DELETE guards as well.
    db.exec('PRAGMA recursive_triggers = ON');
    db.exec('PRAGMA fullfsync = ON');
    db.exec('PRAGMA checkpoint_fullfsync = ON');
    db.exec('PRAGMA trusted_schema = OFF');
    db.exec('PRAGMA cell_size_check = ON');
    // Take the write lock now; in EXCLUSIVE mode it is held until the connection closes.
    db.exec('BEGIN IMMEDIATE');
    db.exec('COMMIT');
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw sqliteFailure(error, 'The ledger database could not be prepared.');
  }
}

// Every row of sqlite_schema must be expected: the declared objects plus the three
// automatic primary-key indexes. Any other object, including sqlite_* tables such as
// sqlite_stat1, is refused.
function verifySchema(db) {
  const applicationId = Number(db.prepare('PRAGMA application_id').get()?.application_id);
  const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (applicationId !== APPLICATION_ID) {
    throw storeError('LEDGER_FORMAT_UNKNOWN', 'The ledger database format is not supported.');
  }
  if (userVersion !== SCHEMA_VERSION) throw schemaVersionError(userVersion);
  const byName = (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const actual = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema').all().sort(byName);
  const expected = [...SCHEMA, ...AUTOMATIC_INDEXES].sort(byName);
  if (actual.length !== expected.length || actual.some((row, index) => row.type !== expected[index].type ||
      row.name !== expected[index].name || row.tbl_name !== expected[index].tableName ||
      (expected[index].sql === null ? row.sql !== null : normalizeSql(row.sql) !== normalizeSql(expected[index].sql)))) {
    throw storeError('LEDGER_CORRUPT', 'The ledger schema differs from format 2.');
  }
}

function readIdentityRow(db) {
  const rows = db.prepare('SELECT * FROM identity').all();
  if (rows.length !== 1) throw storeError('LEDGER_CORRUPT', 'The ledger identity row is missing.');
  const row = rows[0];
  const valid = row.singleton === 1 && typeof row.ledger_id === 'string' && TOKEN.test(row.ledger_id) &&
    row.ledger_id.length <= 128 && LEDGER_KINDS.includes(row.kind) && row.format === STORE_FORMAT &&
    SNOWFLAKE.test(row.bot_id || '') && (row.owner_id === null || SNOWFLAKE.test(row.owner_id)) &&
    (row.kind !== 'owner' || row.owner_id !== null) && RUNTIME_MODES.includes(row.runtime_mode) &&
    ['genesis_ms', 'cutover_ms', 'boot_epoch', 'begin_seq', 'high_water_ms']
      .every((name) => Number.isSafeInteger(row[name]) && row[name] >= 0) &&
    HEX64.test(row.chain_head || '') && HEX64.test(row.chain_prev || '');
  if (!valid) throw storeError('LEDGER_CORRUPT', 'The ledger identity row is invalid.');
  return Object.freeze({
    ledgerId: row.ledger_id,
    kind: row.kind,
    format: row.format,
    botId: row.bot_id,
    ownerId: row.owner_id,
    runtimeMode: row.runtime_mode,
    genesisMs: row.genesis_ms,
    cutoverMs: row.cutover_ms,
    bootEpoch: row.boot_epoch,
    beginSeq: row.begin_seq,
    highWaterMs: row.high_water_ms,
    chainHead: row.chain_head,
    chainPrev: row.chain_prev,
  });
}

// detail.reason names the first field that differs (kind, ledger-id, bot, owner,
// runtime-mode, cutover, genesis); it is a fixed token, never a value.
function assertExpectedIdentity(identity, kind, expected) {
  const mismatch = (field, reason) => storeError('LEDGER_IDENTITY_MISMATCH', `The ledger ${field} does not match.`,
    { detail: { reason } });
  if (identity.kind !== kind) throw mismatch('kind', 'kind');
  if (expected.ledgerId !== undefined && identity.ledgerId !== expected.ledgerId) throw mismatch('ledger ID', 'ledger-id');
  if (identity.botId !== expected.botId) throw mismatch('bot ID', 'bot');
  if (kind === 'owner' || expected.ownerId !== undefined) {
    if (identity.ownerId !== (expected.ownerId ?? null)) throw mismatch('Owner ID', 'owner');
  }
  if (identity.runtimeMode !== expected.runtimeMode) throw mismatch('runtime mode', 'runtime-mode');
  if (expected.cutoverMs !== undefined && identity.cutoverMs !== expected.cutoverMs) throw mismatch('cutover', 'cutover');
  if (expected.genesisMs !== undefined && identity.genesisMs !== expected.genesisMs) throw mismatch('genesis', 'genesis');
}

// expected.notBefore is the last state recorded outside the ledger (the coin database
// registration's lastSeen). That record may lag the ledger by any number of steps, but it
// can never be ahead of it: a database behind it, or at the same counters on another
// chain, was restored or replaced together with its witnesses.
function assertRegistrationContinuity(identity, notBefore) {
  let reason = null;
  if (identity.bootEpoch < notBefore.bootEpoch || identity.beginSeq < notBefore.beginSeq) {
    reason = 'registration-ahead';
  } else if (identity.bootEpoch === notBefore.bootEpoch && identity.beginSeq === notBefore.beginSeq &&
      identity.chainHead !== notBefore.chainHead) {
    reason = 'registration-fork';
  }
  if (reason) {
    throw storeError('LEDGER_ROLLBACK', 'The ledger is older than its registration records.', {
      detail: {
        reason,
        database: { bootEpoch: identity.bootEpoch, beginSeq: identity.beginSeq },
        registration: { bootEpoch: notBefore.bootEpoch, beginSeq: notBefore.beginSeq },
      },
    });
  }
}

function requireCounter(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${name} is invalid.`);
  return value;
}

function normalizeNotBefore(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid('expected.notBefore is invalid.');
  return Object.freeze({
    bootEpoch: requireCounter(value.bootEpoch, 'expected.notBefore.bootEpoch'),
    beginSeq: requireCounter(value.beginSeq, 'expected.notBefore.beginSeq'),
    chainHead: HEX64.test(value.chainHead || '') ? value.chainHead
      : (() => { throw invalid('expected.notBefore.chainHead is invalid.'); })(),
  });
}

function normalizeExpected(value, kind) {
  const expected = value || {};
  return Object.freeze({
    ledgerId: expected.ledgerId === undefined ? undefined : requireToken(expected.ledgerId, 'expected.ledgerId', 128),
    botId: requireSnowflake(expected.botId, 'expected.botId'),
    ownerId: kind === 'owner'
      ? requireSnowflake(expected.ownerId, 'expected.ownerId')
      : expected.ownerId === undefined || expected.ownerId === null
        ? expected.ownerId
        : requireSnowflake(expected.ownerId, 'expected.ownerId'),
    runtimeMode: RUNTIME_MODES.includes(expected.runtimeMode) ? expected.runtimeMode
      : (() => { throw invalid('expected.runtimeMode is invalid.'); })(),
    cutoverMs: expected.cutoverMs === undefined ? undefined : requireTime(expected.cutoverMs, 'expected.cutoverMs'),
    genesisMs: expected.genesisMs === undefined ? undefined : requireTime(expected.genesisMs, 'expected.genesisMs'),
    notBefore: normalizeNotBefore(expected.notBefore),
  });
}

function rowToOperation(row) {
  if (!row) return null;
  const corrupt = () => storeError('LEDGER_CORRUPT', 'A ledger operation row failed its integrity check.');
  if (typeof row.binding_json !== 'string' || sha256Hex(row.binding_json) !== row.binding_digest) throw corrupt();
  let binding;
  try { binding = JSON.parse(row.binding_json); } catch { throw corrupt(); }
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw corrupt();
  let result = null;
  if (row.result_json !== null) {
    if (typeof row.result_json !== 'string' || sha256Hex(row.result_json) !== row.result_digest) throw corrupt();
    try { result = JSON.parse(row.result_json); } catch { throw corrupt(); }
  }
  return Object.freeze({
    purposeId: row.purpose_id,
    operationId: row.operation_id,
    sourceKey: row.source_key,
    sourceTimeMs: row.source_time_ms,
    bindingDigest: row.binding_digest,
    bindingBytes: Buffer.byteLength(row.binding_json),
    binding,
    state: row.state,
    generation: row.generation,
    target: row.target,
    mergeKey: row.merge_key,
    mergeWindowUntilMs: row.merge_window_until_ms,
    budgetCharged: row.budget_charged === 1,
    budgetReservedAtMs: row.budget_reserved_at_ms,
    bootEpoch: row.boot_epoch,
    beginSeq: row.begin_seq,
    claimedAtMs: row.claimed_at_ms,
    attemptedAtMs: row.attempted_at_ms,
    finishedAtMs: row.finished_at_ms,
    resultCode: row.result_code,
    result,
    resultDigest: row.result_digest,
  });
}

function rowToFence(row) {
  if (!row) return null;
  return Object.freeze({
    purposeId: row.purpose_id,
    guildId: row.guild_id,
    generation: row.generation,
    open: row.open === 1,
    channelId: row.channel_id,
    sessionKey: row.session_key,
    sourceFence: row.source_fence,
    bootEpoch: row.boot_epoch,
    beginSeq: row.begin_seq,
    updatedAtMs: row.updated_at_ms,
  });
}

// Every statement the store prepares. Exported so tests can check the exact SQL with
// EXPLAIN QUERY PLAN and confirm the main lookups use indexes.
const STATEMENT_SQL = Object.freeze({
  pageSize: 'PRAGMA page_size',
  pageCount: 'PRAGMA page_count',
  freelistCount: 'PRAGMA freelist_count',
  totalChanges: 'SELECT total_changes() AS changes',
  selectIdentity: 'SELECT boot_epoch, begin_seq, high_water_ms, chain_head, chain_prev FROM identity WHERE singleton = 1',
  // In an UPDATE every right-hand side reads the old row, so chain_prev takes the old head.
  bootIdentity: 'UPDATE identity SET boot_epoch = ?, high_water_ms = ?, chain_prev = chain_head, chain_head = ? ' +
    'WHERE singleton = 1',
  sequenceIdentity: 'UPDATE identity SET begin_seq = ?, high_water_ms = ?, chain_prev = chain_head, chain_head = ? ' +
    'WHERE singleton = 1',
  highWaterIdentity: 'UPDATE identity SET high_water_ms = max(high_water_ms, ?) WHERE singleton = 1',
  recoverAttempted: "UPDATE operations SET state = 'unknown', finished_at_ms = ?, result_code = 'restart_after_attempt' " +
    "WHERE state = 'attempted'",
  selectOperation: 'SELECT * FROM operations WHERE purpose_id = ? AND operation_id = ?',
  listOperations: 'SELECT * FROM operations WHERE purpose_id = ? ORDER BY rowid',
  countOperations: 'SELECT COUNT(*) AS count FROM operations WHERE purpose_id = ?',
  countAttempts: 'SELECT COUNT(*) AS count FROM operations WHERE purpose_id = ? AND attempted_at_ms > ? ' +
    "AND state <> 'not_sent'",
  attemptedPresent: "SELECT 1 AS present FROM operations WHERE state = 'attempted' LIMIT 1",
  insertOperation: 'INSERT INTO operations (purpose_id, operation_id, source_key, source_time_ms, binding_digest, ' +
    'binding_json, state, generation, target, merge_key, merge_window_until_ms, budget_charged, budget_reserved_at_ms, ' +
    'boot_epoch, begin_seq, claimed_at_ms, attempted_at_ms, finished_at_ms, result_code, result_json, result_digest) ' +
    "VALUES (?, ?, ?, ?, ?, ?, 'attempted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)",
  finishOperation: 'UPDATE operations SET state = ?, finished_at_ms = ?, result_code = ?, result_json = ?, ' +
    "result_digest = ? WHERE purpose_id = ? AND operation_id = ? AND state = 'attempted'",
  selectMerge: 'SELECT operation_id, merge_window_until_ms FROM operations ' +
    'WHERE purpose_id = ? AND merge_key = ? AND merge_window_until_ms > ? ORDER BY rowid LIMIT 1',
  countBudget: 'SELECT COUNT(*) AS count FROM operations WHERE purpose_id = ? AND target = ? AND budget_charged = 1 ' +
    'AND budget_reserved_at_ms > ? AND budget_reserved_at_ms <= ?',
  selectWatermark: 'SELECT watermark_ms FROM watermarks WHERE purpose_id = ? AND source_key = ?',
  insertWatermark: 'INSERT INTO watermarks (purpose_id, source_key, watermark_ms, updated_at_ms) VALUES (?, ?, ?, ?)',
  raiseWatermark: 'UPDATE watermarks SET watermark_ms = max(watermark_ms, ?), updated_at_ms = ? ' +
    'WHERE purpose_id = ? AND source_key = ?',
  selectPrunable: 'SELECT rowid AS row_id, purpose_id, source_key, source_time_ms FROM operations ' +
    "WHERE state <> 'attempted' AND source_time_ms IS NOT NULL AND finished_at_ms <= ? " +
    'ORDER BY finished_at_ms LIMIT ?',
  deletePrunable: "DELETE FROM operations WHERE rowid = ? AND state <> 'attempted' AND source_time_ms IS NOT NULL " +
    'AND finished_at_ms <= ?',
  selectFence: 'SELECT * FROM reaction_fences WHERE purpose_id = ? AND guild_id = ?',
  listFences: 'SELECT * FROM reaction_fences WHERE purpose_id = ? ORDER BY rowid',
  countFences: 'SELECT COUNT(*) AS count FROM reaction_fences WHERE purpose_id = ?',
  insertFence: 'INSERT INTO reaction_fences (purpose_id, guild_id, generation, open, channel_id, session_key, ' +
    'source_fence, boot_epoch, begin_seq, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  updateFence: 'UPDATE reaction_fences SET generation = ?, open = ?, channel_id = ?, session_key = ?, ' +
    'source_fence = ?, boot_epoch = ?, begin_seq = ?, updated_at_ms = ? WHERE purpose_id = ? AND guild_id = ?',
});

function prepareStatements(db) {
  return Object.freeze(Object.fromEntries(Object.entries(STATEMENT_SQL).map(([name, sql]) => [name, db.prepare(sql)])));
}

// The validated row of a begin or a decision.
function normalizeOperationInput(input) {
  const record = Object.freeze({
    purposeId: requireToken(input.purposeId, 'purposeId', 64),
    operationId: requireToken(input.operationId, 'operationId'),
    sourceKey: requireText(input.sourceKey, 'sourceKey', 1_024),
    sourceTimeMs: optionalTime(input.sourceTimeMs, 'sourceTimeMs'),
    bindingJson: typeof input.bindingJson === 'string' && input.bindingJson.length > 0 &&
      Buffer.byteLength(input.bindingJson) <= MAX_BINDING_JSON_BYTES ? input.bindingJson
      : (() => { throw invalid('bindingJson is invalid.'); })(),
    bindingDigest: HEX64.test(input.bindingDigest || '') ? input.bindingDigest
      : (() => { throw invalid('bindingDigest is invalid.'); })(),
    generation: requireCount(input.generation, 'generation'),
    target: requireText(input.target, 'target', 256),
    mergeKey: requireText(input.mergeKey, 'mergeKey', 2_048),
    mergeWindowUntilMs: optionalTime(input.mergeWindowUntilMs, 'mergeWindowUntilMs'),
    budgetCharged: input.budgetCharged === true,
    budgetReservedAtMs: optionalTime(input.budgetReservedAtMs, 'budgetReservedAtMs'),
    claimedAtMs: requireTime(input.claimedAtMs, 'claimedAtMs'),
  });
  if (sha256Hex(record.bindingJson) !== record.bindingDigest) throw invalid('bindingDigest does not match bindingJson.');
  if (record.budgetCharged !== (record.budgetReservedAtMs !== null)) throw invalid('Budget reservation is inconsistent.');
  return record;
}

function normalizeResultJson(value) {
  const resultJson = value === undefined || value === null ? null : value;
  if (resultJson !== null && (typeof resultJson !== 'string' || !resultJson ||
      Buffer.byteLength(resultJson) > MAX_RESULT_JSON_BYTES)) {
    throw invalid('resultJson is invalid.');
  }
  return resultJson;
}

module.exports = {
  sqlitePrimaryCode,
  sqliteFailure,
  openDatabase,
  verifySchema,
  readIdentityRow,
  assertExpectedIdentity,
  assertRegistrationContinuity,
  normalizeNotBefore,
  normalizeExpected,
  rowToOperation,
  rowToFence,
  STATEMENT_SQL,
  prepareStatements,
  normalizeOperationInput,
  normalizeResultJson,
};

'use strict';

// The fixed parts of the side-effect ledger's format 2: the format and schema revisions, the ledger kinds, states,
// retention and size limits, the witness layout, the SQLite result codes the store reads, the shapes of IDs and hashes,
// the error type every part of the store throws (LedgerStoreError), the SHA-256 helpers and the chain step, and the
// SQLite schema with the automatic indexes SQLite adds to it. Split out of ledgerStore.js in 1.3.7.

const crypto = require('node:crypto');

// STORE_FORMAT is the ledger generation (format 2, kept in identity.format). SCHEMA_VERSION
// is the revision of its SQLite schema (kept in PRAGMA user_version); revision 2 files came
// from earlier development builds of format 2 and are refused as outdated, not corrupt.
const STORE_FORMAT = 2;
const SCHEMA_VERSION = 3;
const OLDEST_KNOWN_SCHEMA_VERSION = 2;
const APPLICATION_ID = 0x584a4c47; // ASCII "XJLG"
const LEDGER_KINDS = Object.freeze(['owner', 'public']);
const RUNTIME_MODES = Object.freeze(['production', 'test-control']);
const DURABLE_STATES = Object.freeze(['attempted', 'confirmed', 'rejected', 'unknown', 'not_sent']);
const TERMINAL_STATES = Object.freeze(['confirmed', 'rejected', 'unknown', 'not_sent']);
const DAY_MS = 24 * 60 * 60 * 1_000;
const RETENTION_MS = 30 * DAY_MS;
const ACCELERATED_RETENTION_MS = 7 * DAY_MS;
const SOFT_LIMIT_BYTES = 512 * 1024 * 1024;
const PRUNE_BATCH_ROWS = 2_000;
const PRUNE_EVERY_BEGINS = 512;
const BOOT_PRUNE_MAX_BATCHES = 32;
const ACCELERATED_PRUNE_MAX_BATCHES = 32;
// A ledger at its soft size limit runs the accelerated prune, and logs its two capacity
// warnings, at most once in this interval (measured on the ledger's own clock). Inside
// the interval a growth write is refused at once with LEDGER_CAPACITY_EXCEEDED.
const CAPACITY_RELIEF_INTERVAL_MS = 10 * 60 * 1_000;
const MAX_BINDING_JSON_BYTES = 8 * 1024;
const MAX_RESULT_JSON_BYTES = 2 * 1024;
const WITNESS_SLOT_BYTES = 256;
const WITNESS_BYTES = 2 * WITNESS_SLOT_BYTES;
const WITNESS_BODY_BYTES = WITNESS_SLOT_BYTES - 32;
const WITNESS_MAGIC = Buffer.from('XJLWIT03', 'ascii');
const WITNESS_CHAIN_END = 104;
const CHAIN_LABEL = 'xiaoji-ledger-chain-v2';
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\u0000', 'latin1');
const DURABILITY_FULL = 'full';
// Test-only profile: identical SQL and witness writes, but without fsync. It exists so
// algorithmic growth can be measured without disk-flush noise; it is refused unless the
// Node test runner started this process (NODE_TEST_CONTEXT).
const DURABILITY_UNSAFE_NO_SYNC = 'unsafe-no-sync-for-tests';

const SQLITE_IOERR = 10;
const SQLITE_CORRUPT = 11;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;
// SQLite results that mean the file itself can no longer be trusted.
const FAILING_SQLITE_CODES = new Set([SQLITE_IOERR, SQLITE_CORRUPT, SQLITE_NOTADB]);

const TOKEN = /^[A-Za-z0-9:._/-]+$/u;
const SNOWFLAKE = /^\d{17,20}$/u;
const HEX64 = /^[a-f0-9]{64}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
// UNC shares and Win32 device namespaces (\\server, //server, \\?\, \\.\) on any platform.
const REMOTE_PATH_PREFIX = /^(?:\\\\|\/\/)/u;
// Linux statfs f_type values of network, cluster, and FUSE file systems. Their locks and
// fsync cannot be trusted, so every one of them is refused.
const REMOTE_FILE_SYSTEM_TYPES = new Map([
  [0x6969, 'nfs'],
  [0x517b, 'smb'],
  [0xff534d42, 'cifs'],
  [0xfe534d42, 'smb2'],
  [0x01021997, '9p'],
  [0x00c36400, 'ceph'],
  [0x5346414f, 'afs'],
  [0x6b414653, 'afs'],
  [0x65735546, 'fuse'],
]);

// Errors a caller can handle without the store becoming unusable.
const REJECTION_CODES = new Set([
  'LEDGER_BINDING_CONFLICT',
  'LEDGER_TRANSITION_REJECTED',
  'LEDGER_SOURCE_TERMINAL',
  'LEDGER_CAPACITY_EXCEEDED',
  'LEDGER_INPUT_INVALID',
  'LEDGER_WRITE_FORBIDDEN',
]);

class LedgerStoreError extends Error {
  constructor(code, message, { retryable = false, cause, detail } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'LedgerStoreError';
    this.code = code;
    this.retryable = retryable;
    if (detail !== undefined) this.detail = detail;
  }
}

function storeError(code, message, options) {
  return new LedgerStoreError(code, message, options);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sha256Bytes(value) {
  return crypto.createHash('sha256').update(value).digest();
}

function normalizeSql(sql) {
  return String(sql || '').replace(/\s+/gu, ' ').trim();
}

function chainGenesis({ ledgerId, kind, genesisMs }, nonce) {
  return sha256Hex([CHAIN_LABEL, ledgerId, kind, genesisMs, nonce].join('\n'));
}

function chainStep(previous, fields) {
  return sha256Hex([previous, ...fields].join('\n'));
}

const SCHEMA = Object.freeze([
  Object.freeze({ type: 'table', name: 'identity', tableName: 'identity', sql: `CREATE TABLE identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    ledger_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('owner', 'public')),
    format INTEGER NOT NULL CHECK (format = 2),
    bot_id TEXT NOT NULL,
    owner_id TEXT,
    runtime_mode TEXT NOT NULL,
    genesis_ms INTEGER NOT NULL CHECK (genesis_ms >= 0),
    cutover_ms INTEGER NOT NULL CHECK (cutover_ms >= 0),
    boot_epoch INTEGER NOT NULL CHECK (boot_epoch >= 0),
    begin_seq INTEGER NOT NULL CHECK (begin_seq >= 0),
    high_water_ms INTEGER NOT NULL CHECK (high_water_ms >= 0),
    chain_head TEXT NOT NULL CHECK (length(chain_head) = 64),
    chain_prev TEXT NOT NULL CHECK (length(chain_prev) = 64)
  ) STRICT` }),
  Object.freeze({ type: 'table', name: 'operations', tableName: 'operations', sql: `CREATE TABLE operations (
    purpose_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    source_key TEXT NOT NULL,
    source_time_ms INTEGER CHECK (source_time_ms IS NULL OR source_time_ms >= 0),
    binding_digest TEXT NOT NULL,
    binding_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('attempted', 'confirmed', 'rejected', 'unknown', 'not_sent')),
    generation INTEGER NOT NULL CHECK (generation >= 1),
    target TEXT NOT NULL,
    merge_key TEXT NOT NULL,
    merge_window_until_ms INTEGER,
    budget_charged INTEGER NOT NULL CHECK (budget_charged IN (0, 1)),
    budget_reserved_at_ms INTEGER,
    boot_epoch INTEGER NOT NULL CHECK (boot_epoch >= 1),
    begin_seq INTEGER NOT NULL CHECK (begin_seq >= 1),
    claimed_at_ms INTEGER NOT NULL,
    attempted_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER,
    result_code TEXT,
    result_json TEXT,
    result_digest TEXT,
    PRIMARY KEY (purpose_id, operation_id),
    CHECK ((state = 'attempted') = (finished_at_ms IS NULL)),
    CHECK ((result_json IS NULL) = (result_digest IS NULL))
  ) STRICT` }),
  Object.freeze({ type: 'index', name: 'operations_attempted', tableName: 'operations', sql:
    'CREATE INDEX operations_attempted ON operations (purpose_id) WHERE state = \'attempted\'' }),
  Object.freeze({ type: 'index', name: 'operations_retention', tableName: 'operations', sql:
    'CREATE INDEX operations_retention ON operations (finished_at_ms) ' +
    'WHERE state <> \'attempted\' AND source_time_ms IS NOT NULL' }),
  Object.freeze({ type: 'index', name: 'operations_merge', tableName: 'operations', sql:
    'CREATE INDEX operations_merge ON operations (purpose_id, merge_key, merge_window_until_ms) ' +
    'WHERE merge_window_until_ms IS NOT NULL' }),
  Object.freeze({ type: 'index', name: 'operations_budget', tableName: 'operations', sql:
    'CREATE INDEX operations_budget ON operations (purpose_id, target, budget_reserved_at_ms) ' +
    'WHERE budget_charged = 1' }),
  Object.freeze({ type: 'table', name: 'watermarks', tableName: 'watermarks', sql: `CREATE TABLE watermarks (
    purpose_id TEXT NOT NULL,
    source_key TEXT NOT NULL,
    watermark_ms INTEGER NOT NULL CHECK (watermark_ms >= 0),
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (purpose_id, source_key)
  ) STRICT` }),
  Object.freeze({ type: 'table', name: 'reaction_fences', tableName: 'reaction_fences', sql: `CREATE TABLE reaction_fences (
    purpose_id TEXT NOT NULL,
    guild_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    open INTEGER NOT NULL CHECK (open IN (0, 1)),
    channel_id TEXT NOT NULL,
    session_key TEXT NOT NULL,
    source_fence TEXT NOT NULL,
    boot_epoch INTEGER NOT NULL CHECK (boot_epoch >= 1),
    begin_seq INTEGER NOT NULL CHECK (begin_seq >= 1),
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (purpose_id, guild_id)
  ) STRICT` }),
  Object.freeze({ type: 'trigger', name: 'identity_single', tableName: 'identity', sql: `CREATE TRIGGER identity_single
    BEFORE INSERT ON identity WHEN EXISTS (SELECT 1 FROM identity)
    BEGIN SELECT RAISE(ABORT, 'ledger identity is created once'); END` }),
  Object.freeze({ type: 'trigger', name: 'identity_immutable', tableName: 'identity', sql: `CREATE TRIGGER identity_immutable
    BEFORE UPDATE ON identity
    WHEN NEW.singleton IS NOT OLD.singleton OR NEW.ledger_id IS NOT OLD.ledger_id
      OR NEW.kind IS NOT OLD.kind OR NEW.format IS NOT OLD.format OR NEW.bot_id IS NOT OLD.bot_id
      OR NEW.owner_id IS NOT OLD.owner_id OR NEW.runtime_mode IS NOT OLD.runtime_mode
      OR NEW.genesis_ms IS NOT OLD.genesis_ms OR NEW.cutover_ms IS NOT OLD.cutover_ms
      OR NEW.boot_epoch < OLD.boot_epoch OR NEW.begin_seq < OLD.begin_seq
      OR NEW.high_water_ms < OLD.high_water_ms
      OR (NEW.boot_epoch - OLD.boot_epoch) + (NEW.begin_seq - OLD.begin_seq) > 1
      OR (NEW.boot_epoch = OLD.boot_epoch AND NEW.begin_seq = OLD.begin_seq
        AND (NEW.chain_head IS NOT OLD.chain_head OR NEW.chain_prev IS NOT OLD.chain_prev))
      OR ((NEW.boot_epoch <> OLD.boot_epoch OR NEW.begin_seq <> OLD.begin_seq)
        AND (NEW.chain_prev IS NOT OLD.chain_head OR NEW.chain_head IS OLD.chain_head))
    BEGIN SELECT RAISE(ABORT,
      'ledger identity is immutable, its counters never decrease, and it advances one chained step at a time');
    END` }),
  Object.freeze({ type: 'trigger', name: 'identity_permanent', tableName: 'identity', sql: `CREATE TRIGGER identity_permanent
    BEFORE DELETE ON identity
    BEGIN SELECT RAISE(ABORT, 'ledger identity is permanent'); END` }),
  Object.freeze({ type: 'trigger', name: 'operations_unique', tableName: 'operations', sql: `CREATE TRIGGER operations_unique
    BEFORE INSERT ON operations
    WHEN EXISTS (SELECT 1 FROM operations WHERE purpose_id = NEW.purpose_id AND operation_id = NEW.operation_id)
    BEGIN SELECT RAISE(ABORT, 'an operation is recorded once and never replaced'); END` }),
  Object.freeze({ type: 'trigger', name: 'operations_born_attempted', tableName: 'operations', sql: `CREATE TRIGGER operations_born_attempted
    BEFORE INSERT ON operations WHEN NEW.state <> 'attempted'
    BEGIN SELECT RAISE(ABORT, 'operations are recorded only when attempted'); END` }),
  Object.freeze({ type: 'trigger', name: 'operations_terminal_once', tableName: 'operations', sql: `CREATE TRIGGER operations_terminal_once
    BEFORE UPDATE ON operations
    WHEN OLD.state <> 'attempted' OR NEW.state = 'attempted'
      OR NEW.purpose_id IS NOT OLD.purpose_id OR NEW.operation_id IS NOT OLD.operation_id
      OR NEW.source_key IS NOT OLD.source_key OR NEW.source_time_ms IS NOT OLD.source_time_ms
      OR NEW.binding_digest IS NOT OLD.binding_digest OR NEW.binding_json IS NOT OLD.binding_json
      OR NEW.generation IS NOT OLD.generation OR NEW.target IS NOT OLD.target
      OR NEW.merge_key IS NOT OLD.merge_key OR NEW.merge_window_until_ms IS NOT OLD.merge_window_until_ms
      OR NEW.budget_charged IS NOT OLD.budget_charged
      OR NEW.budget_reserved_at_ms IS NOT OLD.budget_reserved_at_ms
      OR NEW.boot_epoch IS NOT OLD.boot_epoch OR NEW.begin_seq IS NOT OLD.begin_seq
      OR NEW.claimed_at_ms IS NOT OLD.claimed_at_ms OR NEW.attempted_at_ms IS NOT OLD.attempted_at_ms
    BEGIN SELECT RAISE(ABORT, 'operations move once from attempted to a terminal state'); END` }),
  // Only pruning may delete: the row must be terminal, carry a source time, and already be
  // covered by its source's watermark. Rows without a source time can never be deleted.
  Object.freeze({ type: 'trigger', name: 'operations_delete_guard', tableName: 'operations', sql: `CREATE TRIGGER operations_delete_guard
    BEFORE DELETE ON operations
    WHEN OLD.state = 'attempted' OR OLD.source_time_ms IS NULL
      OR NOT EXISTS (SELECT 1 FROM watermarks WHERE purpose_id = OLD.purpose_id AND source_key = OLD.source_key
        AND watermark_ms >= OLD.source_time_ms)
    BEGIN SELECT RAISE(ABORT, 'only terminal operations already covered by a watermark can be deleted'); END` }),
  Object.freeze({ type: 'trigger', name: 'watermarks_unique', tableName: 'watermarks', sql: `CREATE TRIGGER watermarks_unique
    BEFORE INSERT ON watermarks
    WHEN EXISTS (SELECT 1 FROM watermarks WHERE purpose_id = NEW.purpose_id AND source_key = NEW.source_key)
    BEGIN SELECT RAISE(ABORT, 'a watermark is created once and then only raised'); END` }),
  Object.freeze({ type: 'trigger', name: 'watermarks_monotonic', tableName: 'watermarks', sql: `CREATE TRIGGER watermarks_monotonic
    BEFORE UPDATE ON watermarks
    WHEN NEW.purpose_id IS NOT OLD.purpose_id OR NEW.source_key IS NOT OLD.source_key
      OR NEW.watermark_ms < OLD.watermark_ms
    BEGIN SELECT RAISE(ABORT, 'watermarks never decrease'); END` }),
  Object.freeze({ type: 'trigger', name: 'watermarks_permanent', tableName: 'watermarks', sql: `CREATE TRIGGER watermarks_permanent
    BEFORE DELETE ON watermarks
    BEGIN SELECT RAISE(ABORT, 'watermarks are permanent'); END` }),
  Object.freeze({ type: 'trigger', name: 'reaction_fences_unique', tableName: 'reaction_fences', sql: `CREATE TRIGGER reaction_fences_unique
    BEFORE INSERT ON reaction_fences
    WHEN EXISTS (SELECT 1 FROM reaction_fences WHERE purpose_id = NEW.purpose_id AND guild_id = NEW.guild_id)
    BEGIN SELECT RAISE(ABORT, 'a reaction fence is created once and then updated'); END` }),
  Object.freeze({ type: 'trigger', name: 'reaction_fences_monotonic', tableName: 'reaction_fences', sql: `CREATE TRIGGER reaction_fences_monotonic
    BEFORE UPDATE ON reaction_fences
    WHEN NEW.purpose_id IS NOT OLD.purpose_id OR NEW.guild_id IS NOT OLD.guild_id
      OR NEW.generation < OLD.generation OR NEW.begin_seq <= OLD.begin_seq
    BEGIN SELECT RAISE(ABORT, 'reaction fence generations and sequence numbers never decrease'); END` }),
  Object.freeze({ type: 'trigger', name: 'reaction_fences_permanent', tableName: 'reaction_fences', sql: `CREATE TRIGGER reaction_fences_permanent
    BEFORE DELETE ON reaction_fences
    BEGIN SELECT RAISE(ABORT, 'reaction fences are permanent'); END` }),
]);

// The only schema rows without SQL: the automatic indexes of the composite primary keys.
const AUTOMATIC_INDEXES = Object.freeze([
  Object.freeze({ type: 'index', name: 'sqlite_autoindex_operations_1', tableName: 'operations', sql: null }),
  Object.freeze({ type: 'index', name: 'sqlite_autoindex_reaction_fences_1', tableName: 'reaction_fences', sql: null }),
  Object.freeze({ type: 'index', name: 'sqlite_autoindex_watermarks_1', tableName: 'watermarks', sql: null }),
]);

module.exports = {
  STORE_FORMAT,
  SCHEMA_VERSION,
  OLDEST_KNOWN_SCHEMA_VERSION,
  APPLICATION_ID,
  LEDGER_KINDS,
  RUNTIME_MODES,
  DURABLE_STATES,
  TERMINAL_STATES,
  RETENTION_MS,
  ACCELERATED_RETENTION_MS,
  SOFT_LIMIT_BYTES,
  PRUNE_BATCH_ROWS,
  PRUNE_EVERY_BEGINS,
  BOOT_PRUNE_MAX_BATCHES,
  ACCELERATED_PRUNE_MAX_BATCHES,
  CAPACITY_RELIEF_INTERVAL_MS,
  MAX_BINDING_JSON_BYTES,
  MAX_RESULT_JSON_BYTES,
  WITNESS_SLOT_BYTES,
  WITNESS_BYTES,
  WITNESS_BODY_BYTES,
  WITNESS_MAGIC,
  WITNESS_CHAIN_END,
  SQLITE_HEADER_MAGIC,
  DURABILITY_FULL,
  DURABILITY_UNSAFE_NO_SYNC,
  SQLITE_CORRUPT,
  SQLITE_BUSY,
  SQLITE_LOCKED,
  SQLITE_CANTOPEN,
  SQLITE_NOTADB,
  FAILING_SQLITE_CODES,
  TOKEN,
  SNOWFLAKE,
  HEX64,
  CONTROL_CHARACTERS,
  REMOTE_PATH_PREFIX,
  REMOTE_FILE_SYSTEM_TYPES,
  REJECTION_CODES,
  LedgerStoreError,
  storeError,
  sha256Hex,
  sha256Bytes,
  normalizeSql,
  chainGenesis,
  chainStep,
  SCHEMA,
  AUTOMATIC_INDEXES,
};

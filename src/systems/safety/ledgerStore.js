'use strict';

/*
 * Side-effect ledger storage core, format 2 (node:sqlite).
 *
 * - One SQLite file per ledger kind ('owner' or 'public'); operations are keyed by
 *   (purpose_id, operation_id), so one public file can hold several purposes.
 * - The file is opened with locking_mode=EXCLUSIVE, journal_mode=WAL, and
 *   synchronous=FULL. The exclusive lock lives only as long as the owning process: when
 *   that process exits or is killed, the operating system releases it and no lock file is
 *   left behind. A second opener receives the retryable code LEDGER_IN_USE.
 * - Durable operation rows only exist as attempted -> confirmed | rejected | unknown |
 *   not_sent. Claims, leases, suppressions, merges, and budget decisions stay in the
 *   caller's memory; one worker per purpose plus the exclusive lock prevents duplicates.
 * - Every durable transition is a single BEGIN IMMEDIATE transaction. Each boot, begin,
 *   and reaction-fence change is a sequenced step: it advances boot_epoch or begin_seq by
 *   exactly one and extends a SHA-256 chain (chain_prev -> chain_head) kept in the
 *   identity row. Opening the ledger turns attempted rows from an earlier boot into
 *   unknown.
 * - Each caller-provided witness file holds two 256-byte slots rewritten in place with
 *   fsync (no rename). A witness records the counters and chain head of the last step.
 *   On open the database may be at most one step ahead of every witness, and the chain
 *   must connect (equal heads, or the database's previous head equal to the witness
 *   head); anything else is LEDGER_ROLLBACK. Witnesses are then resynchronized before the
 *   boot step, so an interrupted witness write never accumulates into a larger gap.
 * - Terminal rows older than the retention period may be pruned; their source time is
 *   merged into a per-(purpose, source_key) watermark that never decreases. A source with
 *   no row and a source time at or below its watermark (or the cutover) is terminal. A
 *   trigger lets a row be deleted only when it is terminal, has a source time, and is
 *   already covered by its watermark.
 * - The 100-byte SQLite header (magic, WAL, application_id, schema revision in
 *   user_version) is checked before SQLite touches the file; an older known schema
 *   revision is reported as LEDGER_FORMAT_OUTDATED, never as corruption.
 * - Triggers and the keyless SHA-256 digests catch accidents, foreign tools, and partial
 *   restores. They cannot stop someone who can write the files: such a writer can drop
 *   triggers, recompute digests, and rewrite witnesses. Protect the directories instead.
 * - Ledger and witness paths must be local: UNC and device paths (\\server, //server,
 *   \\?\, \\.\), a Windows drive that resolves to a network share, and Linux network or
 *   FUSE file systems are refused with LEDGER_PATH_REMOTE, because their locks and fsync
 *   cannot be trusted. macOS is checked on a best-effort basis only (by path prefix).
 * - A caller may pass the last state it recorded elsewhere (expected.notBefore: boot
 *   epoch, begin sequence, chain head). It is compared after the witnesses and before any
 *   write: a database behind it is LEDGER_ROLLBACK registration-ahead, the same counters
 *   with another chain head are registration-fork. A database ahead of it is accepted,
 *   because that record may lag.
 * - recordDecision is the only durable "not sent" path: one BEGIN IMMEDIATE transaction
 *   inserts the row as attempted and settles it as not_sent, as its own sequenced step
 *   ('decide'). Like every step it returns only after the commit and every witness write
 *   and fsync, so a caller never acts on a decision that a restore could silently undo.
 */

// In 1.3.7 the parts of the store around the LedgerStore class moved into files beside this one, and this file still
// exports everything it exported before, so no caller's require path changed:
// - ledgerFormat.js: the format's constants, the error type, the SHA-256 chain helpers and the SQLite schema
// - ledgerInputChecks.js: the checks of caller input, local paths, the clock and the test-only options
// - ledgerFiles.js: the databases held open, path safety, fsync and rename, and the SQLite header check
// - ledgerWitness.js: the witness files and their two slots
// - ledgerDatabase.js: the SQLite connection, the identity row, the row mappers and the prepared statements
// - ledgerInspection.js: inspectLedgerStore, the read-only inspection for operators
// This file keeps the LedgerStore class with every durable step, snapshotOpenLedger, and createLedgerStore and
// openLedgerStore.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  STORE_FORMAT,
  SCHEMA_VERSION,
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
  DURABILITY_FULL,
  DURABILITY_UNSAFE_NO_SYNC,
  FAILING_SQLITE_CODES,
  HEX64,
  REJECTION_CODES,
  LedgerStoreError,
  storeError,
  sha256Hex,
  chainGenesis,
  chainStep,
  SCHEMA,
} = require('./ledgerFormat');
const {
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
  safeNow,
  assertTestOnlyOption,
  normalizeDurability,
  normalizeFaultInjector,
  normalizeLogger,
} = require('./ledgerInputChecks');
const {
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
} = require('./ledgerFiles');
const {
  witnessIdentityDigest,
  readWitness,
  inspectWitnessFile,
  sameWitnessState,
  assertWitnessContinuity,
  createWitnessFile,
  openWitnessDescriptor,
  writeWitnessSlot,
  closeWitnessDescriptors,
} = require('./ledgerWitness');
const {
  sqlitePrimaryCode,
  sqliteFailure,
  openDatabase,
  verifySchema,
  readIdentityRow,
  assertExpectedIdentity,
  assertRegistrationContinuity,
  normalizeExpected,
  rowToOperation,
  rowToFence,
  STATEMENT_SQL,
  prepareStatements,
  normalizeOperationInput,
  normalizeResultJson,
} = require('./ledgerDatabase');
const { inspectLedgerStore } = require('./ledgerInspection');

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

class LedgerStore {
  #db;
  #statements;
  #locations;
  #identity;
  #witnesses;
  #now;
  #durability;
  #faultInjector;
  #logger;
  #registryKey = null;
  #closed = false;
  #failure = null;
  #writeGuardDepth = 0;
  #purposes = new Set();
  #commits = 0;
  #memoryHighWater;
  #beginsSincePrune = 0;
  #bootSummary = null;
  #resynchronizedWitnesses = 0;
  #quickCheck = null;
  #quickCheckTrigger = null;
  #lastCapacityReliefAtMs = null;

  constructor({ db, locations, identity, witnesses, now, durability, faultInjector, logger, softLimitBytes,
    retentionMs, acceleratedRetentionMs, acceleratedPruneMaxBatches, pruneBatchRows }) {
    this.#db = db;
    this.#statements = prepareStatements(db);
    this.#locations = locations;
    this.#identity = { ...identity };
    this.#witnesses = witnesses;
    this.#now = now;
    this.#durability = durability;
    this.#faultInjector = faultInjector;
    this.#logger = logger;
    this.#memoryHighWater = identity.highWaterMs;
    this.softLimitBytes = softLimitBytes;
    this.retentionMs = retentionMs;
    this.acceleratedRetentionMs = acceleratedRetentionMs;
    this.acceleratedPruneMaxBatches = acceleratedPruneMaxBatches;
    this.pruneBatchRows = pruneBatchRows;
  }

  static open(config) {
    const { locations, witnessPaths, kind, expected } = config;
    assertRealDirectory(path.dirname(locations.databasePath), 'database-directory');
    assertRegularFile(locations.databasePath, { role: 'database' });
    // A WAL left beside the database means the last holder did not close cleanly.
    const walPresent = Boolean(assertRegularFile(locations.walPath, { role: 'wal', required: false }));
    assertRegularFile(locations.shmPath, { role: 'shm', required: false });
    // This store never uses rollback journals; a hot journal means a foreign writer.
    if (lstatOrNull(locations.journalPath, 'journal')) {
      throw storeError('LEDGER_TEMP_PRESENT', 'A rollback journal beside the ledger requires manual review.');
    }
    for (const witnessPath of witnessPaths) {
      assertRealDirectory(path.dirname(witnessPath), 'witness-directory');
      assertRegularFile(witnessPath, { role: 'witness', exactSize: WITNESS_BYTES });
    }
    const registryKey = fileRegistryKey(locations.databasePath);
    if (OPEN_DATABASES.has(registryKey)) {
      throw storeError('LEDGER_IN_USE', 'This process already holds this ledger open.',
        { retryable: true, detail: { reason: 'same-process' } });
    }
    inspectDatabaseHeader(locations.databasePath);
    const db = openDatabase(locations.databasePath, { create: false, durability: config.durability });
    OPEN_DATABASES.set(registryKey, null);
    const witnesses = [];
    let store;
    try {
      verifySchema(db);
      // After an unclean close every page is checked once before anything read from the
      // file is trusted. An unclean close shows as a WAL left beside the database, or as
      // attempted rows the last holder never finished: an operator inspection (status)
      // may already have merged and removed that WAL.
      let quickCheck = null;
      let quickCheckTrigger = walPresent ? 'wal' : null;
      if (!quickCheckTrigger && db.prepare(STATEMENT_SQL.attemptedPresent).get()) quickCheckTrigger = 'attempted';
      if (quickCheckTrigger) {
        const rows = db.prepare('PRAGMA quick_check').all();
        quickCheck = rows.length === 1 && rows[0].quick_check === 'ok' ? 'ok' : 'failed';
        if (quickCheck !== 'ok') {
          throw storeError('LEDGER_CORRUPT', 'The ledger failed its quick check after an unclean close.',
            { detail: { reason: 'quick-check' } });
        }
      }
      const identity = readIdentityRow(db);
      assertExpectedIdentity(identity, kind, expected);
      const identityDigest = witnessIdentityDigest(identity);
      for (const filePath of witnessPaths) {
        const witness = readWitness(filePath, identityDigest);
        assertWitnessContinuity(identity, witness.state);
        witnesses.push({ filePath, identityDigest, counter: witness.counter, newestSlot: witness.newestSlot,
          tornSlots: witness.tornSlots, state: witness.state, descriptor: openWitnessDescriptor(filePath) });
      }
      // Compared before any write, so a refused open leaves the database and witnesses as found.
      if (expected.notBefore) assertRegistrationContinuity(identity, expected.notBefore);
      store = new LedgerStore({ db, locations, identity, witnesses, now: config.now,
        durability: config.durability, faultInjector: config.faultInjector, logger: config.logger,
        softLimitBytes: config.softLimitBytes, retentionMs: config.retentionMs,
        acceleratedRetentionMs: config.acceleratedRetentionMs,
        acceleratedPruneMaxBatches: config.acceleratedPruneMaxBatches, pruneBatchRows: config.pruneBatchRows });
      store.#registryKey = registryKey;
      OPEN_DATABASES.set(registryKey, store);
      store.#quickCheck = quickCheck;
      store.#quickCheckTrigger = quickCheckTrigger;
      store.#resynchronizeWitnesses();
      store.#boot();
      return store;
    } catch (error) {
      if (store) store.close();
      else {
        OPEN_DATABASES.delete(registryKey);
        closeWitnessDescriptors(witnesses);
        try { db.close(); } catch {}
      }
      throw sqliteFailure(error, 'The ledger could not be opened.');
    }
  }

  get closed() { return this.#closed; }

  get failed() { return this.#failure !== null; }

  get locations() { return this.#locations; }

  get witnessPaths() { return Object.freeze(this.#witnesses.map((witness) => witness.filePath)); }

  get identity() { return Object.freeze({ ...this.#identity }); }

  // The counters and chain head of the last committed step, from memory only: reading
  // this never touches the database or a witness. Callers record it elsewhere (the coin
  // database registration's lastSeen) to detect a later restore of the ledger.
  get identityCounters() {
    return Object.freeze({
      bootEpoch: this.#identity.bootEpoch,
      beginSeq: this.#identity.beginSeq,
      chainHead: this.#identity.chainHead,
      highWaterMs: this.#identity.highWaterMs,
    });
  }

  get bootSummary() { return this.#bootSummary; }

  // Connection settings as SQLite reports them, for diagnostics and tests. Trying to turn
  // writable_schema on proves whether the defensive flag is in force.
  describeConnection() {
    return this.#read(() => {
      const pragma = (name) => this.#db.prepare(`PRAGMA ${name}`).get();
      this.#db.exec('PRAGMA writable_schema = ON');
      const schemaWritesLocked = Number(pragma('writable_schema')?.writable_schema) === 0;
      this.#db.exec('PRAGMA writable_schema = OFF');
      return Object.freeze({
        journalMode: String(pragma('journal_mode')?.journal_mode || ''),
        synchronous: Number(pragma('synchronous')?.synchronous),
        lockingMode: String(pragma('locking_mode')?.locking_mode || ''),
        recursiveTriggers: Number(pragma('recursive_triggers')?.recursive_triggers) === 1,
        schemaWritesLocked,
      });
    });
  }

  stats() {
    return this.#read(() => Object.freeze({
      commits: this.#commits,
      totalChanges: Number(this.#statements.totalChanges.get().changes),
      usedBytes: this.usedBytes(),
      bootEpoch: this.#identity.bootEpoch,
      beginSeq: this.#identity.beginSeq,
    }));
  }

  #assertOpen() {
    if (this.#closed) throw storeError('LEDGER_CLOSED', 'The ledger is closed.');
  }

  #assertWritable() {
    this.#assertOpen();
    if (this.#failure) throw storeError('LEDGER_FAILED', 'The ledger failed closed after a persistence fault.');
    if (this.#writeGuardDepth > 0) {
      throw storeError('LEDGER_WRITE_FORBIDDEN', 'This ledger call is guaranteed not to write.');
    }
  }

  #fail(error) {
    if (!this.#failure) this.#failure = error || new Error('Ledger failure.');
  }

  #inject(label, phase) {
    if (this.#faultInjector) this.#faultInjector({ label, phase });
  }

  // Every read goes through here: SQLite errors are translated, and results that mean the
  // file itself is untrustworthy (CORRUPT, NOTADB, IOERR, or a failed row digest) mark
  // the store failed so callers can see it through `failed`.
  #read(work) {
    this.#assertOpen();
    try {
      return work();
    } catch (error) {
      if (error instanceof LedgerStoreError) {
        if (error.code === 'LEDGER_CORRUPT') this.#fail(error);
        throw error;
      }
      if (FAILING_SQLITE_CODES.has(sqlitePrimaryCode(error))) this.#fail(error);
      throw sqliteFailure(error, 'A ledger read failed.');
    }
  }

  // Runs callers' read-only work with every write path disabled. Deferred, merged, and
  // budget-suppressed decisions go through here so they provably produce zero writes.
  withoutWrites(work) {
    this.#assertOpen();
    this.#writeGuardDepth += 1;
    try {
      return work();
    } finally {
      this.#writeGuardDepth -= 1;
    }
  }

  // Grants one in-process worker exclusive use of a purpose. Together with the database
  // lock this is what keeps memory-only claims from being duplicated.
  attachPurpose(purposeId) {
    this.#assertOpen();
    const purpose = requireToken(purposeId, 'purposeId', 64);
    if (this.#purposes.has(purpose)) {
      throw storeError('LEDGER_PURPOSE_IN_USE', 'Another worker already owns this ledger purpose.');
    }
    this.#purposes.add(purpose);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#purposes.delete(purpose);
    };
  }

  observedNow() {
    this.#assertOpen();
    const value = safeNow(this.#now);
    if (value > this.#memoryHighWater) this.#memoryHighWater = value;
    return this.#memoryHighWater;
  }

  usedBytes() {
    return this.#read(() => {
      const pageSize = Number(this.#statements.pageSize.get().page_size);
      const pageCount = Number(this.#statements.pageCount.get().page_count);
      const freelist = Number(this.#statements.freelistCount.get().freelist_count);
      return (pageCount - freelist) * pageSize;
    });
  }

  #transaction(label, work, { capacity = false } = {}) {
    this.#assertWritable();
    let began = false;
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      began = true;
      const result = work();
      if (capacity && this.usedBytes() > this.softLimitBytes) {
        throw storeError('LEDGER_CAPACITY_EXCEEDED', 'The ledger reached its soft size limit.',
          { detail: { reason: 'soft-limit' } });
      }
      this.#inject(label, 'before-commit');
      this.#db.exec('COMMIT');
      began = false;
      this.#commits += 1;
      return result;
    } catch (error) {
      if (began) {
        try { this.#db.exec('ROLLBACK'); } catch (rollbackError) { this.#fail(rollbackError); }
      }
      if (error instanceof LedgerStoreError && REJECTION_CODES.has(error.code)) throw error;
      this.#fail(error);
      throw sqliteFailure(error, 'A ledger transaction failed closed.');
    }
  }

  // A growth write that hits the soft limit prunes on the accelerated schedule (bounded
  // to a fixed number of batches, and logged) once and retries; if the ledger is still
  // over the limit the caller receives the fixed code. The relief and its two warnings
  // run at most once per CAPACITY_RELIEF_INTERVAL_MS on this ledger; inside that interval
  // the refused write (already rolled back) is reported at once, without pruning or
  // logging again, and detail.throttled is true.
  #growthTransaction(label, work) {
    try {
      return this.#transaction(label, work, { capacity: true });
    } catch (error) {
      if (error?.code !== 'LEDGER_CAPACITY_EXCEEDED' || error.detail?.reason !== 'soft-limit') throw error;
    }
    const nowMs = this.observedNow();
    if (this.#lastCapacityReliefAtMs !== null && nowMs - this.#lastCapacityReliefAtMs < CAPACITY_RELIEF_INTERVAL_MS) {
      throw storeError('LEDGER_CAPACITY_EXCEEDED', 'The ledger reached its soft size limit.',
        { detail: { reason: 'soft-limit', throttled: true } });
    }
    this.#lastCapacityReliefAtMs = nowMs;
    const relief = this.prune({ retentionMs: Math.min(this.acceleratedRetentionMs, this.retentionMs),
      maxBatches: this.acceleratedPruneMaxBatches });
    this.#logger.warn(`[SIDE_EFFECT_LEDGER] code=LEDGER_ACCELERATED_PRUNE kind=${this.#identity.kind} ` +
      `pruned=${relief.pruned} batches=${relief.batches} complete=${relief.complete}`);
    try {
      return this.#transaction(label, work, { capacity: true });
    } catch (error) {
      if (error?.code === 'LEDGER_CAPACITY_EXCEEDED') {
        this.#logger.warn(`[SIDE_EFFECT_LEDGER] code=LEDGER_CAPACITY_EXCEEDED kind=${this.#identity.kind}`);
      }
      throw error;
    }
  }

  #witnessState() {
    return Object.freeze({
      bootEpoch: this.#identity.bootEpoch,
      beginSeq: this.#identity.beginSeq,
      highWaterMs: this.#identity.highWaterMs,
      chainHead: this.#identity.chainHead,
    });
  }

  #writeWitness(witness, label, state) {
    try {
      this.#inject(label, 'before-witness-write');
      writeWitnessSlot(witness, state, this.#durability);
    } catch (error) {
      this.#fail(error);
      throw storeError('LEDGER_PERSIST_FAILED', 'The ledger witness could not be updated.', { cause: error });
    }
  }

  #writeWitnesses(label) {
    const state = this.#witnessState();
    for (const witness of this.#witnesses) this.#writeWitness(witness, label, state);
  }

  // Before the boot step, bring every witness up to the database's current step, so a
  // witness that missed one write (crash or I/O error) never falls two steps behind.
  #resynchronizeWitnesses() {
    const state = this.#witnessState();
    for (const witness of this.#witnesses) {
      if (sameWitnessState(witness.state, state)) continue;
      this.#writeWitness(witness, 'resync', state);
      this.#resynchronizedWitnesses += 1;
    }
  }

  #boot() {
    const nowMs = this.observedNow();
    const committed = this.#transaction('boot', () => {
      const current = this.#statements.selectIdentity.get();
      const bootEpoch = current.boot_epoch + 1;
      const highWaterMs = Math.max(current.high_water_ms, nowMs);
      const chainHead = chainStep(current.chain_head, ['boot', bootEpoch]);
      this.#statements.bootIdentity.run(bootEpoch, highWaterMs, chainHead);
      const recovered = Number(this.#statements.recoverAttempted.run(highWaterMs).changes);
      return { bootEpoch, highWaterMs, chainHead, chainPrev: current.chain_head, recovered };
    });
    Object.assign(this.#identity, { bootEpoch: committed.bootEpoch, highWaterMs: committed.highWaterMs,
      chainHead: committed.chainHead, chainPrev: committed.chainPrev });
    this.#writeWitnesses('boot');
    const pruned = this.prune({ maxBatches: BOOT_PRUNE_MAX_BATCHES });
    this.#bootSummary = Object.freeze({
      bootEpoch: committed.bootEpoch,
      recoveredAttempted: committed.recovered,
      pruned: pruned.pruned,
      resynchronizedWitnesses: this.#resynchronizedWitnesses,
      tornWitnessSlots: Object.freeze(this.#witnesses.map((witness) => witness.tornSlots)),
      // 'ok' when the open ran PRAGMA quick_check; null when the last close was clean.
      quickCheck: this.#quickCheck,
      // Why it ran: 'wal' (a WAL was left beside the database) or 'attempted' (rows the
      // last holder never finished); null when it did not run.
      quickCheckTrigger: this.#quickCheckTrigger,
    });
  }

  // One sequenced step inside the current transaction: begin_seq + 1 and a chain link.
  #advanceSequence(nowMs, stepFields) {
    const current = this.#statements.selectIdentity.get();
    const beginSeq = current.begin_seq + 1;
    const highWaterMs = Math.max(current.high_water_ms, nowMs);
    const chainHead = chainStep(current.chain_head, stepFields(current.boot_epoch, beginSeq));
    this.#statements.sequenceIdentity.run(beginSeq, highWaterMs, chainHead);
    return { bootEpoch: current.boot_epoch, beginSeq, highWaterMs, chainHead, chainPrev: current.chain_head };
  }

  #recordSequence(step, label) {
    Object.assign(this.#identity, { beginSeq: step.beginSeq, highWaterMs: step.highWaterMs,
      chainHead: step.chainHead, chainPrev: step.chainPrev });
    this.#writeWitnesses(label);
  }

  #sourceTerminal(purposeId, sourceKey, sourceTimeMs) {
    if (sourceTimeMs === null) return null;
    if (sourceTimeMs <= this.#identity.cutoverMs) {
      return Object.freeze({ reason: 'cutover', boundaryMs: this.#identity.cutoverMs });
    }
    const row = this.#statements.selectWatermark.get(purposeId, sourceKey);
    if (row && sourceTimeMs <= row.watermark_ms) {
      return Object.freeze({ reason: 'watermark', boundaryMs: row.watermark_ms });
    }
    return null;
  }

  getOperation(purposeId, operationId) {
    return this.#read(() => rowToOperation(this.#statements.selectOperation.get(purposeId, operationId)));
  }

  listOperations(purposeId) {
    return this.#read(() => this.#statements.listOperations.all(purposeId).map(rowToOperation));
  }

  countOperations(purposeId) {
    return this.#read(() => Number(this.#statements.countOperations.get(purposeId).count));
  }

  getWatermark(purposeId, sourceKey) {
    return this.#read(() => {
      const row = this.#statements.selectWatermark.get(purposeId, sourceKey);
      return row ? row.watermark_ms : null;
    });
  }

  // Read-only query: a recorded row decides; otherwise a source time at or below the
  // cutover or its (purpose, source_key) watermark is terminal without any write.
  inspectOperation({ purposeId, operationId, sourceKey, sourceTimeMs = null }) {
    const purpose = requireToken(purposeId, 'purposeId', 64);
    const operation = this.getOperation(purpose, requireToken(operationId, 'operationId'));
    if (operation) return Object.freeze({ kind: 'recorded', operation });
    const key = requireText(sourceKey, 'sourceKey', 1_024);
    const time = optionalTime(sourceTimeMs, 'sourceTimeMs');
    const terminal = this.#read(() => this.#sourceTerminal(purpose, key, time));
    if (terminal) return Object.freeze({ kind: 'terminal', ...terminal });
    return Object.freeze({ kind: 'absent' });
  }

  findMergeHolder({ purposeId, mergeKey, nowMs }) {
    return this.#read(() => {
      const row = this.#statements.selectMerge.get(purposeId, mergeKey, nowMs);
      return row ? Object.freeze({ operationId: row.operation_id, mergeWindowUntilMs: row.merge_window_until_ms }) : null;
    });
  }

  countBudget({ purposeId, target, nowMs, windowMs }) {
    return this.#read(() => Number(this.#statements.countBudget.get(purposeId, target, nowMs - windowMs, nowMs).count));
  }

  begin(input = {}) {
    const record = normalizeOperationInput(input);
    this.#assertWritable();
    this.#maybePrune();
    const nowMs = this.observedNow();
    const step = this.#growthTransaction('begin', () => {
      const existing = this.#statements.selectOperation.get(record.purposeId, record.operationId);
      if (existing) {
        if (existing.binding_digest !== record.bindingDigest) {
          throw storeError('LEDGER_BINDING_CONFLICT', 'The operation ID was replayed with a different binding.');
        }
        throw storeError('LEDGER_TRANSITION_REJECTED', 'The operation was already attempted.');
      }
      const terminal = this.#sourceTerminal(record.purposeId, record.sourceKey, record.sourceTimeMs);
      if (terminal) {
        throw storeError('LEDGER_SOURCE_TERMINAL', 'The source is already terminal by cutover or watermark.',
          { detail: terminal });
      }
      const advanced = this.#advanceSequence(nowMs, (bootEpoch, beginSeq) => ['begin', bootEpoch, beginSeq,
        record.purposeId, record.operationId, record.bindingDigest]);
      this.#statements.insertOperation.run(record.purposeId, record.operationId, record.sourceKey,
        record.sourceTimeMs, record.bindingDigest, record.bindingJson, record.generation, record.target,
        record.mergeKey, record.mergeWindowUntilMs, record.budgetCharged ? 1 : 0, record.budgetReservedAtMs,
        advanced.bootEpoch, advanced.beginSeq, record.claimedAtMs, nowMs);
      return advanced;
    });
    this.#recordSequence(step, 'begin');
    return this.getOperation(record.purposeId, record.operationId);
  }

  // Durably decides that an operation is never sent. One BEGIN IMMEDIATE transaction
  // inserts the row as attempted and settles it as not_sent; it is a sequenced step of its
  // own ('decide': begin_seq + 1, chain link) and returns only after the commit and every
  // witness write and fsync. A crash before the commit leaves no row; a crash after it
  // leaves the database one step ahead of the witnesses, which the next open accepts and
  // resynchronizes. The row is terminal from the start, so boot recovery never touches it.
  //
  // Nothing is written when the operation already has a row ({ kind: 'existing' }; the
  // same ID with another binding is LEDGER_BINDING_CONFLICT) or when its source is already
  // terminal by cutover or watermark ({ kind: 'terminal' }).
  recordDecision(input = {}) {
    const record = normalizeOperationInput(input);
    const resultCode = requireToken(input.resultCode, 'resultCode', 64);
    const resultJson = normalizeResultJson(input.resultJson);
    this.#assertWritable();
    const prior = this.#read(() => {
      const existing = this.#statements.selectOperation.get(record.purposeId, record.operationId);
      if (existing) {
        if (existing.binding_digest !== record.bindingDigest) {
          throw storeError('LEDGER_BINDING_CONFLICT', 'The operation ID was replayed with a different binding.');
        }
        return Object.freeze({ kind: 'existing', operation: rowToOperation(existing) });
      }
      const terminal = this.#sourceTerminal(record.purposeId, record.sourceKey, record.sourceTimeMs);
      return terminal ? Object.freeze({ kind: 'terminal', ...terminal }) : null;
    });
    if (prior) return prior;
    this.#maybePrune();
    const nowMs = this.observedNow();
    const step = this.#growthTransaction('decide', () => {
      // Re-checked under the write lock; the reads above ran outside the transaction.
      if (this.#statements.selectOperation.get(record.purposeId, record.operationId)) {
        throw storeError('LEDGER_TRANSITION_REJECTED', 'The operation was recorded concurrently.');
      }
      if (this.#sourceTerminal(record.purposeId, record.sourceKey, record.sourceTimeMs)) {
        throw storeError('LEDGER_SOURCE_TERMINAL', 'The source became terminal concurrently.');
      }
      const advanced = this.#advanceSequence(nowMs, (bootEpoch, beginSeq) => ['decide', bootEpoch, beginSeq,
        record.purposeId, record.operationId, record.bindingDigest, resultCode]);
      this.#statements.insertOperation.run(record.purposeId, record.operationId, record.sourceKey,
        record.sourceTimeMs, record.bindingDigest, record.bindingJson, record.generation, record.target,
        record.mergeKey, record.mergeWindowUntilMs, record.budgetCharged ? 1 : 0, record.budgetReservedAtMs,
        advanced.bootEpoch, advanced.beginSeq, record.claimedAtMs, nowMs);
      const settled = Number(this.#statements.finishOperation.run('not_sent', nowMs, resultCode, resultJson,
        resultJson === null ? null : sha256Hex(resultJson), record.purposeId, record.operationId).changes);
      if (settled !== 1) throw storeError('LEDGER_PERSIST_FAILED', 'The decision row could not be settled.');
      return advanced;
    });
    this.#recordSequence(step, 'decide');
    return Object.freeze({ kind: 'recorded', operation: this.getOperation(record.purposeId, record.operationId) });
  }

  // Rows of one purpose whose attempt started after sinceMs and that may have reached the
  // network: attempted, confirmed, unknown, and rejected. not_sent rows never count. Read
  // only; it scans that purpose's rows through the primary-key index.
  countAttemptsSince({ purposeId, sinceMs } = {}) {
    const purpose = requireToken(purposeId, 'purposeId', 64);
    const since = requireTime(sinceMs, 'sinceMs');
    return this.#read(() => Number(this.#statements.countAttempts.get(purpose, since).count));
  }

  finish(input = {}) {
    const purposeId = requireToken(input.purposeId, 'purposeId', 64);
    const operationId = requireToken(input.operationId, 'operationId');
    const generation = input.generation;
    if (!TERMINAL_STATES.includes(input.state)) throw invalid('Terminal state is invalid.');
    const resultCode = requireToken(input.resultCode, 'resultCode', 64);
    const resultJson = input.resultJson === undefined || input.resultJson === null ? null : input.resultJson;
    if (resultJson !== null && (typeof resultJson !== 'string' || !resultJson ||
        Buffer.byteLength(resultJson) > MAX_RESULT_JSON_BYTES)) {
      throw invalid('resultJson is invalid.');
    }
    this.#assertWritable();
    const nowMs = this.observedNow();
    this.#transaction('finish', () => {
      const row = this.#statements.selectOperation.get(purposeId, operationId);
      if (!row || row.state !== 'attempted' || row.generation !== generation ||
          row.boot_epoch !== this.#identity.bootEpoch) {
        throw storeError('LEDGER_TRANSITION_REJECTED', 'Only the active attempted generation can finish.');
      }
      this.#statements.finishOperation.run(input.state, nowMs, resultCode, resultJson,
        resultJson === null ? null : sha256Hex(resultJson), purposeId, operationId);
      this.#statements.highWaterIdentity.run(nowMs);
    });
    if (nowMs > this.#identity.highWaterMs) this.#identity.highWaterMs = nowMs;
    return this.getOperation(purposeId, operationId);
  }

  getReactionFence(purposeId, guildId) {
    return this.#read(() => rowToFence(this.#statements.selectFence.get(purposeId, guildId)));
  }

  listReactionFences(purposeId) {
    return this.#read(() => this.#statements.listFences.all(purposeId).map(rowToFence));
  }

  // Opening, moving, or reopening a fence is a sequenced step (begin_seq + 1, chain link,
  // witness write), so a restored older fence state is caught as a rollback.
  putReactionFence(input = {}) {
    const fence = Object.freeze({
      purposeId: requireToken(input.purposeId, 'purposeId', 64),
      guildId: requireSnowflake(input.guildId, 'guildId'),
      generation: requireCount(input.generation, 'generation'),
      channelId: requireSnowflake(input.channelId, 'channelId'),
      sessionKey: requireText(input.sessionKey, 'sessionKey', 300),
      sourceFence: HEX64.test(input.sourceFence || '') ? input.sourceFence
        : (() => { throw invalid('sourceFence is invalid.'); })(),
    });
    const maximum = input.maxFences === undefined ? Infinity : input.maxFences;
    if (maximum !== Infinity && (!Number.isSafeInteger(maximum) || maximum < 1)) throw invalid('maxFences is invalid.');
    this.#assertWritable();
    const nowMs = this.observedNow();
    const step = this.#growthTransaction('put-reaction-fence', () => {
      const current = this.#statements.selectFence.get(fence.purposeId, fence.guildId);
      if (current && fence.generation <= current.generation) {
        throw storeError('LEDGER_TRANSITION_REJECTED', 'Reaction fence generations must increase.');
      }
      if (!current && Number(this.#statements.countFences.get(fence.purposeId).count) >= maximum) {
        throw storeError('LEDGER_CAPACITY_EXCEEDED', 'Reaction fence capacity is full.', { detail: { reason: 'fences' } });
      }
      const advanced = this.#advanceSequence(nowMs, (bootEpoch, beginSeq) => ['fence', bootEpoch, beginSeq,
        fence.purposeId, fence.guildId, fence.generation, 1, fence.sourceFence]);
      if (current) {
        this.#statements.updateFence.run(fence.generation, 1, fence.channelId, fence.sessionKey, fence.sourceFence,
          advanced.bootEpoch, advanced.beginSeq, nowMs, fence.purposeId, fence.guildId);
      } else {
        this.#statements.insertFence.run(fence.purposeId, fence.guildId, fence.generation, 1, fence.channelId,
          fence.sessionKey, fence.sourceFence, advanced.bootEpoch, advanced.beginSeq, nowMs);
      }
      return advanced;
    });
    this.#recordSequence(step, 'put-reaction-fence');
    return this.getReactionFence(fence.purposeId, fence.guildId);
  }

  closeReactionFence(input = {}) {
    const purposeId = requireToken(input.purposeId, 'purposeId', 64);
    const guildId = requireSnowflake(input.guildId, 'guildId');
    const generation = input.generation;
    this.#assertWritable();
    const nowMs = this.observedNow();
    const step = this.#transaction('close-reaction-fence', () => {
      const current = this.#statements.selectFence.get(purposeId, guildId);
      if (!current || current.generation !== generation || current.open !== 1) {
        throw storeError('LEDGER_TRANSITION_REJECTED', 'The reaction fence generation is stale or already closed.');
      }
      const advanced = this.#advanceSequence(nowMs, (bootEpoch, beginSeq) => ['fence', bootEpoch, beginSeq,
        purposeId, guildId, current.generation, 0, current.source_fence]);
      this.#statements.updateFence.run(current.generation, 0, current.channel_id, current.session_key,
        current.source_fence, advanced.bootEpoch, advanced.beginSeq, nowMs, purposeId, guildId);
      return advanced;
    });
    this.#recordSequence(step, 'close-reaction-fence');
    return this.getReactionFence(purposeId, guildId);
  }

  #maybePrune() {
    this.#beginsSincePrune += 1;
    if (this.#beginsSincePrune < PRUNE_EVERY_BEGINS) return;
    this.#beginsSincePrune = 0;
    this.prune({ maxBatches: 1 });
  }

  // Deletes terminal rows whose terminal time is older than the retention period. Each
  // batch is one transaction that first raises the watermark of every affected
  // (purpose, source_key) to the newest pruned source time.
  prune({ retentionMs = this.retentionMs, maxBatches = Infinity, batchRows = this.pruneBatchRows } = {}) {
    if (!Number.isSafeInteger(retentionMs) || retentionMs < 0 || !Number.isSafeInteger(batchRows) || batchRows < 1 ||
        !(maxBatches === Infinity || (Number.isSafeInteger(maxBatches) && maxBatches >= 1))) {
      throw invalid('Prune options are invalid.');
    }
    this.#assertWritable();
    const nowMs = this.observedNow();
    const cutoff = nowMs - retentionMs;
    let pruned = 0;
    let batches = 0;
    let watermarks = 0;
    let complete = false;
    while (batches < maxBatches) {
      const rows = this.#read(() => this.#statements.selectPrunable.all(cutoff, batchRows));
      if (!rows.length) {
        complete = true;
        break;
      }
      watermarks += this.#transaction('prune', () => {
        const maxima = new Map();
        for (const row of rows) {
          const key = `${row.purpose_id}\u0000${row.source_key}`;
          const current = maxima.get(key);
          if (!current || row.source_time_ms > current.sourceTimeMs) {
            maxima.set(key, { purposeId: row.purpose_id, sourceKey: row.source_key, sourceTimeMs: row.source_time_ms });
          }
        }
        for (const { purposeId, sourceKey, sourceTimeMs } of maxima.values()) {
          if (this.#statements.selectWatermark.get(purposeId, sourceKey)) {
            this.#statements.raiseWatermark.run(sourceTimeMs, nowMs, purposeId, sourceKey);
          } else {
            this.#statements.insertWatermark.run(purposeId, sourceKey, sourceTimeMs, nowMs);
          }
        }
        for (const row of rows) this.#statements.deletePrunable.run(row.row_id, cutoff);
        return maxima.size;
      });
      pruned += rows.length;
      batches += 1;
      if (rows.length < batchRows) {
        complete = true;
        break;
      }
    }
    return Object.freeze({ pruned, batches, watermarks, complete });
  }

  // A consistent copy of the ledger written to targetPath (absolute, must not exist) through this
  // store's own connection, for a backup running in the process that holds it. VACUUM INTO reads
  // one transaction, so the copy includes every committed step still only in the -wal, and no
  // descriptor of the ledger file is opened (see OPEN_DATABASES). The copy is then switched to
  // WAL, so it passes the header check and restores as a ledger, and flushed. It runs on the
  // calling thread like every other store call, so it never falls between two statements of a
  // transition. A failed copy leaves nothing at targetPath and throws LEDGER_SNAPSHOT_FAILED.
  exportSnapshot(targetPath) {
    this.#assertOpen();
    const target = requireAbsolutePath(targetPath, 'snapshot');
    if (Object.values(this.#locations).some((location) => pathIdentity(location) === pathIdentity(target))) {
      throw invalid('The snapshot path must not be the ledger or one of its companion files.');
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) assertAbsent(`${target}${suffix}`, 'snapshot');
    try {
      this.#db.prepare('VACUUM INTO ?').run(target);
      const copy = new DatabaseSync(target, { timeout: 0, enableDoubleQuotedStringLiterals: false, allowExtension: false });
      try {
        copy.exec('PRAGMA locking_mode = EXCLUSIVE');
        const journal = copy.prepare('PRAGMA journal_mode = WAL').get();
        if (String(journal?.journal_mode || '').toLowerCase() !== 'wal') throw new Error('WAL journaling is unavailable.');
      } finally {
        copy.close();
      }
      if (lstatOrNull(`${target}-wal`, 'snapshot')) throw new Error('The snapshot kept a WAL file.');
      const descriptor = fs.openSync(target, 'r+');
      try {
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    } catch (error) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${target}${suffix}`, { force: true });
      throw storeError('LEDGER_SNAPSHOT_FAILED', 'The ledger snapshot could not be written.', { cause: error });
    }
    return Object.freeze({ path: target });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#purposes.clear();
    closeWitnessDescriptors(this.#witnesses);
    // Closing checkpoints the WAL into the database file and releases the exclusive lock.
    try { this.#db.close(); } catch {}
    if (this.#registryKey) OPEN_DATABASES.delete(this.#registryKey);
  }
}

// For a backup running in this process: when this process holds the ledger at filePath open,
// writes a snapshot of it to targetPath through the holding store (LedgerStore#exportSnapshot)
// and returns { path }; otherwise returns null and touches nothing, and the caller may read the
// file the way it reads any SQLite file this process does not hold. Only lstat is used to find
// the store. A held ledger whose snapshot fails throws, so the caller never falls back to
// reading its file (that would drop the lock, see OPEN_DATABASES).
function snapshotOpenLedger(filePath, targetPath) {
  const { databasePath } = storeLocations(filePath);
  const stat = lstatOrNull(databasePath, 'database', { bigint: true });
  if (!stat || !stat.isFile()) return null;
  const registryKey = `${stat.dev}:${stat.ino}`;
  if (!OPEN_DATABASES.has(registryKey)) return null;
  const store = OPEN_DATABASES.get(registryKey);
  if (!store) {
    throw storeError('LEDGER_IN_USE', 'This process is still opening this ledger.',
      { retryable: true, detail: { reason: 'same-process' } });
  }
  return store.exportSnapshot(targetPath);
}

function normalizeCommonOptions(options) {
  const locations = storeLocations(options.filePath);
  const witnessPaths = normalizeWitnessPaths(options.witnessPaths, locations);
  if (!LEDGER_KINDS.includes(options.kind)) throw invalid('Ledger kind is invalid.');
  return { locations, witnessPaths, kind: options.kind, durability: normalizeDurability(options.durability) };
}

// Creates a new, empty ledger file plus its witnesses. Every target must be absent. The
// test-only faultInjector is called with label 'create' and phase 'after-database' (the
// identity row is committed, no witness exists yet) and 'after-witness' (after each
// witness file).
function createLedgerStore(options = {}) {
  const { locations, witnessPaths, kind, durability } = normalizeCommonOptions(options);
  const faultInjector = normalizeFaultInjector(options.faultInjector);
  const inject = (phase) => { if (faultInjector) faultInjector({ label: 'create', phase }); };
  const identity = Object.freeze({
    ledgerId: requireToken(options.ledgerId, 'ledgerId', 128),
    kind,
    botId: requireSnowflake(options.botId, 'botId'),
    ownerId: kind === 'owner' ? requireSnowflake(options.ownerId, 'ownerId')
      : options.ownerId === undefined || options.ownerId === null ? null : requireSnowflake(options.ownerId, 'ownerId'),
    runtimeMode: RUNTIME_MODES.includes(options.runtimeMode) ? options.runtimeMode
      : (() => { throw invalid('runtimeMode is invalid.'); })(),
    genesisMs: requireTime(options.genesisMs, 'genesisMs'),
    cutoverMs: requireTime(options.cutoverMs, 'cutoverMs'),
  });
  if (identity.ownerId !== null && identity.ownerId === identity.botId) throw invalid('Bot and Owner IDs must differ.');
  assertRealDirectory(path.dirname(locations.databasePath), 'database-directory');
  for (const [role, candidate] of [['database', locations.databasePath], ['wal', locations.walPath],
    ['shm', locations.shmPath], ['journal', locations.journalPath]]) assertAbsent(candidate, role);
  for (const witnessPath of witnessPaths) {
    assertRealDirectory(path.dirname(witnessPath), 'witness-directory');
    assertAbsent(witnessPath, 'witness');
  }
  const genesisChain = chainGenesis(identity, crypto.randomBytes(16).toString('hex'));
  const db = openDatabase(locations.databasePath, { create: true, durability });
  try {
    // Enabling WAL already writes a header page, so emptiness is judged by schema and header.
    if (Number(db.prepare('SELECT COUNT(*) AS count FROM sqlite_schema').get()?.count) !== 0 ||
        Number(db.prepare('PRAGMA application_id').get()?.application_id) !== 0 ||
        Number(db.prepare('PRAGMA user_version').get()?.user_version) !== 0) {
      throw storeError('LEDGER_EXISTS', 'The ledger database appeared during creation.');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      for (const object of SCHEMA) db.exec(object.sql);
      db.prepare(`INSERT INTO identity (singleton, ledger_id, kind, format, bot_id, owner_id, runtime_mode,
        genesis_ms, cutover_ms, boot_epoch, begin_seq, high_water_ms, chain_head, chain_prev)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`)
        .run(identity.ledgerId, identity.kind, STORE_FORMAT, identity.botId, identity.ownerId, identity.runtimeMode,
          identity.genesisMs, identity.cutoverMs, identity.genesisMs, genesisChain, genesisChain);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    inject('after-database');
    const identityDigest = witnessIdentityDigest(identity);
    for (const witnessPath of witnessPaths) {
      createWitnessFile(witnessPath, identityDigest,
        { bootEpoch: 0, beginSeq: 0, highWaterMs: identity.genesisMs, chainHead: genesisChain }, durability);
      inject('after-witness');
    }
  } catch (error) {
    try { db.close(); } catch {}
    throw sqliteFailure(error, 'The ledger could not be created.');
  }
  try { db.close(); } catch (error) { throw sqliteFailure(error, 'The new ledger could not be closed cleanly.'); }
  if (durability === DURABILITY_FULL) fsyncDirectory(path.dirname(locations.databasePath));
  return Object.freeze({ ...locations, witnessPaths, identity });
}

// Opens an existing ledger, verifies identity and witness continuity, resynchronizes the
// witnesses, advances the boot epoch, recovers attempted rows to unknown, and prunes a
// bounded amount of old history.
function openLedgerStore(options = {}) {
  const { locations, witnessPaths, kind, durability } = normalizeCommonOptions(options);
  const expected = normalizeExpected(options.expected, kind);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const faultInjector = normalizeFaultInjector(options.faultInjector);
  const logger = normalizeLogger(options.logger);
  const softLimitBytes = options.softLimitBytes === undefined ? SOFT_LIMIT_BYTES : options.softLimitBytes;
  const retentionMs = options.retentionMs === undefined ? RETENTION_MS : options.retentionMs;
  const acceleratedRetentionMs = options.acceleratedRetentionMs === undefined
    ? ACCELERATED_RETENTION_MS : options.acceleratedRetentionMs;
  const acceleratedPruneMaxBatches = options.acceleratedPruneMaxBatches === undefined
    ? ACCELERATED_PRUNE_MAX_BATCHES : options.acceleratedPruneMaxBatches;
  const pruneBatchRows = options.pruneBatchRows === undefined ? PRUNE_BATCH_ROWS : options.pruneBatchRows;
  for (const [name, value] of [['softLimitBytes', softLimitBytes], ['retentionMs', retentionMs],
    ['acceleratedRetentionMs', acceleratedRetentionMs], ['acceleratedPruneMaxBatches', acceleratedPruneMaxBatches],
    ['pruneBatchRows', pruneBatchRows]]) {
    requireCount(value, name);
  }
  return LedgerStore.open({ locations, witnessPaths, kind, expected, now, durability, faultInjector, logger,
    softLimitBytes, retentionMs, acceleratedRetentionMs, acceleratedPruneMaxBatches, pruneBatchRows });
}

module.exports = {
  ACCELERATED_PRUNE_MAX_BATCHES,
  ACCELERATED_RETENTION_MS,
  APPLICATION_ID,
  DURABILITY_FULL,
  DURABILITY_UNSAFE_NO_SYNC,
  DURABLE_STATES,
  LEDGER_KINDS,
  LedgerStore,
  LedgerStoreError,
  MAX_BINDING_JSON_BYTES,
  MAX_RESULT_JSON_BYTES,
  PRUNE_BATCH_ROWS,
  RETENTION_MS,
  RUNTIME_MODES,
  SCHEMA_VERSION,
  SOFT_LIMIT_BYTES,
  STATEMENT_SQL,
  STORE_FORMAT,
  TERMINAL_STATES,
  WITNESS_BYTES,
  WITNESS_SLOT_BYTES,
  CAPACITY_RELIEF_INTERVAL_MS,
  assertTestOnlyOption,
  classifyPathLocality,
  createLedgerStore,
  fsyncDirectory,
  inspectLedgerStore,
  inspectWitnessFile,
  isRemotePath,
  openLedgerStore,
  readWitness,
  renameWithRetry,
  snapshotOpenLedger,
  storeLocations,
  witnessIdentityDigest,
};

'use strict';

/*
 * Thin compatibility facade over the format-2 ledger store (./ledgerStore.js).
 *
 * The method names and replay semantics callers already use are kept. What changed:
 * - Only dispatch attempts are durable: beginDispatch writes "attempted" and finish writes
 *   the terminal state. claim/renew are in-memory leases, and pre-dispatch decisions
 *   (suppress, merge and budget suppression, finalizeUnattempted, finalizeClaim,
 *   releasePreparation) are kept in a bounded in-memory map and never write.
 * - Those decisions are forgotten on restart, and inside one process the map holds at
 *   most MAX_VOLATILE_OPERATIONS entries. When it is full, entries are evicted oldest
 *   first in three tiers: settled decisions (final, suppressed_*), then preparation
 *   failures, then claims whose lease expired more than STALE_CLAIM_AFTER_MS ago. Either
 *   way the same unsent operation can later be claimed and sent once (a late send, never
 *   a duplicate), so the two-preparation limit only holds while its entry is kept. If
 *   only live claims remain, a new claim fails closed with SIDE_EFFECT_CAPACITY_EXCEEDED,
 *   while other decisions are still returned but not remembered. An attempted operation
 *   is never retried, because it becomes unknown at boot.
 * - A released preparation (prepare_failed) may be claimed again once
 *   PREPARE_RETRY_AFTER_MS has passed; the second counted failure settles it as final. A
 *   preparation whose begin was refused only for capacity (SIDE_EFFECT_CAPACITY_EXCEEDED)
 *   is not counted: nothing was attempted, and the same operation is retried after the
 *   same wait.
 * - Every claim and re-claim takes its generation from one counter per handle, so a
 *   generation is never handed out twice: a holder whose claim expired, was re-claimed,
 *   or was evicted can never begin, renew, release, or finalize a later holder's claim.
 * - The ledger file is a SQLite database held with an exclusive lock that disappears
 *   with the owning process, so a crash no longer leaves a lock file behind.
 * - quarantine(reason) writes and fsyncs an explicit marker file at once; a failed
 *   reaction-fence write quarantines the ledger by itself, and close({ retainLock: true })
 *   writes the marker again as a backup. The marker blocks every later open until it is
 *   removed by hand, and it is never created by a crash.
 * - A quarantine is kept in up to three independent places: the marker beside the
 *   ledger, a stamp beside the external continuity witness (<witness>.quarantine.json),
 *   and, through the optional onQuarantine hook, the coin database registration. The
 *   first two are written synchronously; the call fails (QUARANTINE_PERSIST_FAILED) only
 *   when neither could be written. The hook is asynchronous; if it fails as well, the
 *   quarantine survives nowhere and LEDGER_QUARANTINE_UNPERSISTED is logged, so an
 *   automatic restart would enable the purpose again (set XIAOJI_PROTECTED_EFFECTS=off).
 * - recordNotSent is the durable "never sent" decision (LedgerStore.recordDecision): it
 *   returns only after the commit and every witness fsync. finish() settles only an
 *   attempt that may have reached the network (confirmed, unknown, rejected); final and
 *   not_sent are refused (SIDE_EFFECT_OUTCOME_INVALID), so a durable not_sent always
 *   means "certainly never sent".
 * - The initializers can stage a new ledger under <final>.creating names (the receipt
 *   already names the final paths); commitStagedLedger then renames the anchor, the
 *   witness, the receipt, and the database last, so the database rename is the commit
 *   point. openRegisteredLedger opens a ledger from its coin database registration
 *   (paths, receipt SHA-256, identity, and the last recorded counters), never from env.
 */

const path = require('node:path');
const defaultLogger = require('../../utils/logger');
const {
  LedgerStoreError,
  fsyncDirectory,
  openLedgerStore,
} = require('./ledgerStore');
const {
  BUDGET_WINDOWS,
  CREATED_BY_BOOTSTRAP,
  DEFAULT_LEASE_MS,
  DEFAULT_QUARANTINE_REASON,
  FORMAT_VERSION,
  LEGACY_STATUS,
  MAX_BINDING_BYTES,
  MAX_LEDGER_BYTES,
  MAX_PREPARE_FAILURES,
  MAX_QUARANTINE_FLAG_ATTEMPTS,
  MAX_REACTION_FENCES,
  MAX_REACTION_FENCE_BYTES,
  MAX_RECEIPT_BYTES,
  MAX_RESULT_BYTES,
  MAX_SOURCE_KEY_LENGTH,
  MAX_VOLATILE_OPERATIONS,
  MERGE_WINDOW_MS,
  OUTCOME_STATES,
  OWNER_BUDGET_POLICIES,
  OWNER_BUDGET_TARGET_SUFFIXES,
  OWNER_MERGE_WINDOWS_MS,
  OWNER_PURPOSE_ID,
  PREPARE_RETRY_AFTER_MS,
  PUBLIC_PURPOSES,
  QUARANTINE_STAMP_SUFFIX,
  SAFE_TOKEN,
  SNOWFLAKE,
  STAGING_SUFFIX,
  STALE_CLAIM_AFTER_MS,
  mergeWindowMsFor,
} = require('./sideEffectRules');
const {
  STORE_REJECTIONS,
  SideEffectLedgerError,
  describeErrorCause,
  fail,
  mapLedgerError,
  normalizeFacadeFaultInjector,
  storeFaultBridge,
  withStoreErrors,
} = require('./sideEffectErrors');
const {
  bindingParts,
  digest,
  normalizeBinding,
  normalizeNotificationIdentity,
  normalizePublicPurposeExpectation,
  normalizePublicPurposeIdentity,
  normalizeReactionFence,
  requiredText,
  requiredToken,
  stableJson,
} = require('./sideEffectInputChecks');
const {
  assertLocalPaths,
  identity,
  lstat,
  parseJson,
  pathsFor,
  quarantineStampPathFor,
  readBoundedRegularFile,
  writeNewDurableFile,
} = require('./sideEffectFiles');
const {
  commitStagedLedger,
  initializePublicPurposeLedger,
  initializeSideEffectLedger,
  stagedPathOf,
} = require('./sideEffectCreation');
const {
  normalizeRegisteredExpectation,
  normalizeRegisteredPaths,
  readProvenance,
  receiptContinuityWitness,
  validateCommonReceipt,
  validateRegisteredReceipt,
} = require('./sideEffectReceipts');

function fenceView(fence) {
  return {
    generation: fence.generation,
    open: fence.open,
    channelId: fence.channelId,
    sessionKey: fence.sessionKey,
    sourceFence: fence.sourceFence,
  };
}

function isWithin(now, timestamp, windowMs) {
  return Number.isSafeInteger(timestamp) && timestamp <= now && now - timestamp < windowMs;
}

function durableView(record) {
  const view = {
    ...record.binding,
    bindingDigest: record.bindingDigest,
    bindingBytes: record.bindingBytes,
    status: LEGACY_STATUS[record.state],
    state: record.state,
    durable: true,
    generation: record.generation,
    observedAtMs: record.claimedAtMs,
    claimedAtMs: record.claimedAtMs,
    leaseUntilMs: null,
    attemptedAtMs: record.attemptedAtMs,
    finishedAtMs: record.finishedAtMs,
    mergeWindowUntilMs: record.mergeWindowUntilMs,
    budgetCharged: record.budgetCharged,
    budgetReservedAtMs: record.budgetReservedAtMs,
    resultCode: record.resultCode,
  };
  if (record.resultDigest !== null) {
    view.result = record.result;
    view.resultDigest = record.resultDigest;
  }
  return view;
}

function volatileView(entry) {
  return {
    ...entry.binding,
    status: entry.status,
    state: null,
    durable: false,
    generation: entry.generation,
    observedAtMs: entry.observedAtMs,
    claimedAtMs: entry.claimedAtMs ?? null,
    leaseUntilMs: entry.leaseUntilMs ?? null,
    attemptedAtMs: null,
    finishedAtMs: entry.finishedAtMs ?? null,
    mergeWindowUntilMs: entry.mergeWindowUntilMs ?? null,
    budgetCharged: entry.budgetCharged === true,
    budgetReservedAtMs: entry.budgetReservedAtMs ?? null,
    prepareFailures: entry.prepareFailures ?? 0,
    retryNotBeforeMs: entry.retryNotBeforeMs ?? null,
    resultCode: entry.resultCode ?? null,
  };
}

class SideEffectLedger {
  #store;
  #purposeId;
  #releasePurpose;
  #ownsStore;
  #faultInjector;
  #logger;
  #volatile = new Map();
  // The only source of claim generations on this handle. Every claim and re-claim (after
  // an expired lease or a released preparation) takes the next value, so no generation is
  // ever handed out twice, whatever was evicted or re-claimed before: a holder whose claim
  // expired, was replaced, or was evicted can never begin, renew, release, or finalize a
  // later holder's claim. The counter only grows; gaps are harmless.
  #lastGeneration = 0;
  #closed = false;
  #failed = false;
  #quarantined = false;
  #quarantineReason = null;
  #quarantineWritten = false;
  #quarantineFailure = null;
  #quarantineRequestedAtMs = null;
  #quarantineStampPath = null;
  #onQuarantine = null;
  #quarantineFlag = null;
  #quarantineFlagAttempts = 0;
  #quarantineFlagRetryQueued = false;
  #quarantinePersisted = { marker: false, stamp: false, registration: null };

  constructor({ store, purposeId, locations, provenance, continuityWitness = null, faultInjector = null,
    logger = defaultLogger, ownsStore = true, quarantineStampPath = null, onQuarantine = null } = {}) {
    this.#store = store;
    this.#purposeId = requiredToken(purposeId, 'purposeId', 64);
    this.#releasePurpose = withStoreErrors(() => store.attachPurpose(this.#purposeId));
    this.#ownsStore = ownsStore;
    this.#faultInjector = faultInjector;
    this.#logger = logger || defaultLogger;
    this.#quarantineStampPath = quarantineStampPath;
    this.#onQuarantine = typeof onQuarantine === 'function' ? onQuarantine : null;
    this.locations = locations;
    this.provenance = Object.freeze({ ...provenance });
    this.continuityWitness = continuityWitness;
  }

  get closed() { return this.#closed; }

  // True once the handle can no longer be trusted: a persistence fault, an unreadable or
  // corrupt file seen by any read, or a quarantine.
  get failed() { return this.#failed || this.#quarantined || this.#store.failed; }

  get quarantined() { return this.#quarantined; }

  // The last error that stopped the quarantine marker from being written, if any.
  get quarantineFailure() { return this.#quarantineFailure; }

  get purposeId() { return this.#purposeId; }

  get ledgerId() { return this.#store.identity.ledgerId; }

  // Counters and chain head of the last committed step, from memory (no file access).
  get identityCounters() { return this.#store.identityCounters; }

  // Where this handle's quarantine has been made durable: marker and stamp (null when the
  // ledger has no external witness) are written synchronously; registration is true or
  // false once the onQuarantine hook settled, and null before that or without a hook.
  get quarantinePersistence() {
    return Object.freeze({
      marker: this.#quarantinePersisted.marker,
      stamp: this.#quarantineStampPath ? this.#quarantinePersisted.stamp : null,
      registration: this.#quarantinePersisted.registration,
    });
  }

  // Settles with true or false once the onQuarantine hook finished, including the one
  // retry close() may add (null without a hook or before any quarantine). Never rejects.
  get quarantineFlag() { return this.#quarantineFlag; }

  // The soft size limit of the underlying store (512 MiB by default).
  get maximumLedgerBytes() { return this.#store.softLimitBytes; }

  set maximumLedgerBytes(value) {
    if (!Number.isSafeInteger(value) || value < 1) fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'Ledger size limit is invalid.');
    this.#store.softLimitBytes = value;
  }

  storageBytes() {
    return this.#read(() => this.#store.usedBytes());
  }

  getStoreStatsForTests() {
    return this.#read(() => this.#store.stats());
  }

  assertUsable() {
    if (this.#closed) fail('SIDE_EFFECT_LEDGER_CLOSED', 'Ledger is closed.');
    if (this.#quarantined) fail('SIDE_EFFECT_LEDGER_QUARANTINED', 'Ledger is quarantined and requires manual review.');
    if (this.failed) fail('SIDE_EFFECT_LEDGER_FAILED', 'Ledger is fail-closed after a persistence fault.');
  }

  // Disables this ledger at once and durably: the handle stops accepting work before
  // anything else happens (an invalid reason falls back to the default instead of
  // throwing), then the marker beside the ledger and the stamp beside its external witness
  // are written and fsynced, and the onQuarantine hook (if any) is asked to record the
  // quarantine in the registration. Any one of them blocks every later open
  // (SIDE_EFFECT_LEDGER_QUARANTINED, or LEDGER_QUARANTINED at bootstrap) until an operator
  // releases it. If neither file could be written, the failure is logged, recorded in
  // quarantineFailure, and thrown; the handle stays disabled either way.
  quarantine(reason = DEFAULT_QUARANTINE_REASON) {
    this.#quarantined = true;
    const candidate = typeof reason === 'string' ? reason.trim() : '';
    const normalized = candidate && candidate.length <= 64 && SAFE_TOKEN.test(candidate)
      ? candidate : DEFAULT_QUARANTINE_REASON;
    this.#quarantineReason ||= normalized;
    let failure = null;
    try {
      this.#writeQuarantineRecords();
    } catch (error) {
      failure = error;
    }
    this.#requestQuarantineFlag();
    if (failure) throw failure;
    return Object.freeze({ kind: 'quarantined', reason: this.#quarantineReason });
  }

  #quarantineTargets() {
    return [['marker', this.locations?.retainedLockPath], ['stamp', this.#quarantineStampPath]]
      .filter(([, filePath]) => typeof filePath === 'string' && filePath);
  }

  // Writes the marker and the stamp independently, so one failing never stops the other.
  #writeQuarantineRecords() {
    const targets = this.#quarantineTargets();
    const failures = [];
    if (!targets.length) failures.push(['marker', new Error('No quarantine marker path is configured.')]);
    for (const [target, filePath] of targets) {
      try {
        this.#inject('quarantine', 'before-quarantine-write', { target });
        if (lstat(filePath)) {
          // Any entry already at the path blocks every later open; flush its directory
          // entry so it survives a crash as well.
          fsyncDirectory(path.dirname(filePath));
        } else {
          writeNewDurableFile(filePath, Buffer.from(`${JSON.stringify({
            formatVersion: FORMAT_VERSION,
            ledgerId: this.#safeLedgerId(),
            purposeId: this.#purposeId,
            reason: this.#quarantineReason,
            record: target,
          })}\n`, 'utf8'));
        }
        this.#quarantinePersisted[target] = true;
      } catch (error) {
        failures.push([target, error]);
      }
    }
    if (failures.length < targets.length) {
      this.#quarantineWritten = true;
      this.#quarantineFailure = null;
      for (const [target, error] of failures) {
        this.#logger?.warn?.('[SIDE_EFFECT_LEDGER] code=SIDE_EFFECT_QUARANTINE_PARTIAL ' +
          `ledgerId=${this.#safeLedgerId()} purpose=${this.#purposeId} target=${target} cause=${describeErrorCause(error)}`);
      }
      return;
    }
    const [, error] = failures[0];
    this.#quarantineFailure = error;
    this.#logger?.error?.('[SIDE_EFFECT_LEDGER] code=SIDE_EFFECT_QUARANTINE_PERSIST_FAILED ' +
      `ledgerId=${this.#safeLedgerId()} purpose=${this.#purposeId} cause=${describeErrorCause(error)}`);
    throw new SideEffectLedgerError('SIDE_EFFECT_QUARANTINE_PERSIST_FAILED',
      'The quarantine marker could not be written; the ledger stays disabled in this process.', { cause: error });
  }

  // Asks the hook to record the quarantine outside the ledger directories, the first time
  // only. The hook runs asynchronously; its outcome is kept in
  // quarantinePersistence.registration.
  #requestQuarantineFlag() {
    if (!this.#onQuarantine || this.#quarantineFlag) return;
    this.#quarantineFlag = this.#attemptQuarantineFlag();
  }

  // close(): if the flag was never requested, request it; if the request failed (now or
  // once it settles), ask exactly once more. At most MAX_QUARANTINE_FLAG_ATTEMPTS calls.
  #retryQuarantineFlag() {
    if (!this.#onQuarantine) return;
    if (!this.#quarantineFlag) {
      this.#requestQuarantineFlag();
      return;
    }
    if (this.#quarantineFlagAttempts >= MAX_QUARANTINE_FLAG_ATTEMPTS || this.#quarantineFlagRetryQueued) return;
    this.#quarantineFlagRetryQueued = true;
    this.#quarantineFlag = this.#quarantineFlag.then((recorded) => (recorded ? true : this.#attemptQuarantineFlag()));
  }

  #attemptQuarantineFlag() {
    this.#quarantineFlagAttempts += 1;
    const attempt = this.#quarantineFlagAttempts;
    if (this.#quarantineRequestedAtMs === null) {
      try {
        this.#quarantineRequestedAtMs = this.#store.observedNow();
      } catch {
        this.#quarantineRequestedAtMs = Date.now();
      }
    }
    const event = Object.freeze({
      purposeId: this.#purposeId,
      ledgerId: this.#safeLedgerId(),
      reason: this.#quarantineReason,
      requestedAtMs: this.#quarantineRequestedAtMs,
      persisted: Object.freeze({ marker: this.#quarantinePersisted.marker, stamp: this.#quarantinePersisted.stamp }),
    });
    let pending;
    try {
      pending = Promise.resolve(this.#onQuarantine(event));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.then(() => {
      this.#quarantinePersisted.registration = true;
      return true;
    }, (error) => {
      this.#quarantinePersisted.registration = false;
      const unpersisted = !this.#quarantinePersisted.marker && !this.#quarantinePersisted.stamp;
      const line = `ledgerId=${this.#safeLedgerId()} purpose=${this.#purposeId} attempt=${attempt} ` +
        `cause=${describeErrorCause(error)}`;
      if (unpersisted) {
        // Nothing durable remains: a restart would enable this purpose again.
        this.#logger?.error?.(`[SIDE_EFFECT_LEDGER] code=LEDGER_QUARANTINE_UNPERSISTED ${line}`);
      } else {
        this.#logger?.warn?.(`[SIDE_EFFECT_LEDGER] code=SIDE_EFFECT_QUARANTINE_FLAG_FAILED ${line}`);
      }
      return false;
    });
  }

  #safeLedgerId() {
    try {
      return this.ledgerId;
    } catch {
      return 'unknown';
    }
  }

  // A reaction-fence write that failed for any reason other than a plain rejection leaves
  // the fence state on disk uncertain, so the ledger quarantines itself before the error
  // reaches the caller. A marker write failure travels with the original error.
  #quarantineAfterFenceFault(error) {
    if (!this.#failed && !this.#store.failed) return;
    try {
      this.quarantine('reaction_fence_persist_failed');
    } catch (quarantineError) {
      if (error && typeof error === 'object') error.quarantineError = quarantineError;
    }
  }

  observedNow() {
    return this.#read(() => this.#store.observedNow());
  }

  #inject(label, phase, extra = undefined) {
    if (this.#faultInjector) this.#faultInjector({ label, phase, ...extra });
  }

  #read(work) {
    try {
      return work();
    } catch (error) {
      if (error instanceof LedgerStoreError && error.code === 'LEDGER_CORRUPT') this.#failed = true;
      throw mapLedgerError(error);
    }
  }

  // Every call routed through here is guaranteed by the store to perform zero writes.
  #zeroWrite(work) {
    return this.#read(() => this.#store.withoutWrites(work));
  }

  #persist(label, work) {
    try {
      this.#inject(label, 'before-ledger-write');
      return work();
    } catch (error) {
      if (!(error instanceof LedgerStoreError && STORE_REJECTIONS.has(error.code))) this.#failed = true;
      throw mapLedgerError(error);
    }
  }

  #durableRecord(operationId) {
    const record = this.#store.getOperation(this.#purposeId, operationId);
    if (record && (record.binding.operationId !== record.operationId || record.binding.sourceKey !== record.sourceKey ||
        record.binding.target !== record.target || record.binding.mergeKey !== record.mergeKey)) {
      this.#failed = true;
      fail('SIDE_EFFECT_FILE_CORRUPT', 'Ledger operation binding is inconsistent.');
    }
    return record;
  }

  #existing(binding) {
    const durable = this.#durableRecord(binding.operationId);
    if (durable) {
      if (durable.bindingDigest !== binding.bindingDigest) {
        fail('SIDE_EFFECT_BINDING_CONFLICT', 'Operation ID was replayed with a different binding.');
      }
      return Object.freeze({ durable, entry: null });
    }
    const entry = this.#volatile.get(binding.operationId);
    if (entry) {
      if (entry.binding.bindingDigest !== binding.bindingDigest) {
        fail('SIDE_EFFECT_BINDING_CONFLICT', 'Operation ID was replayed with a different binding.');
      }
      return Object.freeze({ durable: null, entry });
    }
    return null;
  }

  #view(found) {
    return found.durable ? durableView(found.durable) : volatileView(found.entry);
  }

  // A source with no row whose event time is at or below the cutover or its watermark is
  // terminal; this answer is computed, never written.
  #sourceTerminal(binding) {
    if (binding.sourceTimeMs === undefined) return null;
    const inspected = this.#store.inspectOperation({ purposeId: this.#purposeId, operationId: binding.operationId,
      sourceKey: binding.sourceKey, sourceTimeMs: binding.sourceTimeMs });
    if (inspected.kind !== 'terminal') return null;
    const now = this.#store.observedNow();
    return volatileView({
      binding,
      status: 'final',
      generation: 0,
      observedAtMs: now,
      finishedAtMs: now,
      budgetCharged: false,
      resultCode: inspected.reason === 'cutover' ? 'before_cutover' : 'source_watermark',
    });
  }

  #findMerge(binding, now) {
    const durable = this.#store.findMergeHolder({ purposeId: this.#purposeId, mergeKey: binding.mergeKey, nowMs: now });
    if (durable) return durable;
    for (const entry of this.#volatile.values()) {
      if (entry.binding.mergeKey === binding.mergeKey && Number.isSafeInteger(entry.mergeWindowUntilMs) &&
          now < entry.mergeWindowUntilMs) return entry;
    }
    return null;
  }

  // The windows of the binding's own budget class. Durable charges are counted by target, which
  // is unique to the class (see OWNER_BUDGET_TARGET_SUFFIXES); the in-memory ones by class and
  // target. A class without a policy is never allowed.
  #budgetAllows(binding, now, includeNew = true) {
    if (!Object.hasOwn(OWNER_BUDGET_POLICIES, binding.budgetClass)) return false;
    const { budgetClass, target } = binding;
    return OWNER_BUDGET_POLICIES[budgetClass].every(({ windowMs, maximum }) => {
      let count = this.#store.countBudget({ purposeId: this.#purposeId, target, nowMs: now, windowMs });
      for (const entry of this.#volatile.values()) {
        if (entry.binding.budgetClass === budgetClass && entry.binding.target === target &&
            entry.budgetCharged === true && isWithin(now, entry.budgetReservedAtMs, windowMs)) count += 1;
      }
      return count + (includeNew ? 1 : 0) <= maximum;
    });
  }

  // Keeps a pre-dispatch decision in memory. When the map is full, one entry is evicted,
  // oldest first, from the first tier that has any: settled decisions (final,
  // suppressed_*), then preparation failures, then claims whose lease expired more than
  // STALE_CLAIM_AFTER_MS ago. An evicted operation can later be claimed and sent once in
  // this same process (a late send, never a duplicate); that also resets its preparation
  // count. A new claim of it takes a fresh generation from the handle counter, so no
  // evicted holder can act on it. If nothing is evictable, a new claim fails closed with
  // SIDE_EFFECT_CAPACITY_EXCEEDED, and any other decision is returned without being kept.
  #remember(entry, { required = false } = {}) {
    const operationId = entry.binding.operationId;
    if (!this.#volatile.has(operationId) && this.#volatile.size >= MAX_VOLATILE_OPERATIONS &&
        !this.#evictOne(this.#store.observedNow())) {
      if (required) fail('SIDE_EFFECT_CAPACITY_EXCEEDED', 'Only live in-memory claims remain; a new claim cannot be tracked.');
      return entry;
    }
    this.#volatile.set(operationId, entry);
    return entry;
  }

  #evictOne(now) {
    const tiers = [
      (item) => item.status === 'final' || item.status.startsWith('suppressed_'),
      (item) => item.status === 'prepare_failed',
      (item) => item.status === 'claimed' && Number.isSafeInteger(item.leaseUntilMs) &&
        item.leaseUntilMs + STALE_CLAIM_AFTER_MS <= now,
    ];
    for (const evictable of tiers) {
      for (const [key, candidate] of this.#volatile) {
        if (!evictable(candidate)) continue;
        this.#volatile.delete(key);
        return true;
      }
    }
    return false;
  }

  #nextGeneration() {
    this.#lastGeneration += 1;
    return this.#lastGeneration;
  }

  #activeClaim(operationId, generation, message) {
    if (this.#durableRecord(operationId)) fail('SIDE_EFFECT_FENCE_REJECTED', message);
    const entry = this.#volatile.get(operationId);
    if (!entry || entry.status !== 'claimed' || entry.generation !== generation) {
      fail('SIDE_EFFECT_FENCE_REJECTED', message);
    }
    return entry;
  }

  verifyBinding(input) {
    this.assertUsable();
    return this.#zeroWrite(() => {
      const { binding } = bindingParts(input);
      const found = this.#existing(binding);
      return found ? this.#view(found) : this.#sourceTerminal(binding);
    });
  }

  claim(input, { leaseMs = DEFAULT_LEASE_MS } = {}) {
    this.assertUsable();
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 0) fail('SIDE_EFFECT_BINDING_INVALID', 'leaseMs is invalid.');
    return this.#zeroWrite(() => {
      const { binding } = bindingParts(input);
      const found = this.#existing(binding);
      const now = this.#store.observedNow();
      const budgeted = binding.budgetClass !== 'none';
      if (found?.durable) return Object.freeze({ kind: 'replay', operation: durableView(found.durable) });
      if (found?.entry) {
        const entry = found.entry;
        // A released preparation is claimed again only after its retry wait.
        if (entry.status === 'prepare_failed') {
          if ((Number.isSafeInteger(entry.retryNotBeforeMs) && now < entry.retryNotBeforeMs) ||
              (budgeted && !this.#budgetAllows(binding, now))) {
            return Object.freeze({ kind: 'replay', operation: volatileView(entry) });
          }
          Object.assign(entry, {
            status: 'claimed', generation: this.#nextGeneration(), claimedAtMs: now, leaseUntilMs: now + leaseMs,
            budgetCharged: budgeted, budgetReservedAtMs: budgeted ? now : null,
            finishedAtMs: null, retryNotBeforeMs: null, capacityRefused: false, resultCode: null,
          });
          return Object.freeze({ kind: 'claimed', operation: volatileView(entry) });
        }
        if (entry.status === 'claimed' && entry.leaseUntilMs <= now) {
          Object.assign(entry, { generation: this.#nextGeneration(), claimedAtMs: now, leaseUntilMs: now + leaseMs,
            capacityRefused: false });
          return Object.freeze({ kind: 'claimed', operation: volatileView(entry) });
        }
        return Object.freeze({ kind: 'replay', operation: volatileView(entry) });
      }
      const terminal = this.#sourceTerminal(binding);
      if (terminal) return Object.freeze({ kind: 'replay', operation: terminal });

      const merged = this.#findMerge(binding, now);
      let entry;
      if (merged) {
        entry = { binding, status: 'suppressed_merge', generation: 1, observedAtMs: now,
          mergeWindowUntilMs: merged.mergeWindowUntilMs, budgetCharged: false, resultCode: 'merged' };
      } else if (budgeted && !this.#budgetAllows(binding, now)) {
        entry = { binding, status: 'suppressed_budget', generation: 1, observedAtMs: now,
          mergeWindowUntilMs: now + mergeWindowMsFor(binding), budgetCharged: false, resultCode: 'budget' };
      } else {
        entry = { binding, status: 'claimed', generation: this.#nextGeneration(), observedAtMs: now,
          claimedAtMs: now, leaseUntilMs: now + leaseMs, mergeWindowUntilMs: now + mergeWindowMsFor(binding),
          budgetCharged: budgeted, budgetReservedAtMs: budgeted ? now : null, prepareFailures: 0 };
      }
      this.#remember(entry, { required: entry.status === 'claimed' });
      return Object.freeze({ kind: entry.status === 'claimed' ? 'claimed' : 'suppressed', operation: volatileView(entry) });
    });
  }

  // Queue overflow defers the event without any durable write.
  suppress(input, resultCode = 'queue_full') {
    this.assertUsable();
    return this.#zeroWrite(() => {
      const { binding } = bindingParts(input);
      const found = this.#existing(binding);
      if (found) return Object.freeze({ kind: 'replay', operation: this.#view(found) });
      const now = this.#store.observedNow();
      const entry = this.#remember({ binding, status: 'suppressed_queue', generation: 1, observedAtMs: now,
        mergeWindowUntilMs: now + mergeWindowMsFor(binding), budgetCharged: false,
        resultCode: requiredToken(resultCode, 'resultCode', 64) });
      return Object.freeze({ kind: 'suppressed', operation: volatileView(entry) });
    });
  }

  finalizeUnattempted(input, resultCode = 'unavailable_before_dispatch') {
    this.assertUsable();
    return this.#zeroWrite(() => {
      const { binding } = bindingParts(input);
      const found = this.#existing(binding);
      if (found) return Object.freeze({ kind: 'replay', operation: this.#view(found) });
      const terminal = this.#sourceTerminal(binding);
      if (terminal) return Object.freeze({ kind: 'replay', operation: terminal });
      const now = this.#store.observedNow();
      const entry = this.#remember({ binding, status: 'final', generation: 1, observedAtMs: now, finishedAtMs: now,
        mergeWindowUntilMs: now + mergeWindowMsFor(binding), budgetCharged: false,
        resultCode: requiredToken(resultCode, 'resultCode', 64) });
      return Object.freeze({ kind: 'final', operation: volatileView(entry) });
    });
  }

  renew(operationId, generation, { leaseMs = DEFAULT_LEASE_MS } = {}) {
    this.assertUsable();
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 0) fail('SIDE_EFFECT_BINDING_INVALID', 'leaseMs is invalid.');
    return this.#zeroWrite(() => {
      const entry = this.#activeClaim(operationId, generation, 'Claim generation is no longer current.');
      entry.leaseUntilMs = this.#store.observedNow() + leaseMs;
      return volatileView(entry);
    });
  }

  beginDispatch(input, generation) {
    this.assertUsable();
    const { binding, bindingJson } = bindingParts(input);
    const entry = this.#read(() => {
      const found = this.#existing(binding);
      const now = this.#store.observedNow();
      const claim = found?.entry;
      // The budget part of this fence is defense in depth, for every budget class alike. A charge is made
      // only by claim(), which counts everything already charged to the class and target (durable rows and
      // in-memory claims) before it takes one, and the windows only slide forward on a clock that never
      // goes back; so through this API a live claim of a budgeted binding is always charged and its
      // class's windows always hold when it begins. No sequence of calls of one ledger makes this part
      // refuse, which is why no test drives it; it stays so that the fence does not depend on that
      // argument for code added later.
      if (!claim || claim.status !== 'claimed' || claim.generation !== generation || claim.leaseUntilMs < now ||
          (binding.budgetClass !== 'none' && (!claim.budgetCharged ||
            !this.#budgetAllows(binding, now, false)))) {
        fail('SIDE_EFFECT_FENCE_REJECTED', 'Dispatch claim is stale or no longer within its reserved budget.');
      }
      return claim;
    });
    let record;
    try {
      record = this.#persist('begin-dispatch', () => this.#store.begin({
        purposeId: this.#purposeId,
        operationId: binding.operationId,
        sourceKey: binding.sourceKey,
        sourceTimeMs: binding.sourceTimeMs ?? null,
        bindingJson,
        bindingDigest: binding.bindingDigest,
        generation: entry.generation,
        target: binding.target,
        mergeKey: binding.mergeKey,
        mergeWindowUntilMs: entry.mergeWindowUntilMs ?? null,
        budgetCharged: entry.budgetCharged === true,
        budgetReservedAtMs: entry.budgetCharged === true ? entry.budgetReservedAtMs : null,
        claimedAtMs: entry.claimedAtMs,
      }));
    } catch (error) {
      // A begin refused only because the ledger is full wrote nothing and attempted
      // nothing; releasePreparation does not count it against this operation.
      if (error?.code === 'SIDE_EFFECT_CAPACITY_EXCEEDED') entry.capacityRefused = true;
      throw error;
    }
    this.#volatile.delete(binding.operationId);
    return durableView(record);
  }

  finish(operationId, generation, outcome, resultCode, result = undefined) {
    this.assertUsable();
    const state = typeof outcome === 'string' && Object.hasOwn(OUTCOME_STATES, outcome) ? OUTCOME_STATES[outcome] : null;
    if (!state) fail('SIDE_EFFECT_OUTCOME_INVALID', 'Terminal outcome is invalid.');
    const operation = this.#read(() => this.#durableRecord(String(operationId || '')));
    if (!operation || operation.state !== 'attempted' || operation.generation !== generation) {
      fail('SIDE_EFFECT_FENCE_REJECTED', 'Only the active attempted generation can finish.');
    }
    const normalizedCode = requiredToken(resultCode, 'resultCode', 64);
    let resultJson = null;
    if (result !== undefined) {
      resultJson = stableJson(result);
      if (Buffer.byteLength(resultJson) > MAX_RESULT_BYTES) {
        fail('SIDE_EFFECT_RESULT_TOO_LARGE', 'Operation result exceeds its fixed limit.');
      }
    }
    const record = this.#persist('finish', () => this.#store.finish({
      purposeId: this.#purposeId,
      operationId: operation.operationId,
      generation,
      state,
      resultCode: normalizedCode,
      resultJson,
    }));
    return durableView(record);
  }

  // Durably decides that an operation is never sent (LedgerStore.recordDecision): one
  // transaction writes it as attempted and settles it as not_sent, and the call returns
  // only after the commit and every witness write and fsync. Returns
  // { kind: 'recorded' | 'existing' | 'terminal', operation }:
  // - existing: the operation already has a durable row; nothing is written.
  // - terminal: its source is at or below the cutover or its watermark; nothing is written
  //   (operation is the computed final view).
  // A live in-memory claim of the same operation (lease not expired) is refused with
  // SIDE_EFFECT_FENCE_REJECTED; any other in-memory entry is superseded.
  recordNotSent(input, resultCode, result = undefined) {
    this.assertUsable();
    const { binding, bindingJson } = bindingParts(input);
    const normalizedCode = requiredToken(resultCode, 'resultCode', 64);
    let resultJson = null;
    if (result !== undefined) {
      resultJson = stableJson(result);
      if (Buffer.byteLength(resultJson) > MAX_RESULT_BYTES) {
        fail('SIDE_EFFECT_RESULT_TOO_LARGE', 'Operation result exceeds its fixed limit.');
      }
    }
    const prior = this.#read(() => {
      const found = this.#existing(binding);
      if (found?.durable) return Object.freeze({ kind: 'existing', operation: durableView(found.durable) });
      const now = this.#store.observedNow();
      const entry = found?.entry;
      if (entry?.status === 'claimed' && Number.isSafeInteger(entry.leaseUntilMs) && now < entry.leaseUntilMs) {
        fail('SIDE_EFFECT_FENCE_REJECTED', 'The operation is held by a live claim.');
      }
      const terminal = this.#sourceTerminal(binding);
      return terminal ? Object.freeze({ kind: 'terminal', operation: terminal }) : null;
    });
    if (prior) return prior;
    const claimedAtMs = this.#read(() => this.#store.observedNow());
    const outcome = this.#persist('record-not-sent', () => this.#store.recordDecision({
      purposeId: this.#purposeId,
      operationId: binding.operationId,
      sourceKey: binding.sourceKey,
      sourceTimeMs: binding.sourceTimeMs ?? null,
      bindingJson,
      bindingDigest: binding.bindingDigest,
      generation: this.#nextGeneration(),
      target: binding.target,
      mergeKey: binding.mergeKey,
      mergeWindowUntilMs: null,
      budgetCharged: false,
      budgetReservedAtMs: null,
      claimedAtMs,
      resultCode: normalizedCode,
      resultJson,
    }));
    if (outcome.kind === 'terminal') {
      return Object.freeze({ kind: 'terminal', operation: this.#read(() => this.#sourceTerminal(binding)) });
    }
    this.#volatile.delete(binding.operationId);
    return Object.freeze({ kind: outcome.kind, operation: durableView(outcome.operation) });
  }

  // Zero-write view of one operation: its durable row (basis 'durable'), the in-memory
  // decision of this process (basis 'volatile'), a terminal answer computed from the
  // cutover or the watermark (basis 'computed'; needs sourceKey and sourceTimeMs), or
  // absent.
  inspect(input = {}) {
    this.assertUsable();
    return this.#zeroWrite(() => {
      const operationId = requiredToken(input?.operationId, 'operationId');
      const durable = this.#durableRecord(operationId);
      if (durable) return Object.freeze({ kind: 'recorded', basis: 'durable', operation: durableView(durable) });
      const entry = this.#volatile.get(operationId);
      if (entry) return Object.freeze({ kind: 'volatile', basis: 'volatile', operation: volatileView(entry) });
      if (input.sourceTimeMs !== undefined && input.sourceTimeMs !== null) {
        if (!Number.isSafeInteger(input.sourceTimeMs) || input.sourceTimeMs < 0) {
          fail('SIDE_EFFECT_BINDING_INVALID', 'sourceTimeMs is invalid.');
        }
        const sourceKey = requiredText(input.sourceKey, 'sourceKey', MAX_SOURCE_KEY_LENGTH);
        const inspected = this.#store.inspectOperation({ purposeId: this.#purposeId, operationId, sourceKey,
          sourceTimeMs: input.sourceTimeMs });
        if (inspected.kind === 'terminal') {
          return Object.freeze({ kind: 'terminal', basis: 'computed', reason: inspected.reason,
            boundaryMs: inspected.boundaryMs,
            resultCode: inspected.reason === 'cutover' ? 'before_cutover' : 'source_watermark', operation: null });
        }
      }
      return Object.freeze({ kind: 'absent', basis: null, operation: null });
    });
  }

  // Zero-write count of this purpose's operations whose attempt started within the last
  // windowMs on the ledger clock (observedNow) and may have reached the network:
  // attempted, confirmed, unknown, and rejected. not_sent decisions never count.
  countAttempts({ windowMs } = {}) {
    this.assertUsable();
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) fail('SIDE_EFFECT_BINDING_INVALID', 'windowMs is invalid.');
    return this.#zeroWrite(() => {
      const now = this.#store.observedNow();
      return this.#store.countAttemptsSince({ purposeId: this.#purposeId, sinceMs: Math.max(0, now - windowMs) });
    });
  }

  // Read the newest confirmed operation for one already-validated recipient source.  This
  // narrow lookup is used only to reuse a recently confirmed DM channel; it never exposes
  // a mutable store query or changes ledger state.
  findLatestConfirmedBySourceKey({ sourceKey, target, sinceMs } = {}) {
    this.assertUsable();
    const normalizedSourceKey = requiredText(sourceKey, 'sourceKey', MAX_SOURCE_KEY_LENGTH);
    const normalizedTarget = requiredText(target, 'target', MAX_SOURCE_KEY_LENGTH);
    if (!Number.isSafeInteger(sinceMs) || sinceMs < 0) {
      fail('SIDE_EFFECT_BINDING_INVALID', 'sinceMs is invalid.');
    }
    return this.#zeroWrite(() => {
      let latest = null;
      for (const record of this.#store.listOperations(this.#purposeId)) {
        if (record.state !== 'confirmed' || record.sourceKey !== normalizedSourceKey ||
            record.target !== normalizedTarget || record.finishedAtMs < sinceMs) continue;
        if (!latest || record.finishedAtMs > latest.finishedAtMs) latest = record;
      }
      return latest ? durableView(latest) : null;
    });
  }

  // Ends a claim that never began. The operation may be claimed again once
  // PREPARE_RETRY_AFTER_MS has passed, and the second counted failure settles it as final
  // (a dispatcher then treats it as terminal). A preparation whose begin was refused only
  // for capacity is not counted and keeps the code capacity_exceeded: nothing was
  // attempted, and a full ledger is not a property of this operation.
  //
  // options.counted === false releases without counting a failure (a deferral, such as a
  // rate cap, is not a preparation failure), and options.retryNotBeforeMs replaces the
  // default wait with an absolute ledger-clock time.
  releasePreparation(operationId, generation, resultCode = 'prepare_failed', options = {}) {
    this.assertUsable();
    const normalizedCode = requiredToken(resultCode, 'resultCode', 64);
    const { counted: countedOption, retryNotBeforeMs, maxFailures = MAX_PREPARE_FAILURES } = options || {};
    if (countedOption !== undefined && typeof countedOption !== 'boolean') {
      fail('SIDE_EFFECT_BINDING_INVALID', 'counted is invalid.');
    }
    if (retryNotBeforeMs !== undefined && retryNotBeforeMs !== null &&
        (!Number.isSafeInteger(retryNotBeforeMs) || retryNotBeforeMs < 0)) {
      fail('SIDE_EFFECT_BINDING_INVALID', 'retryNotBeforeMs is invalid.');
    }
    if (!Number.isSafeInteger(maxFailures) || maxFailures < 1 || maxFailures > 5) {
      fail('SIDE_EFFECT_BINDING_INVALID', 'maxFailures is invalid.');
    }
    return this.#zeroWrite(() => {
      const entry = this.#activeClaim(operationId, generation,
        'Only a non-attempted active claim can release preparation.');
      const capacityRefused = entry.capacityRefused === true;
      const counted = !capacityRefused && countedOption !== false;
      const failures = (entry.prepareFailures || 0) + (counted ? 1 : 0);
      const settled = failures >= maxFailures;
      const now = this.#store.observedNow();
      Object.assign(entry, {
        status: settled ? 'final' : 'prepare_failed', prepareFailures: failures,
        budgetCharged: false, leaseUntilMs: null, finishedAtMs: now,
        retryNotBeforeMs: settled ? null
          : (retryNotBeforeMs === undefined || retryNotBeforeMs === null ? now + PREPARE_RETRY_AFTER_MS : retryNotBeforeMs),
        capacityRefused: false,
        resultCode: capacityRefused ? 'capacity_exceeded' : normalizedCode,
      });
      return volatileView(entry);
    });
  }

  finalizeClaim(operationId, generation, resultCode = 'cancelled_before_dispatch') {
    this.assertUsable();
    return this.#zeroWrite(() => {
      const entry = this.#activeClaim(operationId, generation, 'Only a non-attempted active claim can be finalized.');
      Object.assign(entry, {
        status: 'final', budgetCharged: false, leaseUntilMs: null, finishedAtMs: this.#store.observedNow(),
        resultCode: requiredToken(resultCode, 'resultCode', 64),
      });
      return volatileView(entry);
    });
  }

  closeSource(_sourceKey, proof) {
    if (!proof?.permanent || !/^[a-f0-9]{64}$/u.test(proof?.trustedDigest || '')) {
      fail('SIDE_EFFECT_SOURCE_PROOF_REQUIRED', 'Permanent trusted source closure proof is required.');
    }
    fail('SIDE_EFFECT_COMPACTION_UNAVAILABLE', 'Format 2 compacts history only through retention watermarks.');
  }

  getOperation(operationId) {
    return this.#read(() => {
      const record = this.#durableRecord(String(operationId || ''));
      if (record) return durableView(record);
      const entry = this.#volatile.get(operationId);
      return entry ? volatileView(entry) : null;
    });
  }

  #readFence(guildId) {
    const fence = this.#read(() => this.#store.getReactionFence(this.#purposeId, guildId));
    return fence ? fenceView(fence) : null;
  }

  getReactionFence(guildId) {
    this.assertUsable();
    const normalizedGuildId = String(guildId || '').trim();
    if (!SNOWFLAKE.test(normalizedGuildId)) fail('SIDE_EFFECT_FENCE_INVALID', 'Guild ID is invalid.');
    return this.#readFence(normalizedGuildId);
  }

  openReactionFence(input, { adoptOnlyIfMissing = false } = {}) {
    this.assertUsable();
    const guildId = String(input?.guildId || '').trim();
    const current = SNOWFLAKE.test(guildId) ? this.#readFence(guildId) : null;
    if (adoptOnlyIfMissing && current) return Object.freeze({ kind: 'existing', fence: current });
    if (current?.open && current.channelId === String(input?.channelId || '').trim() &&
        current.sessionKey === String(input?.sessionKey || '').trim()) {
      return Object.freeze({ kind: 'existing', fence: current });
    }
    const generation = current ? current.generation + 1 : 1;
    const normalized = normalizeReactionFence(input, this.ledgerId, generation);
    let stored;
    try {
      stored = this.#persist('open-reaction-fence', () => this.#store.putReactionFence({
        purposeId: this.#purposeId,
        guildId: normalized.guildId,
        generation: normalized.fence.generation,
        open: true,
        channelId: normalized.fence.channelId,
        sessionKey: normalized.fence.sessionKey,
        sourceFence: normalized.fence.sourceFence,
        maxFences: MAX_REACTION_FENCES,
      }));
    } catch (error) {
      this.#quarantineAfterFenceFault(error);
      throw error;
    }
    return Object.freeze({ kind: 'opened', fence: fenceView(stored) });
  }

  closeReactionFence(guildId, expected = {}) {
    this.assertUsable();
    const normalizedGuildId = String(guildId || '').trim();
    if (!SNOWFLAKE.test(normalizedGuildId)) fail('SIDE_EFFECT_FENCE_INVALID', 'Guild ID is invalid.');
    const current = this.#readFence(normalizedGuildId);
    if (!current) return Object.freeze({ kind: 'missing', fence: null });
    if ((expected.generation !== undefined && current.generation !== expected.generation) ||
        (expected.channelId !== undefined && current.channelId !== expected.channelId)) {
      return Object.freeze({ kind: 'stale', fence: current });
    }
    if (!current.open) return Object.freeze({ kind: 'closed', fence: current });
    let stored;
    try {
      stored = this.#persist('close-reaction-fence', () => this.#store.closeReactionFence({
        purposeId: this.#purposeId, guildId: normalizedGuildId, generation: current.generation,
      }));
    } catch (error) {
      this.#quarantineAfterFenceFault(error);
      throw error;
    }
    return Object.freeze({ kind: 'closed', fence: fenceView(stored) });
  }

  verifyReactionFence(input) {
    this.assertUsable();
    const guildId = String(input?.guildId || '').trim();
    const current = SNOWFLAKE.test(guildId) ? this.#readFence(guildId) : null;
    if (!current || !current.open || current.generation !== input?.generation ||
        current.channelId !== String(input?.channelId || '').trim() ||
        current.sessionKey !== String(input?.sessionKey || '').trim() ||
        current.sourceFence !== String(input?.sourceFence || '').trim()) {
      return null;
    }
    return current;
  }

  // Identity fields are cached; operations and fences are read only when accessed.
  getSnapshotForTests() {
    const storeIdentity = this.#store.identity;
    const snapshot = {
      formatVersion: FORMAT_VERSION,
      ledgerId: storeIdentity.ledgerId,
      storeKind: storeIdentity.kind,
      purposeId: this.#purposeId,
      bootEpoch: storeIdentity.bootEpoch,
      beginSeq: storeIdentity.beginSeq,
      highWaterMs: storeIdentity.highWaterMs,
      cutoverMs: storeIdentity.cutoverMs,
    };
    Object.defineProperties(snapshot, {
      operations: {
        enumerable: true,
        get: () => this.#read(() => {
          const operations = {};
          for (const record of this.#store.listOperations(this.#purposeId)) {
            operations[record.operationId] = durableView(record);
          }
          for (const [operationId, entry] of this.#volatile) {
            if (!operations[operationId]) operations[operationId] = volatileView(entry);
          }
          return operations;
        }),
      },
      reactionFences: {
        enumerable: true,
        get: () => this.#read(() => Object.fromEntries(this.#store.listReactionFences(this.#purposeId)
          .map((fence) => [fence.guildId, fenceView(fence)]))),
      },
    });
    return snapshot;
  }

  close({ retainLock = false } = {}) {
    if (this.#closed) return;
    this.#closed = true;
    if (retainLock || this.#quarantined) {
      this.#quarantined = true;
      this.#quarantineReason ||= 'retained-by-runtime';
      // Backup write, made while the database lock is still held. close() must still
      // release everything, so a failure here is logged and recorded in
      // quarantineFailure (by #writeQuarantineRecords) instead of being thrown.
      try {
        const missing = this.#quarantineTargets().some(([, filePath]) => !lstat(filePath));
        if (!this.#quarantineWritten || missing) this.#writeQuarantineRecords();
      } catch {}
      // The registration flag gets one more (asynchronous) attempt if the first failed.
      this.#retryQuarantineFlag();
    }
    this.#volatile.clear();
    try { this.#releasePurpose(); } catch {}
    if (this.#ownsStore) this.#store.close();
  }
}

function openFacade({ locations, kind, purposeId, witnessPaths, expected, provenance, continuityWitness,
  now, faultInjector, logger, onQuarantine = null }) {
  const store = withStoreErrors(() => openLedgerStore({
    filePath: locations.ledgerPath,
    witnessPaths,
    kind,
    expected,
    now,
    faultInjector: storeFaultBridge(faultInjector),
    logger,
  }));
  try {
    return new SideEffectLedger({ store, purposeId, locations, provenance, continuityWitness, faultInjector, logger,
      quarantineStampPath: continuityWitness ? quarantineStampPathFor(continuityWitness.filePath) : null, onQuarantine });
  } catch (error) {
    store.close();
    throw error;
  }
}

function openSideEffectLedger({ filePath, expectedReceiptSha256, expectedIdentity,
  now = () => Date.now(), faultInjector = null, logger = null } = {}) {
  const injector = normalizeFacadeFaultInjector(faultInjector);
  const { locations, receipt } = readProvenance({ filePath, expectedReceiptSha256 });
  const fixedIdentity = normalizeNotificationIdentity(expectedIdentity);
  if (receipt?.ledgerKind !== 'owner-safety' || receipt.purposeIdentity !== undefined ||
      receipt.notificationIdentity?.botId !== fixedIdentity.botId ||
      receipt.notificationIdentity?.ownerId !== fixedIdentity.ownerId) {
    fail('SIDE_EFFECT_PROVENANCE_INVALID', 'Ledger provenance does not bind this Owner identity.');
  }
  validateCommonReceipt(receipt, locations, 'owner');
  // Owner ledgers created with an external witness (the bootstrap) must be opened with it.
  const continuityWitness = receipt.continuityWitness === undefined ? null
    : receiptContinuityWitness(receipt, locations, 'Owner continuity witness path is invalid.');
  return openFacade({
    locations,
    kind: 'owner',
    purposeId: OWNER_PURPOSE_ID,
    witnessPaths: continuityWitness ? [locations.anchorPath, continuityWitness.filePath] : [locations.anchorPath],
    expected: { ledgerId: receipt.ledgerId, botId: fixedIdentity.botId, ownerId: fixedIdentity.ownerId,
      runtimeMode: receipt.runtimeMode, cutoverMs: 0 },
    provenance: { ledgerKind: 'owner-safety', notificationIdentity: fixedIdentity },
    continuityWitness,
    now,
    faultInjector: injector,
    logger,
  });
}

function openPublicPurposeLedger({ filePath, expectedReceiptSha256, expectedPurposeIdentity,
  now = () => Date.now(), faultInjector = null, logger = null } = {}) {
  const injector = normalizeFacadeFaultInjector(faultInjector);
  const { locations, receipt } = readProvenance({ filePath, expectedReceiptSha256 });
  validateCommonReceipt(receipt, locations, 'public');
  const expectedPurpose = normalizePublicPurposeExpectation(expectedPurposeIdentity);
  const fixedPurpose = normalizePublicPurposeIdentity(receipt.purposeIdentity);
  const witnessPath = String(receipt.continuityWitness?.filePath || '');
  assertLocalPaths(witnessPath);
  if (!path.isAbsolute(witnessPath)) {
    fail('SIDE_EFFECT_PROVENANCE_INVALID', 'Public-purpose continuity witness path is invalid.');
  }
  const continuityWitness = Object.freeze({ filePath: path.resolve(witnessPath) });
  if (receipt.ledgerKind !== 'public-purpose' || receipt.notificationIdentity !== undefined ||
      fixedPurpose.purposeId !== expectedPurpose.purposeId ||
      fixedPurpose.botId !== expectedPurpose.botId ||
      fixedPurpose.sourceNamespace !== expectedPurpose.sourceNamespace ||
      identity(receipt.continuityWitness?.realPath || '') !== identity(continuityWitness.filePath) ||
      !/^[a-f0-9]{64}$/u.test(receipt.continuityWitness?.initialSha256 || '') ||
      identity(path.dirname(continuityWitness.filePath)) === identity(path.dirname(locations.ledgerPath))) {
    fail('SIDE_EFFECT_PROVENANCE_INVALID', 'Ledger provenance does not bind this public purpose.');
  }
  if (lstat(quarantineStampPathFor(continuityWitness.filePath))) {
    fail('SIDE_EFFECT_LEDGER_QUARANTINED', 'Ledger was quarantined after a fault and requires manual review.');
  }
  return openFacade({
    locations,
    kind: 'public',
    purposeId: fixedPurpose.purposeId,
    witnessPaths: [locations.anchorPath, continuityWitness.filePath],
    expected: { ledgerId: receipt.ledgerId, botId: fixedPurpose.botId, ownerId: null,
      runtimeMode: receipt.runtimeMode,
      cutoverMs: fixedPurpose[PUBLIC_PURPOSES[fixedPurpose.purposeId].cutoverField] },
    provenance: { ledgerKind: 'public-purpose', purposeIdentity: fixedPurpose },
    continuityWitness,
    now,
    faultInjector: injector,
    logger,
  });
}

// Opens a ledger from its coin database registration instead of environment variables:
// the registered paths, the registered receipt SHA-256, the registered identity (ledger
// ID, bot, Owner, runtime mode, genesis, cutover), and the last recorded counters
// (notBefore, the registration's lastSeen). Checks run in this order: paths, quarantine
// marker and stamp, receipt digest and content, then the store's identity, witness
// continuity, and notBefore comparison. The returned facade has the same shape as one
// opened through openSideEffectLedger or openPublicPurposeLedger, plus the onQuarantine
// hook, which records a quarantine in the registration.
function openRegisteredLedger({ purposeId, kind, paths, receiptSha256, expected, now = () => Date.now(),
  faultInjector = null, logger = null, onQuarantine = null } = {}) {
  const injector = normalizeFacadeFaultInjector(faultInjector);
  if (kind !== 'owner' && kind !== 'public') fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'Ledger kind is invalid.');
  const purpose = requiredToken(purposeId, 'purposeId', 64);
  if (kind === 'owner' ? purpose !== OWNER_PURPOSE_ID : !PUBLIC_PURPOSES[purpose]) {
    fail('SIDE_EFFECT_PURPOSE_IDENTITY_INVALID', 'The registered purpose is not a known ledger purpose.');
  }
  if (!/^[a-f0-9]{64}$/u.test(receiptSha256 || '')) {
    fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'The registered receipt SHA-256 is invalid.');
  }
  const registered = normalizeRegisteredPaths(paths);
  const expectation = normalizeRegisteredExpectation(kind, expected);
  const locations = pathsFor(registered.database);
  if (identity(locations.anchorPath) !== identity(registered.anchor) ||
      identity(locations.receiptPath) !== identity(registered.receipt) ||
      identity(path.dirname(registered.witness)) === identity(path.dirname(locations.ledgerPath))) {
    fail('SIDE_EFFECT_PATH_INVALID', 'The registered paths do not follow the ledger layout.');
  }
  const stampPath = quarantineStampPathFor(registered.witness);
  if (lstat(locations.retainedLockPath) || lstat(stampPath)) {
    fail('SIDE_EFFECT_LEDGER_QUARANTINED', 'Ledger was quarantined after a fault and requires manual review.');
  }
  const receiptRead = readBoundedRegularFile(locations.receiptPath, MAX_RECEIPT_BYTES);
  if (digest(receiptRead.bytes) !== receiptSha256) {
    fail('SIDE_EFFECT_PROVENANCE_MISMATCH', 'Ledger provenance differs from its registration.');
  }
  const receipt = parseJson(receiptRead.bytes, 'SIDE_EFFECT_PROVENANCE_INVALID');
  const provenance = validateRegisteredReceipt(receipt, { kind, purposeId: purpose, locations,
    witnessPath: registered.witness, expected: expectation });
  return openFacade({
    locations,
    kind,
    purposeId: purpose,
    witnessPaths: [locations.anchorPath, registered.witness],
    expected: { ledgerId: expectation.ledgerId, botId: expectation.botId, ownerId: expectation.ownerId,
      runtimeMode: expectation.runtimeMode, cutoverMs: expectation.cutoverMs, genesisMs: expectation.genesisMs,
      notBefore: expectation.notBefore },
    provenance,
    continuityWitness: Object.freeze({ filePath: registered.witness }),
    now,
    faultInjector: injector,
    logger,
    onQuarantine,
  });
}

module.exports = {
  BUDGET_WINDOWS,
  CREATED_BY_BOOTSTRAP,
  DEFAULT_LEASE_MS,
  FORMAT_VERSION,
  MAX_BINDING_BYTES,
  MAX_LEDGER_BYTES,
  MAX_RESULT_BYTES,
  MAX_REACTION_FENCES,
  MAX_REACTION_FENCE_BYTES,
  MAX_SOURCE_KEY_LENGTH,
  MAX_VOLATILE_OPERATIONS,
  MAX_PREPARE_FAILURES,
  MERGE_WINDOW_MS,
  OWNER_MERGE_WINDOWS_MS,
  OWNER_BUDGET_POLICIES,
  OWNER_BUDGET_TARGET_SUFFIXES,
  OWNER_PURPOSE_ID,
  PREPARE_RETRY_AFTER_MS,
  PUBLIC_PURPOSES,
  QUARANTINE_STAMP_SUFFIX,
  STAGING_SUFFIX,
  STALE_CLAIM_AFTER_MS,
  SideEffectLedgerError,
  commitStagedLedger,
  initializePublicPurposeLedger,
  initializeSideEffectLedger,
  normalizeBinding,
  normalizeNotificationIdentity,
  normalizePublicPurposeIdentity,
  normalizePublicPurposeExpectation,
  openPublicPurposeLedger,
  openRegisteredLedger,
  openSideEffectLedger,
  pathsFor,
  quarantineStampPathFor,
  stagedPathOf,
};

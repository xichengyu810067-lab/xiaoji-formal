'use strict';

// How a new side-effect ledger is created: the files a ledger owns and the check that none exists yet, the receipt,
// the staged ".creating" names and their conflicts, genesis and createdBy, the creation itself for the owner ledger
// and for a public purpose ledger, and commitStagedLedger, which renames a staged ledger into place with the database
// last. Split out of sideEffectLedger.js in 1.3.7.

const fs = require('node:fs');
const path = require('node:path');
const {
  createLedgerStore,
} = require('./ledgerStore');
const {
  fsyncDirectory,
  renameWithRetry,
  storeLocations,
} = require('./ledgerFiles');
const {
  CREATED_BY_BOOTSTRAP,
  FORMAT_VERSION,
  PUBLIC_PURPOSES,
  STAGING_SUFFIX,
} = require('./sideEffectRules');
const {
  fail,
  normalizeFacadeFaultInjector,
  storeFaultBridge,
  withStoreErrors,
} = require('./sideEffectErrors');
const {
  digest,
  normalizeNotificationIdentity,
  normalizePublicPurposeIdentity,
  normalizeRuntimeMode,
  requiredText,
  requiredToken,
  safeNow,
} = require('./sideEffectInputChecks');
const {
  assertLocalPaths,
  identity,
  lstat,
  pathsFor,
  quarantineStampPathFor,
  writeNewDurableFile,
} = require('./sideEffectFiles');

function ledgerTargets(locations) {
  return [locations.ledgerPath, locations.walPath, locations.shmPath, locations.journalPath,
    locations.anchorPath, locations.receiptPath, locations.retainedLockPath];
}

function assertTargetsAbsent(candidates) {
  for (const candidate of candidates) {
    if (lstat(candidate)) fail('SIDE_EFFECT_INITIALIZATION_CONFLICT', 'Ledger initialization requires every target to be absent.');
  }
}

function writeReceiptFile(receiptPath, receipt) {
  const receiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  writeNewDurableFile(receiptPath, receiptBytes);
  return digest(receiptBytes);
}

function stagedPathOf(finalPath) {
  return `${finalPath}${STAGING_SUFFIX}`;
}

// The real path a file has, or will have once created: its directory resolved, plus its
// name. Ledger directories are checked to contain no link, so this is exact.
function realPathOfTarget(filePath) {
  return path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath));
}

// Where a new ledger's files are first written: the final paths, or with staging the same
// names plus ".creating". The staged database's WAL, SHM, and journal follow its name.
function creationTargets(locations, witnessPath, staging) {
  if (!staging) {
    return Object.freeze({ databasePath: locations.ledgerPath, anchorPath: locations.anchorPath,
      witnessPath, receiptPath: locations.receiptPath });
  }
  return Object.freeze({ databasePath: stagedPathOf(locations.ledgerPath), anchorPath: stagedPathOf(locations.anchorPath),
    witnessPath: witnessPath ? stagedPathOf(witnessPath) : null, receiptPath: stagedPathOf(locations.receiptPath) });
}

function stagedLocations(targets) {
  const store = storeLocations(targets.databasePath);
  return Object.freeze({
    ledgerPath: targets.databasePath,
    walPath: store.walPath,
    shmPath: store.shmPath,
    journalPath: store.journalPath,
    anchorPath: targets.anchorPath,
    receiptPath: targets.receiptPath,
    witnessPath: targets.witnessPath,
  });
}

function normalizeGenesis(genesisMs, now) {
  if (genesisMs === undefined || genesisMs === null) return safeNow(now);
  if (!Number.isSafeInteger(genesisMs) || genesisMs < 0) fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'genesisMs is invalid.');
  return genesisMs;
}

function normalizeCreatedBy(value) {
  if (value === undefined || value === null) return null;
  if (value !== CREATED_BY_BOOTSTRAP) fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'createdBy is invalid.');
  return value;
}

// Every target of a new ledger (final, and staged when staging) must be absent.
function creationConflicts(locations, witnessPath, staging) {
  const finals = [...ledgerTargets(locations)];
  if (witnessPath) finals.push(witnessPath, quarantineStampPathFor(witnessPath));
  if (!staging) return finals;
  const staged = stagedLocations(creationTargets(locations, witnessPath, true));
  return [...finals, staged.ledgerPath, staged.walPath, staged.shmPath, staged.journalPath, staged.anchorPath,
    staged.receiptPath, ...(staged.witnessPath ? [staged.witnessPath] : [])];
}

// Creates the database and its witnesses (at the creation targets), then the receipt. The
// receipt always names the final paths; buildReceipt receives their descriptions.
function createLedgerFiles({ kind, locations, witnessPath, staging, identityFields, faultInjector, buildReceipt }) {
  const targets = creationTargets(locations, witnessPath, staging);
  withStoreErrors(() => createLedgerStore({
    filePath: targets.databasePath,
    witnessPaths: targets.witnessPath ? [targets.anchorPath, targets.witnessPath] : [targets.anchorPath],
    kind,
    ...identityFields,
    faultInjector: storeFaultBridge(faultInjector),
  }));
  const files = {
    ledger: { filePath: locations.ledgerPath, realPath: realPathOfTarget(locations.ledgerPath) },
    anchor: {
      filePath: locations.anchorPath,
      realPath: realPathOfTarget(locations.anchorPath),
      initialSha256: digest(fs.readFileSync(targets.anchorPath)),
    },
  };
  if (witnessPath) {
    files.continuityWitness = {
      filePath: witnessPath,
      realPath: realPathOfTarget(witnessPath),
      initialSha256: digest(fs.readFileSync(targets.witnessPath)),
    };
  }
  if (faultInjector) faultInjector({ label: 'create-ledger', phase: 'before-receipt-write' });
  const receiptSha256 = writeReceiptFile(targets.receiptPath, buildReceipt(files));
  return Object.freeze({ targets, receiptSha256 });
}

// Creates an Owner ledger. continuityWitnessPath adds an external witness in a separate
// directory (the bootstrap always passes one). staging writes every file under its
// ".creating" name for commitStagedLedger; genesisMs pins the genesis (a resumed creation
// must reuse the registered one); createdBy 'bootstrap' marks the receipt.
function initializeSideEffectLedger({ filePath, ledgerId, initializationId, notificationIdentity,
  now = () => Date.now(), runtimeMode = 'production', continuityWitnessPath = null, staging = false,
  genesisMs = undefined, createdBy = undefined, faultInjector = null } = {}) {
  assertLocalPaths(filePath, continuityWitnessPath);
  if (!path.isAbsolute(String(filePath || ''))) fail('SIDE_EFFECT_PATH_INVALID', 'Ledger path must be absolute.');
  if (continuityWitnessPath !== null && continuityWitnessPath !== undefined &&
      !path.isAbsolute(String(continuityWitnessPath))) {
    fail('SIDE_EFFECT_PATH_INVALID', 'The external continuity witness path must be absolute.');
  }
  const injector = normalizeFacadeFaultInjector(faultInjector);
  const locations = pathsFor(filePath);
  const witnessPath = continuityWitnessPath ? path.resolve(continuityWitnessPath) : null;
  if (witnessPath && identity(path.dirname(witnessPath)) === identity(path.dirname(locations.ledgerPath))) {
    fail('SIDE_EFFECT_PATH_INVALID', 'The continuity witness must use a separate protected directory.');
  }
  assertTargetsAbsent(witnessPath || staging ? creationConflicts(locations, witnessPath, staging)
    : ledgerTargets(locations));
  const normalizedLedgerId = requiredToken(ledgerId, 'ledgerId', 128);
  const proof = requiredText(initializationId, 'initializationId', 1_024);
  const fixedIdentity = normalizeNotificationIdentity(notificationIdentity);
  const mode = normalizeRuntimeMode(runtimeMode);
  const initializedAtMs = normalizeGenesis(genesisMs, now);
  const marker = normalizeCreatedBy(createdBy);
  const created = createLedgerFiles({
    kind: 'owner',
    locations,
    witnessPath,
    staging: staging === true,
    identityFields: { ledgerId: normalizedLedgerId, botId: fixedIdentity.botId, ownerId: fixedIdentity.ownerId,
      runtimeMode: mode, genesisMs: initializedAtMs, cutoverMs: 0 },
    faultInjector: injector,
    buildReceipt: (files) => ({
      formatVersion: FORMAT_VERSION,
      ledgerKind: 'owner-safety',
      storeKind: 'owner',
      state: 'fresh',
      ledgerId: normalizedLedgerId,
      runtimeMode: mode,
      initializationProofDigest: digest(proof),
      notificationIdentity: fixedIdentity,
      initializedAtMs,
      ...files,
      ...(marker ? { createdBy: marker } : {}),
    }),
  });
  const result = { ...locations, ledgerId: normalizedLedgerId, receiptSha256: created.receiptSha256 };
  if (witnessPath) result.witnessPath = witnessPath;
  if (staging === true) {
    result.staging = true;
    result.staged = stagedLocations(created.targets);
  }
  return Object.freeze(result);
}

function initializePublicPurposeLedger({ filePath, continuityWitnessPath, ledgerId, initializationId, purposeIdentity,
  now = () => Date.now(), runtimeMode = 'production', staging = false, genesisMs = undefined, createdBy = undefined,
  faultInjector = null } = {}) {
  assertLocalPaths(filePath, continuityWitnessPath);
  if (!path.isAbsolute(String(filePath || '')) || !path.isAbsolute(String(continuityWitnessPath || ''))) {
    fail('SIDE_EFFECT_PATH_INVALID', 'Ledger and external continuity witness paths must be absolute.');
  }
  const injector = normalizeFacadeFaultInjector(faultInjector);
  const locations = pathsFor(filePath);
  const witnessPath = path.resolve(continuityWitnessPath);
  if (identity(path.dirname(witnessPath)) === identity(path.dirname(locations.ledgerPath))) {
    fail('SIDE_EFFECT_PATH_INVALID', 'The continuity witness must use a separate protected directory.');
  }
  assertTargetsAbsent(staging ? creationConflicts(locations, witnessPath, true) : [...ledgerTargets(locations), witnessPath]);
  const normalizedLedgerId = requiredToken(ledgerId, 'ledgerId', 128);
  const proof = requiredText(initializationId, 'initializationId', 1_024);
  const fixedPurpose = normalizePublicPurposeIdentity(purposeIdentity);
  const cutoverMs = fixedPurpose[PUBLIC_PURPOSES[fixedPurpose.purposeId].cutoverField];
  const mode = normalizeRuntimeMode(runtimeMode);
  const initializedAtMs = normalizeGenesis(genesisMs, now);
  const marker = normalizeCreatedBy(createdBy);
  const created = createLedgerFiles({
    kind: 'public',
    locations,
    witnessPath,
    staging: staging === true,
    identityFields: { ledgerId: normalizedLedgerId, botId: fixedPurpose.botId, ownerId: null, runtimeMode: mode,
      genesisMs: initializedAtMs, cutoverMs },
    faultInjector: injector,
    buildReceipt: (files) => ({
      formatVersion: FORMAT_VERSION,
      ledgerKind: 'public-purpose',
      storeKind: 'public',
      state: 'fresh',
      ledgerId: normalizedLedgerId,
      runtimeMode: mode,
      initializationProofDigest: digest(proof),
      purposeIdentity: fixedPurpose,
      initializedAtMs,
      ...files,
      ...(marker ? { createdBy: marker } : {}),
    }),
  });
  const result = {
    ...locations,
    ledgerKind: 'public-purpose',
    ledgerId: normalizedLedgerId,
    purposeIdentity: fixedPurpose,
    witnessPath,
    receiptSha256: created.receiptSha256,
  };
  if (staging === true) {
    result.staging = true;
    result.staged = stagedLocations(created.targets);
  }
  return Object.freeze(result);
}

// Best effort on Windows, where a directory cannot be flushed: flushing the renamed file
// itself asks NTFS to persist its metadata. Errors are ignored. Only ever used on a ledger
// database before anything in this process opened it with SQLite.
function flushFileBestEffort(filePath) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, 'r+');
    fs.fsyncSync(descriptor);
  } catch {
    // Best effort only.
  } finally {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
  }
}

// Publishes a staged ledger. The staged database must have closed cleanly (no WAL, SHM, or
// journal beside it). The anchor, the external witness, and the receipt are renamed
// first, and their renames are made durable (both directories flushed on POSIX; on
// Windows, where a directory cannot be flushed, each renamed file is flushed as a best
// effort) before the database is renamed last. The database rename is the commit point:
// a crash or power loss before it leaves no final database, and after it the companions
// are already in place, even when the witness directory is on another volume. The
// ledger directory (POSIX) or the new database file (Windows) is flushed afterwards. The
// test-only faultInjector is called with label 'commit-staged-ledger' and phases
// before-rename-<file>, after-flush-companions, and after-rename-database.
async function commitStagedLedger(initialized, { faultInjector = null } = {}) {
  const injector = normalizeFacadeFaultInjector(faultInjector);
  const staged = initialized?.staged;
  if (initialized?.staging !== true || !staged) {
    fail('SIDE_EFFECT_CONFIGURATION_INVALID', 'Only a staged ledger can be committed.');
  }
  const final = pathsFor(initialized.ledgerPath);
  const witnessFinal = initialized.witnessPath ? path.resolve(initialized.witnessPath) : null;
  const inject = (phase) => { if (injector) injector({ label: 'commit-staged-ledger', phase }); };
  for (const leftover of [staged.walPath, staged.shmPath, staged.journalPath]) {
    if (lstat(leftover)) fail('SIDE_EFFECT_STAGING_INCOMPLETE', 'The staged ledger database was not closed cleanly.');
  }
  const companions = [['anchor', staged.anchorPath, final.anchorPath]];
  if (witnessFinal) companions.push(['witness', staged.witnessPath, witnessFinal]);
  companions.push(['receipt', staged.receiptPath, final.receiptPath]);
  const database = ['database', staged.ledgerPath, final.ledgerPath];
  for (const [, from] of [...companions, database]) {
    if (!lstat(from)) fail('SIDE_EFFECT_STAGING_INCOMPLETE', 'A staged ledger file is missing.');
  }
  assertTargetsAbsent([...ledgerTargets(final), ...(witnessFinal ? [witnessFinal] : [])]);
  const renameStaged = async ([role, from, to]) => {
    inject(`before-rename-${role}`);
    if (lstat(to)) fail('SIDE_EFFECT_INITIALIZATION_CONFLICT', 'A ledger target appeared during commit.');
    try {
      await renameWithRetry(from, to);
    } catch (error) {
      fail('SIDE_EFFECT_PERSIST_FAILED', 'A staged ledger file could not be renamed.', { cause: error });
    }
  };
  const flushDirectories = (directories) => {
    try {
      for (const directory of directories) fsyncDirectory(directory);
    } catch (error) {
      fail('SIDE_EFFECT_PERSIST_FAILED', 'A ledger directory could not be flushed.', { cause: error });
    }
  };
  for (const step of companions) await renameStaged(step);
  flushDirectories([...(witnessFinal ? [path.dirname(witnessFinal)] : []), path.dirname(final.ledgerPath)]);
  if (process.platform === 'win32') for (const [, , to] of companions) flushFileBestEffort(to);
  inject('after-flush-companions');
  await renameStaged(database);
  inject('after-rename-database');
  flushDirectories([path.dirname(final.ledgerPath)]);
  if (process.platform === 'win32') flushFileBestEffort(final.ledgerPath);
  for (const leftover of [final.walPath, final.shmPath, final.journalPath]) {
    if (lstat(leftover)) fail('SIDE_EFFECT_STAGING_INCOMPLETE', 'A database companion file appeared during commit.');
  }
  return Object.freeze({ ...final, ledgerId: initialized.ledgerId, receiptSha256: initialized.receiptSha256,
    witnessPath: witnessFinal });
}

module.exports = {
  ledgerTargets,
  assertTargetsAbsent,
  writeReceiptFile,
  stagedPathOf,
  realPathOfTarget,
  creationTargets,
  stagedLocations,
  normalizeGenesis,
  normalizeCreatedBy,
  creationConflicts,
  createLedgerFiles,
  initializeSideEffectLedger,
  initializePublicPurposeLedger,
  flushFileBestEffort,
  commitStagedLedger,
};

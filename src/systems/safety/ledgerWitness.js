'use strict';

// The witness files: two 256-byte slots each, rewritten in place with fsync, that record the counters and chain head of
// the last step. Encoding and decoding a slot, reading and inspecting a witness file, the continuity check against the
// database, and creating, opening, writing and closing witness files. Split out of ledgerStore.js in 1.3.7.

const fs = require('node:fs');
const path = require('node:path');
const {
  WITNESS_SLOT_BYTES,
  WITNESS_BYTES,
  WITNESS_BODY_BYTES,
  WITNESS_MAGIC,
  WITNESS_CHAIN_END,
  DURABILITY_FULL,
  HEX64,
  storeError,
  sha256Bytes,
} = require('./ledgerFormat');
const { invalid } = require('./ledgerInputChecks');
const { lstatOrNull, assertRealDirectory, assertRegularFile, fsyncDirectory } = require('./ledgerFiles');

// ---------------------------------------------------------------------------
// Witness: two 256-byte slots, each [magic 8][identity 32][counter 8][boot 8][seq 8]
// [high-water 8][chain head 32][zero padding][sha256 32]. Writers overwrite the older
// slot in place.
// ---------------------------------------------------------------------------

function witnessIdentityDigest({ ledgerId, kind, genesisMs }) {
  return sha256Bytes(`xiaoji-ledger-witness-v2\n${ledgerId}\n${kind}\n${genesisMs}`);
}

function encodeWitnessSlot(identityDigest, { counter, bootEpoch, beginSeq, highWaterMs, chainHead }) {
  const slot = Buffer.alloc(WITNESS_SLOT_BYTES);
  WITNESS_MAGIC.copy(slot, 0);
  identityDigest.copy(slot, 8);
  slot.writeBigUInt64BE(BigInt(counter), 40);
  slot.writeBigUInt64BE(BigInt(bootEpoch), 48);
  slot.writeBigUInt64BE(BigInt(beginSeq), 56);
  slot.writeBigUInt64BE(BigInt(highWaterMs), 64);
  Buffer.from(chainHead, 'hex').copy(slot, 72);
  sha256Bytes(slot.subarray(0, WITNESS_BODY_BYTES)).copy(slot, WITNESS_BODY_BYTES);
  return slot;
}

function decodeWitnessSlot(slot, identityDigest) {
  if (!sha256Bytes(slot.subarray(0, WITNESS_BODY_BYTES)).equals(slot.subarray(WITNESS_BODY_BYTES)) ||
      !slot.subarray(0, 8).equals(WITNESS_MAGIC) ||
      slot.subarray(WITNESS_CHAIN_END, WITNESS_BODY_BYTES).some((byte) => byte !== 0)) {
    return Object.freeze({ valid: false, reason: 'torn' });
  }
  if (!slot.subarray(8, 40).equals(identityDigest)) return Object.freeze({ valid: false, reason: 'foreign' });
  const values = [40, 48, 56, 64].map((offset) => slot.readBigUInt64BE(offset));
  if (values.some((value) => value > BigInt(Number.MAX_SAFE_INTEGER))) {
    return Object.freeze({ valid: false, reason: 'torn' });
  }
  const [counter, bootEpoch, beginSeq, highWaterMs] = values.map(Number);
  return Object.freeze({ valid: true, counter, bootEpoch, beginSeq, highWaterMs,
    chainHead: slot.subarray(72, WITNESS_CHAIN_END).toString('hex') });
}

function readWitness(filePath, identityDigest) {
  assertRealDirectory(path.dirname(filePath), 'witness-directory');
  assertRegularFile(filePath, { role: 'witness', exactSize: WITNESS_BYTES });
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    throw storeError('LEDGER_WITNESS_INVALID', 'A ledger witness cannot be read.', { cause: error });
  }
  if (bytes.length !== WITNESS_BYTES) throw storeError('LEDGER_WITNESS_INVALID', 'A ledger witness changed while read.');
  const slots = [0, 1].map((index) => decodeWitnessSlot(
    bytes.subarray(index * WITNESS_SLOT_BYTES, (index + 1) * WITNESS_SLOT_BYTES), identityDigest
  ));
  if (slots.some((slot) => slot.reason === 'foreign')) {
    throw storeError('LEDGER_WITNESS_INVALID', 'A ledger witness belongs to a different ledger.');
  }
  const valid = slots.map((slot, index) => ({ slot, index })).filter(({ slot }) => slot.valid);
  if (!valid.length) throw storeError('LEDGER_WITNESS_INVALID', 'Both ledger witness slots are torn.');
  const newest = valid.reduce((best, item) => (item.slot.counter > best.slot.counter ? item : best));
  return Object.freeze({
    filePath,
    counter: newest.slot.counter,
    newestSlot: newest.index,
    tornSlots: Object.freeze(slots.flatMap((slot, index) => (slot.valid ? [] : [index]))),
    state: Object.freeze({
      bootEpoch: newest.slot.bootEpoch,
      beginSeq: newest.slot.beginSeq,
      highWaterMs: newest.slot.highWaterMs,
      chainHead: newest.slot.chainHead,
    }),
  });
}

// A slot decoded without deciding whose it is: only its own checksum, magic, and padding
// are checked, and the identity digest is returned for the caller to compare.
function decodeWitnessSlotUnbound(slot) {
  if (!sha256Bytes(slot.subarray(0, WITNESS_BODY_BYTES)).equals(slot.subarray(WITNESS_BODY_BYTES)) ||
      !slot.subarray(0, 8).equals(WITNESS_MAGIC) ||
      slot.subarray(WITNESS_CHAIN_END, WITNESS_BODY_BYTES).some((byte) => byte !== 0)) {
    return Object.freeze({ valid: false });
  }
  const values = [40, 48, 56, 64].map((offset) => slot.readBigUInt64BE(offset));
  if (values.some((value) => value > BigInt(Number.MAX_SAFE_INTEGER))) return Object.freeze({ valid: false });
  const [counter, bootEpoch, beginSeq, highWaterMs] = values.map(Number);
  return Object.freeze({ valid: true, identityDigest: slot.subarray(8, 40).toString('hex'), counter, bootEpoch,
    beginSeq, highWaterMs, chainHead: slot.subarray(72, WITNESS_CHAIN_END).toString('hex') });
}

// Read-only description of a witness file. Unlike readWitness it never throws for the
// file's content: a missing file, a wrong shape or size, torn slots, and a foreign
// identity are all reported in `problem` (null when the file is usable). With an
// identityDigest the slots must belong to that ledger; without one they are decoded as is.
// Only plain witness files are read here, never a database file.
function inspectWitnessFile(filePath, { identityDigest = null } = {}) {
  const stat = lstatOrNull(filePath, 'witness');
  if (!stat) return Object.freeze({ present: false, problem: 'missing', tornSlots: Object.freeze([]), state: null });
  const report = (problem, extra = {}) => Object.freeze({ present: true, problem, tornSlots: Object.freeze([]),
    state: null, ...extra });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) return report('not-regular');
  if (stat.size !== WITNESS_BYTES) return report('size');
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch {
    return report('unreadable');
  }
  if (bytes.length !== WITNESS_BYTES) return report('size');
  const slots = [0, 1].map((index) => decodeWitnessSlotUnbound(
    bytes.subarray(index * WITNESS_SLOT_BYTES, (index + 1) * WITNESS_SLOT_BYTES)));
  const tornSlots = Object.freeze(slots.flatMap((slot, index) => (slot.valid ? [] : [index])));
  const valid = slots.filter((slot) => slot.valid);
  if (!valid.length) return report('torn', { tornSlots });
  let expected = null;
  if (Buffer.isBuffer(identityDigest)) expected = identityDigest.toString('hex');
  else if (identityDigest !== null && identityDigest !== undefined) {
    if (!HEX64.test(String(identityDigest))) throw invalid('identityDigest is invalid.');
    expected = String(identityDigest);
  }
  if (expected !== null && valid.some((slot) => slot.identityDigest !== expected)) return report('foreign', { tornSlots });
  const newest = valid.reduce((best, slot) => (slot.counter > best.counter ? slot : best));
  return Object.freeze({
    present: true,
    problem: null,
    tornSlots,
    counter: newest.counter,
    identityDigest: newest.identityDigest,
    state: Object.freeze({ bootEpoch: newest.bootEpoch, beginSeq: newest.beginSeq, highWaterMs: newest.highWaterMs,
      chainHead: newest.chainHead }),
  });
}

function sameWitnessState(left, right) {
  return left.bootEpoch === right.bootEpoch && left.beginSeq === right.beginSeq &&
    left.highWaterMs === right.highWaterMs && left.chainHead === right.chainHead;
}

// The database may be at most one sequenced step ahead of a witness (a crash between the
// commit and the witness write), and their chains must connect. Equal counters with a
// different head, a database behind the witness, or a larger gap are all rollbacks.
function assertWitnessContinuity(identity, witness) {
  const epochAhead = identity.bootEpoch - witness.bootEpoch;
  const seqAhead = identity.beginSeq - witness.beginSeq;
  const steps = epochAhead + seqAhead;
  let reason = null;
  if (epochAhead < 0 || seqAhead < 0 || identity.highWaterMs < witness.highWaterMs) reason = 'database-behind';
  else if (steps > 1) reason = 'gap';
  else if (steps === 0 && identity.chainHead !== witness.chainHead) reason = 'fork';
  else if (steps === 1 && identity.chainPrev !== witness.chainHead) reason = 'fork';
  if (reason) {
    throw storeError('LEDGER_ROLLBACK', 'The ledger database and its witness do not continue each other.', {
      detail: {
        reason,
        database: { bootEpoch: identity.bootEpoch, beginSeq: identity.beginSeq },
        witness: { bootEpoch: witness.bootEpoch, beginSeq: witness.beginSeq },
      },
    });
  }
}

function createWitnessFile(filePath, identityDigest, state, durability) {
  const bytes = Buffer.concat([
    encodeWitnessSlot(identityDigest, { ...state, counter: 1 }),
    encodeWitnessSlot(identityDigest, { ...state, counter: 0 }),
  ]);
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, 'wx', 0o600);
    fs.writeFileSync(descriptor, bytes);
    if (durability === DURABILITY_FULL) fs.fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  if (durability === DURABILITY_FULL) fsyncDirectory(path.dirname(filePath));
}

// The witness descriptor stays open for the store's lifetime: the file validated at open
// is the file written, and no per-write open/close cost is paid.
function openWitnessDescriptor(filePath) {
  const descriptor = fs.openSync(filePath, 'r+');
  try {
    assertWitnessDescriptor(descriptor);
    return descriptor;
  } catch (error) {
    fs.closeSync(descriptor);
    throw error;
  }
}

function assertWitnessDescriptor(descriptor) {
  const stat = fs.fstatSync(descriptor);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== WITNESS_BYTES) {
    throw storeError('LEDGER_WITNESS_INVALID', 'A ledger witness changed shape while in use.');
  }
}

function writeWitnessSlot(witness, state, durability) {
  assertWitnessDescriptor(witness.descriptor);
  const counter = witness.counter + 1;
  const slotIndex = 1 - witness.newestSlot;
  const slot = encodeWitnessSlot(witness.identityDigest, { ...state, counter });
  const written = fs.writeSync(witness.descriptor, slot, 0, WITNESS_SLOT_BYTES, slotIndex * WITNESS_SLOT_BYTES);
  if (written !== WITNESS_SLOT_BYTES) throw new Error('Short witness write.');
  if (durability === DURABILITY_FULL) fs.fsyncSync(witness.descriptor);
  witness.counter = counter;
  witness.newestSlot = slotIndex;
  witness.state = state;
}

function closeWitnessDescriptors(witnesses) {
  for (const witness of witnesses) {
    if (witness.descriptor === undefined || witness.descriptor === null) continue;
    try { fs.closeSync(witness.descriptor); } catch {}
    witness.descriptor = null;
  }
}

module.exports = {
  witnessIdentityDigest,
  readWitness,
  inspectWitnessFile,
  sameWitnessState,
  assertWitnessContinuity,
  createWitnessFile,
  openWitnessDescriptor,
  writeWitnessSlot,
  closeWitnessDescriptors,
};

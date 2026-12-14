'use strict';

// The fixed rules of the side-effect ledger facade: the receipt format, the size and count limits, the lease, retry,
// eviction and quarantine settings, the staging and quarantine stamp suffixes, the merge windows, the Owner budget
// classes with their rolling windows and target suffixes, the shapes of tokens and Discord IDs, the runtime modes, the
// public purposes, and the outcome and legacy status vocabularies. Split out of sideEffectLedger.js in 1.3.7.

const {
  SOFT_LIMIT_BYTES,
} = require('./ledgerFormat');

const FORMAT_VERSION = 2;
const MAX_LEDGER_BYTES = SOFT_LIMIT_BYTES;
const MAX_BINDING_BYTES = 4 * 1024;
const MAX_SOURCE_KEY_LENGTH = 1_024;
const MAX_RESULT_BYTES = 2_048;
const MAX_REACTION_FENCES = 1_024;
const MAX_REACTION_FENCE_BYTES = 512;
const MAX_RECEIPT_BYTES = 65_536;
// In-memory claims and pre-dispatch decisions kept per ledger handle.
const MAX_VOLATILE_OPERATIONS = 4_096;
const DEFAULT_LEASE_MS = 30_000;
// A claim whose lease expired this long ago is treated as abandoned and may be evicted.
const STALE_CLAIM_AFTER_MS = 10 * 60 * 1_000;
// A released preparation may be claimed again after this wait; the second counted
// preparation failure settles the operation as final.
const PREPARE_RETRY_AFTER_MS = 30_000;
const MAX_PREPARE_FAILURES = 2;
const DEFAULT_QUARANTINE_REASON = 'retained-by-runtime';
const QUARANTINE_STAMP_SUFFIX = '.quarantine.json';
// The registration flag (third quarantine place) is asked for at most this many times per
// handle: once by quarantine() or close(), and once more by close() if that failed.
const MAX_QUARANTINE_FLAG_ATTEMPTS = 2;
const STAGING_SUFFIX = '.creating';
const MERGE_WINDOW_MS = 10 * 60 * 1_000;
// A budget class may keep its own merge window; the others use MERGE_WINDOW_MS. A security alert is raised by
// whoever attacks, as often as they like, so a repeat of the same guild and kind is held back for an hour (the
// merge key of the notifier names the guild and the kind). The window is stored with the operation, so it holds
// across a restart too.
const OWNER_MERGE_WINDOWS_MS = Object.freeze({
  'owner-security': 60 * 60 * 1_000,
});
function mergeWindowMsFor(binding) {
  return Object.hasOwn(OWNER_MERGE_WINDOWS_MS, binding.budgetClass)
    ? OWNER_MERGE_WINDOWS_MS[binding.budgetClass] : MERGE_WINDOW_MS;
}
const OWNER_PURPOSE_ID = 'owner-safety';
// Receipts of ledgers created by the automatic bootstrap carry this marker.
const CREATED_BY_BOOTSTRAP = 'bootstrap';
const BUDGET_WINDOWS = Object.freeze([
  Object.freeze({ windowMs: 60_000, maximum: 1 }),
  Object.freeze({ windowMs: 60 * 60_000, maximum: 6 }),
  Object.freeze({ windowMs: 24 * 60 * 60_000, maximum: 24 }),
]);
// The rolling windows of each budget class a binding may be charged to ('none' is never charged).
// owner-notice is the budget every Owner notice shared before: the three windows above. The other
// classes are separate budgets for separate events, so none of them spends another's. The ledger
// keeps no class column: a durable charge is counted by (purpose, target, time), so every class
// has a target of its own (OWNER_BUDGET_TARGET_SUFFIXES). Rows written before a class existed
// carry no suffix and are never counted against it, so no migration is needed.
const OWNER_BUDGET_POLICIES = Object.freeze({
  'owner-notice': BUDGET_WINDOWS,
  'owner-member-leave': Object.freeze([
    Object.freeze({ windowMs: 60_000, maximum: 2 }),
    Object.freeze({ windowMs: 60 * 60_000, maximum: 12 }),
    Object.freeze({ windowMs: 24 * 60 * 60_000, maximum: 48 }),
  ]),
  'owner-guild-join': Object.freeze([
    Object.freeze({ windowMs: 60_000, maximum: 1 }),
    Object.freeze({ windowMs: 60 * 60_000, maximum: 6 }),
    Object.freeze({ windowMs: 24 * 60 * 60_000, maximum: 24 }),
  ]),
  'owner-outage': Object.freeze([
    Object.freeze({ windowMs: 60_000, maximum: 1 }),
    Object.freeze({ windowMs: 60 * 60_000, maximum: 2 }),
    Object.freeze({ windowMs: 24 * 60 * 60_000, maximum: 4 }),
  ]),
  'owner-security': Object.freeze([
    Object.freeze({ windowMs: 60_000, maximum: 3 }),
    Object.freeze({ windowMs: 60 * 60_000, maximum: 20 }),
    Object.freeze({ windowMs: 24 * 60 * 60_000, maximum: 60 }),
  ]),
});
// The ending a binding's target must carry for each class that is not owner-notice (whose target
// is the plain Owner ID and may not carry any of these).
const OWNER_BUDGET_TARGET_SUFFIXES = Object.freeze({
  'owner-member-leave': ':member-leave',
  'owner-guild-join': ':guild-join',
  'owner-outage': ':outage',
  'owner-security': ':security',
});
const SAFE_TOKEN = /^[A-Za-z0-9:._/-]+$/u;
const SNOWFLAKE = /^\d{17,20}$/u;
const RUNTIME_MODES = Object.freeze(['production', 'test-control']);
const PUBLIC_PURPOSES = Object.freeze({
  welcome: Object.freeze({ sourceNamespace: 'discord.guildMemberAdd', cutoverField: 'cutoverJoinedTimestampMs' }),
  'work.penalty.announce': Object.freeze({ sourceNamespace: 'db.coin_work_penalties', cutoverField: 'cutoverSourceTimestampMs' }),
  'work.reminder.dm.prepare': Object.freeze({ sourceNamespace: 'discord.work-reminder-recipient', cutoverField: 'cutoverSourceTimestampMs' }),
  'work.reminder.dm.send': Object.freeze({ sourceNamespace: 'db.coin_work_tasks.reminder', cutoverField: 'cutoverSourceTimestampMs' }),
  'audit.guild.leave': Object.freeze({ sourceNamespace: 'discord.guild-audit.join', cutoverField: 'cutoverSourceTimestampMs' }),
  'word-chain.reaction': Object.freeze({ sourceNamespace: 'discord.messageCreate', cutoverField: 'cutoverSourceTimestampMs' }),
  'number-chain.reaction': Object.freeze({ sourceNamespace: 'discord.messageCreate', cutoverField: 'cutoverSourceTimestampMs' }),
});
// Outcomes accepted by finish() for an attempted operation. A "never sent" decision is
// recordNotSent's alone: an attempt may already have reached the network.
const OUTCOME_STATES = Object.freeze({
  confirmed: 'confirmed',
  unknown: 'unknown',
  rejected: 'rejected',
});
// Durable states reported through the legacy status vocabulary.
const LEGACY_STATUS = Object.freeze({
  attempted: 'attempted',
  confirmed: 'confirmed',
  unknown: 'unknown',
  not_sent: 'final',
  rejected: 'rejected',
});

module.exports = {
  FORMAT_VERSION,
  MAX_LEDGER_BYTES,
  MAX_BINDING_BYTES,
  MAX_SOURCE_KEY_LENGTH,
  MAX_RESULT_BYTES,
  MAX_REACTION_FENCES,
  MAX_REACTION_FENCE_BYTES,
  MAX_RECEIPT_BYTES,
  MAX_VOLATILE_OPERATIONS,
  DEFAULT_LEASE_MS,
  STALE_CLAIM_AFTER_MS,
  PREPARE_RETRY_AFTER_MS,
  MAX_PREPARE_FAILURES,
  DEFAULT_QUARANTINE_REASON,
  QUARANTINE_STAMP_SUFFIX,
  MAX_QUARANTINE_FLAG_ATTEMPTS,
  STAGING_SUFFIX,
  MERGE_WINDOW_MS,
  OWNER_MERGE_WINDOWS_MS,
  mergeWindowMsFor,
  OWNER_PURPOSE_ID,
  CREATED_BY_BOOTSTRAP,
  BUDGET_WINDOWS,
  OWNER_BUDGET_POLICIES,
  OWNER_BUDGET_TARGET_SUFFIXES,
  SAFE_TOKEN,
  SNOWFLAKE,
  RUNTIME_MODES,
  PUBLIC_PURPOSES,
  OUTCOME_STATES,
  LEGACY_STATUS,
};

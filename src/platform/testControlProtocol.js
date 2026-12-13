'use strict';

const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

const PROTOCOL_VERSION = 1;
const SESSION_PATTERN = /^[a-f0-9]{32}$/;
const STARTUP_NONCE_PATTERN = /^[a-f0-9]{32}$/;
const STARTUP_FRESHNESS_TYPES = new Set([
  'RUNTIME_STARTUP_PROBE',
  'LAUNCHER_STARTUP_PROBE',
  'OWNER_STARTUP_CONFIRM',
  'LAUNCHER_STARTUP_CONFIRM',
]);
const CONTROL_TYPES = new Set([
  'OWNER_BIND',
  'OWNER_LEASE',
  'OWNER_STOP',
  'LAUNCHER_BIND',
  'LAUNCHER_BOUND',
  'LAUNCHER_LEASE',
  'LAUNCHER_STOP',
  'LAUNCHER_STARTUP_PROBE',
  'LAUNCHER_STARTUP_CONFIRM',
  'OWNER_STARTUP_CONFIRM',
  'RUNTIME_HELLO',
  'RUNTIME_BOUND',
  'RUNTIME_READY',
  'RUNTIME_STARTUP_PROBE',
  'RUNTIME_STOP_ACK',
  'RUNTIME_EXITED',
]);
const STOP_REASONS = new Set([
  'OWNER_REQUEST',
  'OWNER_DISCONNECTED',
  'OWNER_LEASE_EXPIRED',
  'LAUNCHER_DISCONNECTED',
  'LAUNCHER_LEASE_EXPIRED',
  'STARTUP_TIMEOUT',
  'STARTUP_FRESHNESS_TIMEOUT',
  'SESSION_EXPIRED',
  'START_FAILED',
  'RUNTIME_EXITED',
]);
const EXIT_OUTCOMES = new Set(['GRACEFUL', 'FORCED', 'FAILED', 'UNVERIFIED']);
const SAFE_OPERATIONS = new Set([
  'owner',
  'launcher',
  'runtime',
  'start',
  'startup_diagnostic',
  'process',
  'ready',
  'discord_rest',
  'discord_rest_diagnostic',
  'inventory',
  'bind_interaction',
  'synthetic',
  // Side-effect ledger reports (src/systems/safety/ledgerAlerts.js).
  'ledger',
]);
// Why a startup failed, from the dependency load to the ready wait. They are safe codes, and they are also the startup
// diagnostics a test run may report, so both sets below spread this one list.
const STARTUP_FAILURE_CODES = Object.freeze([
  'TEST_STARTUP_CANCELLED',
  'TEST_STARTUP_DEPENDENCY_MISSING',
  'TEST_STARTUP_GATEWAY_AUTHENTICATION_FAILED',
  'TEST_STARTUP_GATEWAY_DISALLOWED_INTENTS',
  'TEST_STARTUP_GATEWAY_INVALID_API_VERSION',
  'TEST_STARTUP_GATEWAY_INVALID_INTENTS',
  'TEST_STARTUP_GATEWAY_INVALID_SHARD',
  'TEST_STARTUP_GATEWAY_SHARDING_REQUIRED',
  'TEST_STARTUP_LOGIN_TOKEN_INVALID',
  'TEST_STARTUP_PHASE_CLIENT_SETUP',
  'TEST_STARTUP_PHASE_CONFIG_VALIDATE',
  'TEST_STARTUP_PHASE_DEPENDENCY_LOAD',
  'TEST_STARTUP_PHASE_IDENTITY_PREFLIGHT',
  'TEST_STARTUP_PHASE_LOGIN_GATEWAY',
  'TEST_STARTUP_PHASE_LOGIN_REST',
  'TEST_STARTUP_PHASE_READY_ENTRY',
  'TEST_STARTUP_PHASE_READY_WAIT',
  'TEST_STARTUP_PHASE_RUNTIME_PREFLIGHT',
  'TEST_STARTUP_REST_FORBIDDEN',
  'TEST_STARTUP_REST_NOT_FOUND',
  'TEST_STARTUP_REST_RATE_LIMITED',
  'TEST_STARTUP_REST_SERVER_FAILED',
  'TEST_STARTUP_REST_UNAUTHORIZED',
  'TEST_STARTUP_UNKNOWN',
]);
const SAFE_CODES = new Set([
  'TEST_ACTOR_ALLOWLIST_REQUIRED',
  'TEST_AI_PROVIDER_REQUIRED',
  'TEST_APP_IDENTITY_MISMATCH',
  'TEST_ARCHIVE_PATH_REQUIRED',
  'TEST_AUTO_DEPLOY_FORBIDDEN',
  'TEST_BOOTSTRAP_FAILED',
  'TEST_CALLBACK_DENIED',
  'TEST_CHANNEL_ALLOWLIST_REQUIRED',
  'TEST_CHANNEL_EGRESS_DENIED',
  'TEST_CHANNEL_GUILD_MISMATCH',
  'TEST_CHILD_EXIT_NONZERO',
  'TEST_CHILD_SPAWN_FAILED',
  'TEST_CHILD_STDERR_SUPPRESSED',
  'TEST_CHILD_STDOUT_SUPPRESSED',
  'TEST_COMMAND_ROUTE_DENIED',
  'TEST_CONFIG_FILE_INVALID',
  'TEST_CONFIG_PROCESS_OPTION_FORBIDDEN',
  'TEST_CONFIG_TRUST_COLLISION',
  'TEST_CONTROL_CHANNEL_REQUIRED',
  'TEST_CONTROL_DENIED',
  'TEST_CORPUS_ROOT_INVALID',
  'TEST_DATA_PATH_ALIAS',
  'TEST_DATA_PATH_INVALID',
  'TEST_DATA_ROOT_IN_REPOSITORY',
  'TEST_DATA_ROOT_IN_WORKTREE',
  'TEST_DATA_ROOT_INVALID',
  'TEST_DATA_ROOT_MARKER_CREATED',
  'TEST_DATA_ROOT_MARKER_IDENTITY_MISMATCH',
  'TEST_DATA_ROOT_MARKER_INVALID',
  'TEST_DATA_ROOT_MARKER_MISMATCH',
  'TEST_DATA_ROOT_MARKER_MISSING',
  'TEST_DATA_ROOT_MARKER_PRESENT',
  'TEST_DATA_ROOT_MARKER_WRITE_FAILED',
  'TEST_DATA_ROOT_MISMATCH',
  'TEST_DATA_ROOT_NOT_EMPTY',
  'TEST_DIAGNOSTIC_PHASE_INVALID',
  'TEST_DM_DENIED',
  'TEST_EXPECTED_APP_FORBIDDEN',
  'TEST_EXPECTED_APP_REQUIRED',
  'TEST_FORBIDDEN_APPS_REQUIRED',
  'TEST_FORMAL_APP_FORBIDDEN',
  'TEST_GLOBAL_COMMAND_DENIED',
  'TEST_GUILD_ALLOWLIST_REQUIRED',
  'TEST_GUILD_EGRESS_DENIED',
  'TEST_GUILD_LEAVE_DENIED',
  'TEST_GUILD_MUTATION_DENIED',
  'TEST_INTERACTION_SCOPE_DENIED',
  'TEST_INVENTORY_WRITE_FAILED',
  'TEST_JOB_NOT_REVIEWED',
  'TEST_LAUNCHER_REQUIRED',
  'TEST_LAUNCHER_BOUND',
  'TEST_LAUNCHER_DISCONNECTED',
  'TEST_LAUNCHER_LEASE_EXPIRED',
  'TEST_LEDGER_ANOMALY',
  'TEST_LEDGER_ESCALATION',
  'TEST_LEDGER_NOTICE',
  'TEST_LEDGER_POLICY_DISABLED',
  'TEST_LEDGER_PROTECTED_EFFECTS_OFF',
  'TEST_LIVE_BOOTSTRAP_FAILED',
  'TEST_LIVE_CACHE_MISMATCH',
  'TEST_LIVE_EGRESS_AUTH_FAILURES',
  'TEST_LIVE_EGRESS_BUDGET_EXCEEDED',
  'TEST_LIVE_EGRESS_CHANNEL_BUDGET_EXCEEDED',
  'TEST_LIVE_EGRESS_INVALID',
  'TEST_LIVE_EGRESS_RATE_LIMITED',
  'TEST_LIVE_EGRESS_STOPPED',
  'TEST_LIVE_FETCH_DENIED',
  'TEST_LIVE_FETCH_INVALID',
  'TEST_LIVE_HARNESS_ALREADY_INSTALLED',
  'TEST_LIVE_HARNESS_INVALID',
  'TEST_LIVE_INJECTOR_INVALID',
  'TEST_LIVE_INJECTOR_UNSUPPORTED',
  'TEST_LIVE_LAUNCHER_REQUIRED',
  'TEST_LIVE_LAUNCH_ARGUMENT_INVALID',
  'TEST_LIVE_ID_COLLISION',
  'TEST_LIVE_ID_INVALID',
  'TEST_LIVE_ID_TYPE_INVALID',
  'TEST_LIVE_METRICS_INVALID',
  'TEST_LIVE_METRICS_WRITE_FAILED',
  'TEST_LIVE_PAYLOAD_INVALID',
  'TEST_LIVE_READY_SCOPE_DENIED',
  'TEST_LIVE_REGISTRY_INVALID',
  'TEST_LIVE_REGISTRY_WRITE_FAILED',
  'TEST_LIVE_ROOT_INVALID',
  'TEST_LIVE_ROOT_MARKER_CREATED',
  'TEST_LIVE_ROOT_MARKER_INVALID',
  'TEST_LIVE_ROOT_MARKER_MISSING',
  'TEST_LIVE_ROOT_MARKER_PRESENT',
  'TEST_LIVE_ROOT_WRITE_FAILED',
  'TEST_LIVE_SCENARIO_BUDGET_INVALID',
  'TEST_LIVE_SCENARIO_EXECUTION',
  'TEST_LIVE_SCENARIO_INVALID',
  'TEST_LIVE_SCENARIO_LIMIT',
  'TEST_LIVE_SCENARIO_MISSING',
  'TEST_LIVE_SCENARIO_NAME_INVALID',
  'TEST_LIVE_SCENARIO_SCOPE_INVALID',
  'TEST_LIVE_SCOPE_DENIED',
  'TEST_LIVE_STEP_INVALID',
  'TEST_LIVE_CONTENT_INVALID',
  'TEST_LIVE_CONTENT_REAL_ID',
  'TEST_LIVE_CONTENT_URL',
  'TEST_SCENARIO_DONE',
  'TEST_OWNER_BOUND',
  'TEST_OWNER_CHANNEL_REQUIRED',
  'TEST_OWNER_DISCONNECTED',
  'TEST_OWNER_INPUT_REJECTED',
  'TEST_OWNER_LEASE_EXPIRED',
  'TEST_OWNER_REQUIRED',
  'TEST_OWNER_READY',
  'TEST_PRIVATE_EXTENSION_FORBIDDEN',
  'TEST_PROTOCOL_INVALID',
  'TEST_READY_GUILD_MISMATCH',
  'TEST_REST_UNAVAILABLE',
  'TEST_ROUTE_NORMALIZATION_DENIED',
  'TEST_RUNTIME_BOUND',
  'TEST_RUNTIME_EXITED_FAILED',
  'TEST_RUNTIME_EXITED_FORCED',
  'TEST_RUNTIME_EXITED_GRACEFUL',
  'TEST_RUNTIME_EXIT_UNVERIFIED',
  'TEST_RUNTIME_READY',
  'TEST_RUNTIME_START_FAILED',
  'TEST_SESSION_EXPIRED',
  ...STARTUP_FAILURE_CODES,
  'TEST_STARTUP_TIMEOUT',
  'TEST_STOPPING_EGRESS_DENIED',
  'TEST_STOP_ACKNOWLEDGED',
  'TEST_STOP_REQUESTED',
  'TEST_TRUST_FILE_INVALID',
  'TEST_TRUST_NOT_INDEPENDENT',
  'TEST_TRUST_SCHEMA_INVALID',
  'TEST_UNCAUGHT_EXCEPTION',
  'TEST_UNHANDLED_REJECTION',
  'TEST_UNKNOWN_MUTATION_DENIED',
  'TEST_UNKNOWN_READ_DENIED',
  'TEST_USER_READ_DENIED',
  'TEST_WEATHER_PROVIDER_REQUIRED',
  'TEST_WEBHOOK_DENIED',
]);
const STARTUP_TEST_CONTROL_CODES = new Set([
  'TEST_ACTOR_ALLOWLIST_REQUIRED',
  'TEST_AI_PROVIDER_REQUIRED',
  'TEST_APP_IDENTITY_MISMATCH',
  'TEST_ARCHIVE_PATH_REQUIRED',
  'TEST_AUTO_DEPLOY_FORBIDDEN',
  'TEST_CALLBACK_DENIED',
  'TEST_CHANNEL_ALLOWLIST_REQUIRED',
  'TEST_CHANNEL_EGRESS_DENIED',
  'TEST_CHANNEL_GUILD_MISMATCH',
  'TEST_COMMAND_ROUTE_DENIED',
  'TEST_CONTROL_CHANNEL_REQUIRED',
  'TEST_CORPUS_ROOT_INVALID',
  'TEST_DATA_PATH_ALIAS',
  'TEST_DATA_PATH_INVALID',
  'TEST_DATA_ROOT_IN_REPOSITORY',
  'TEST_DATA_ROOT_IN_WORKTREE',
  'TEST_DATA_ROOT_INVALID',
  'TEST_DATA_ROOT_MARKER_IDENTITY_MISMATCH',
  'TEST_DATA_ROOT_MARKER_INVALID',
  'TEST_DATA_ROOT_MARKER_MISMATCH',
  'TEST_DATA_ROOT_MARKER_MISSING',
  'TEST_DATA_ROOT_MISMATCH',
  'TEST_DIAGNOSTIC_PHASE_INVALID',
  'TEST_DM_DENIED',
  'TEST_EXPECTED_APP_FORBIDDEN',
  'TEST_EXPECTED_APP_REQUIRED',
  'TEST_FORBIDDEN_APPS_REQUIRED',
  'TEST_FORMAL_APP_FORBIDDEN',
  'TEST_GLOBAL_COMMAND_DENIED',
  'TEST_GUILD_ALLOWLIST_REQUIRED',
  'TEST_GUILD_EGRESS_DENIED',
  'TEST_GUILD_LEAVE_DENIED',
  'TEST_GUILD_MUTATION_DENIED',
  'TEST_JOB_NOT_REVIEWED',
  'TEST_LAUNCHER_REQUIRED',
  'TEST_OWNER_REQUIRED',
  'TEST_PRIVATE_EXTENSION_FORBIDDEN',
  'TEST_PROTOCOL_INVALID',
  'TEST_READY_GUILD_MISMATCH',
  'TEST_REST_UNAVAILABLE',
  'TEST_ROUTE_NORMALIZATION_DENIED',
  'TEST_STOPPING_EGRESS_DENIED',
  'TEST_UNKNOWN_MUTATION_DENIED',
  'TEST_UNKNOWN_READ_DENIED',
  'TEST_USER_READ_DENIED',
  'TEST_WEATHER_PROVIDER_REQUIRED',
  'TEST_WEBHOOK_DENIED',
]);
const STARTUP_DIAGNOSTIC_CODES = new Set([
  ...STARTUP_TEST_CONTROL_CODES,
  ...STARTUP_FAILURE_CODES,
]);
const ROUTE_DIAGNOSTIC_PATTERN = /^TEST_EGRESS_(?:GET|POST|PUT|PATCH|DELETE|OTHER)_(?:IDENTITY_PREFLIGHT|RUNTIME_PREFLIGHT|LOGIN_WAIT_READY|READY_ENTRY)_(?:EMPTY|ABSOLUTE|API_PREFIX|GATEWAY|CURRENT_APPLICATION|APPLICATION|USER_GUILDS|USER|OAUTH|GUILD|CHANNEL|OTHER)_(?:WS_GATEWAY|CLIENT_APPLICATION|GUILD_MANAGER|CHANNEL_MANAGER|USER_MANAGER|TEST_CONTROL_PREFLIGHT|UNKNOWN)$/;
const SAFE_LINE_PATTERN = /\[TEST_CONTROL\]\s+code=([A-Z0-9_]+)\s+operation=([a-z0-9_]+)/;

function createSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function isSessionId(value) {
  return SESSION_PATTERN.test(String(value || ''));
}

function isStartupNonce(value) {
  return STARTUP_NONCE_PATTERN.test(String(value || ''));
}

function isClosedStartupFreshnessMessage(value) {
  if (!STARTUP_FRESHNESS_TYPES.has(value.type)) return true;
  const keys = Object.keys(value).sort();
  return keys.length === 4 && keys.join(',') === 'nonce,session,type,version' &&
    isStartupNonce(value.nonce);
}

function createControlMessage(type, session, details = {}) {
  if (!CONTROL_TYPES.has(type) || !isSessionId(session)) return null;
  const message = { version: PROTOCOL_VERSION, type, session, ...details };
  return isClosedStartupFreshnessMessage(message) ? Object.freeze(message) : null;
}

function isControlMessage(value, { type, session } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== PROTOCOL_VERSION ||
      !CONTROL_TYPES.has(value.type) || !isSessionId(value.session)) return false;
  if (!isClosedStartupFreshnessMessage(value)) return false;
  if (type && value.type !== type) return false;
  if (session && value.session !== session) return false;
  if (value.reason !== undefined && !STOP_REASONS.has(value.reason)) return false;
  if (value.outcome !== undefined && !EXIT_OUTCOMES.has(value.outcome)) return false;
  if (value.sequence !== undefined && (!Number.isSafeInteger(value.sequence) || value.sequence < 0)) return false;
  return true;
}

function safeControlLine(code, operation) {
  const safeCode = SAFE_CODES.has(code) || ROUTE_DIAGNOSTIC_PATTERN.test(code) ? code : null;
  if (!safeCode || !SAFE_OPERATIONS.has(operation) ||
      (operation === 'startup_diagnostic' && !STARTUP_DIAGNOSTIC_CODES.has(code))) return null;
  return `[TEST_CONTROL] code=${safeCode} operation=${operation}`;
}

function parseSafeControlLine(value) {
  const match = SAFE_LINE_PATTERN.exec(String(value || ''));
  return match ? safeControlLine(match[1], match[2]) : null;
}

function createBoundedLineDrain({
  stream,
  streamName,
  emitLine,
  acceptLine = () => true,
  maxLineBytes = 2048,
  maxTotalBytes = 64 * 1024,
}) {
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  let totalBytes = 0;
  let suppressionReported = false;

  function suppress() {
    if (suppressionReported) return;
    suppressionReported = true;
    emitLine(safeControlLine(
      streamName === 'stdout' ? 'TEST_CHILD_STDOUT_SUPPRESSED' : 'TEST_CHILD_STDERR_SUPPRESSED',
      'launcher'
    ));
  }

  function inspect(line) {
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) return suppress();
    const safe = parseSafeControlLine(line);
    if (safe && acceptLine(safe)) emitLine(safe);
    else if (line.trim()) suppress();
  }

  function onData(chunk) {
    totalBytes += chunk.length;
    if (totalBytes > maxTotalBytes) {
      buffered = '';
      suppress();
      return;
    }
    buffered += decoder.write(chunk);
    if (Buffer.byteLength(buffered, 'utf8') > maxLineBytes * 2) {
      buffered = '';
      suppress();
      return;
    }
    const lines = buffered.split(/\r?\n/u);
    buffered = lines.pop() || '';
    for (const line of lines) inspect(line);
  }

  function onEnd() {
    buffered += decoder.end();
    if (buffered) inspect(buffered);
    buffered = '';
  }

  stream.on('data', onData);
  stream.on('end', onEnd);
  return Object.freeze({
    close() {
      stream.off('data', onData);
      stream.off('end', onEnd);
      buffered = '';
    },
  });
}

module.exports = {
  CONTROL_TYPES,
  EXIT_OUTCOMES,
  PROTOCOL_VERSION,
  SAFE_CODES,
  SAFE_OPERATIONS,
  STARTUP_DIAGNOSTIC_CODES,
  STARTUP_TEST_CONTROL_CODES,
  STOP_REASONS,
  createBoundedLineDrain,
  createControlMessage,
  createSessionId,
  isControlMessage,
  isSessionId,
  isStartupNonce,
  parseSafeControlLine,
  safeControlLine,
};

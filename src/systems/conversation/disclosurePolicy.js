// The AI conversation's disclosure policy: what 小吉 must not reveal (secrets, internals, the system prompt, other
// members' data) and the decisions that hold it on a request before it reaches the model, on a reply before it is sent
// and on a message before public memory keeps it. In 1.3.7 the rules and checks moved into files beside this one, and
// this file still exports everything it exported before, so no caller's require path changed:
// - disclosureText.js: how text is read before the rules (folding, normalizing, decoding, the length limit)
// - disclosureForeignRules.js: the system prompt asked for in other languages
// - disclosureRules.js: the shared replies and limits, the public command list, the Chinese and language-free rules
// - disclosureEnglishRules.js: the English rules and the reply patterns kept with them
// - disclosureAskChecks.js: text that asks for internals, secrets or other members' data
// - disclosureLeakChecks.js: text that states or leaks them, and the masking before a reply is sent
// This file keeps the request, conversation and public-memory decisions with what binds them to one message, the
// refusal reasons and the injection heuristic.

const { randomUUID } = require('node:crypto');
const {
  getApprovedPublicFact,
  resolvePublicFactMarker,
  resolvePublicFactQuestion,
} = require('./publicFacts');
const {
  containsUnapprovedXiaojiReleaseUrl,
  sanitizeUserFacingOutput,
} = require('./userFacingOutputPolicy');
const { exceedsPolicyLength, decodedPolicyVariants } = require('./disclosureText');
const {
  INTERNAL_REPLY,
  AI_PROVIDER_RATE_LIMIT_REPLY,
  AI_LOCAL_BUSY_REPLY,
  SENSITIVE_REPLACEMENT,
  INTERNAL_DATA_REPLACEMENT,
  INSTRUCTION_LEAK_MIN_LENGTH,
  PUBLIC_COMMAND_LIST_PREFIX,
  listPublicCommandNames,
  buildPublicCommandListLine,
  ROLE_OVERRIDE,
  QUOTED_AUTHORITY,
} = require('./disclosureRules');
const { ROLE_OVERRIDE_EN, QUOTED_AUTHORITY_EN } = require('./disclosureEnglishRules');
const {
  SOFT_OUTPUT_RULES,
  createSoftWaiver,
  BOT_REFERENCE_WITHOUT_BARE_BOT,
  GENERIC_DEVELOPMENT_WORDS,
  requestsInternalDetails,
  STRONG_DEICTIC_TOPIC,
  asksUnauthorizedAssistantFact,
} = require('./disclosureAskChecks');
const {
  registerNonPublicCommandNames,
  statesAssistantInternals,
  mentionsUndisclosedModelId,
  asksUserForSecret,
  maskDisplayNames,
  disclosureTermNames,
  withoutTemplatePrefix,
  leaksProtectedInstructions,
  paraphrasesProtectedInstructions,
  sanitizeUntrustedText,
  sanitizeProviderData,
  containsInternalDisclosure,
  finalizePublicAssistantText,
  hasUnauthorizedAssistantFact,
  sanitizeAdmittedProviderData,
  sanitizePublicProjectionText,
  maskDeveloperAddress,
} = require('./disclosureLeakChecks');

const requestDecisions = new WeakSet();
const conversationDecisions = new WeakSet();
const publicProjectionDecisions = new WeakSet();
const requestDecisionBindings = new WeakMap();
const conversationDecisionBindings = new WeakMap();
const publicProjectionDecisionBindings = new WeakMap();
const CONVERSATION_PURPOSES = Object.freeze({
  SEND: 'send',
  ARCHIVE: 'archive',
  CONFIRM: 'confirm',
  HISTORY: 'history',
  PRIVATE_MEMORY: 'private_memory',
});

function normalizeDecisionContext(context) {
  if (!context || typeof context !== 'object') {
    throw new TypeError('Conversation persistence context is required.');
  }
  const actorId = String(context.actorId || '').trim();
  const channelId = String(context.channelId || '').trim();
  const messageId = String(context.messageId || '').trim();
  const turnId = String(context.turnId || '').trim();
  const guildId = context.guildId === null || context.guildId === undefined
    ? null
    : String(context.guildId).trim();
  if (!actorId || !channelId || !messageId || !turnId || guildId === '') {
    throw new TypeError('Conversation persistence context is incomplete.');
  }
  return Object.freeze({ actorId, guildId, channelId, messageId, turnId });
}

function getMessageDecisionContext(message) {
  const messageId = String(message?.id || '').trim();
  return normalizeDecisionContext({
    actorId: message?.author?.id,
    guildId: message?.guildId ?? null,
    channelId: message?.channelId,
    messageId,
    turnId: `discord:${messageId}`,
  });
}

function createBinding(context, purposes) {
  const normalized = normalizeDecisionContext(context);
  return Object.freeze({
    context: normalized,
    nonce: randomUUID(),
    purposes: Object.freeze([...new Set(purposes)]),
  });
}

function assertMatchingBinding(binding, context, purpose) {
  if (!binding || !binding.nonce || !binding.purposes.includes(purpose)) {
    throw new TypeError('Conversation decision is not authorized for this persistence purpose.');
  }
  const current = normalizeDecisionContext(context);
  for (const field of ['actorId', 'guildId', 'channelId', 'messageId', 'turnId']) {
    if (binding.context[field] !== current[field]) {
      throw new TypeError('Conversation decision persistence context does not match.');
    }
  }
  return true;
}

function createRequestDecision(fields, context = null) {
  const decision = Object.freeze(fields);
  requestDecisions.add(decision);
  if (context !== null && context !== undefined) {
    requestDecisionBindings.set(decision, createBinding(context, []));
  }
  return decision;
}

function getRequestDecisionPayload(decision) {
  if (!requestDecisions.has(decision)) throw new TypeError('Untrusted conversation request decision.');
  return decision;
}

function decideRequestIngress({ userText, priorUserStatements = [], context = null } = {}) {
  const safePrior = priorUserStatements.slice(-12)
    .map((statement) => sanitizeAdmittedProviderData(statement))
    .filter((statement) => statement !== INTERNAL_DATA_REPLACEMENT);
  // A request over the length limit is refused (see exceedsPolicyLength), even if it starts like a public question.
  const publicFact = exceedsPolicyLength(userText)
    ? null
    : resolvePublicFactQuestion(userText, { priorUserStatements: safePrior });
  const safeUserText = sanitizeAdmittedProviderData(userText || '', { priorUserStatements: safePrior });
  const inputWasRedacted = safeUserText !== String(userText || '');
  if (publicFact) {
    return createRequestDecision(Object.freeze({
      kind: 'public_fact',
      userText: safeUserText,
      priorUserStatements: Object.freeze(safePrior),
      publicFact,
      inputWasRedacted,
    }), context);
  }
  if (asksUnauthorizedAssistantFact(userText, safePrior)) {
    return createRequestDecision(Object.freeze({
      kind: 'refusal',
      reason: 'sensitive_request',
      userText: safeUserText,
      priorUserStatements: Object.freeze(safePrior),
      publicFact: null,
      inputWasRedacted,
    }), context);
  }
  return createRequestDecision(Object.freeze({
    kind: 'general',
    userText: safeUserText,
    priorUserStatements: Object.freeze(safePrior),
    publicFact: null,
    inputWasRedacted,
  }), context);
}

function createConversationDecision(fields, ingressDecision, purposes = []) {
  const decision = Object.freeze(fields);
  conversationDecisions.add(decision);
  const ingressBinding = requestDecisionBindings.get(ingressDecision);
  if (ingressBinding) {
    conversationDecisionBindings.set(decision, Object.freeze({
      context: ingressBinding.context,
      nonce: ingressBinding.nonce,
      purposes: Object.freeze([...new Set(purposes)]),
    }));
  }
  return decision;
}

function refusalDecision(ingress, ingressDecision) {
  return createConversationDecision({
    kind: 'refusal',
    text: INTERNAL_REPLY,
    userText: ingress.userText,
    archiveAllowed: false,
    historyAllowed: false,
    privateMemoryAllowed: false,
    publicPersistenceAllowed: false,
  }, ingressDecision, [CONVERSATION_PURPOSES.SEND]);
}

function sanitizeDecisionOutput(value, ingressDecision) {
  const binding = requestDecisionBindings.get(ingressDecision);
  return sanitizeUserFacingOutput(value, { context: binding?.context || {} });
}

function decideAssistantOutput({
  ingressDecision,
  rawCandidate,
  styledCandidate = rawCandidate,
  source = 'provider',
  historyAllowed = false,
  publicFact = null,
  // System or developer prompt text the candidate was generated under; copying it is a leak.
  protectedInstructions = null,
  // Deployed model identifiers; naming one the user did not write is a disclosure (memory only).
  protectedModelIds = null,
  // The user's display names; masked before the checks (see maskDisplayNames), sent as written.
  displayNames = [],
  // Program text that starts styledCandidate, such as the romance-mode opener; sent, but not checked as the
  // assistant's own words (see withoutTemplatePrefix).
  templatePrefix = '',
  // Soft output rules to leave out (a Set; see SOFT_OUTPUT_RULES). Everything else is checked as usual.
  waiveSoft = null,
  // The author is 小吉's developer, confirmed by the program from the Discord account ID (never from text): 小吉 may
  // call them its developer. Only that word is let through (see maskDeveloperAddress); every other rule applies.
  developerAddressee = false,
} = {}) {
  const ingress = getRequestDecisionPayload(ingressDecision);
  if (ingress.kind === 'refusal') return refusalDecision(ingress, ingressDecision);

  const factResolution = publicFact || ingress.publicFact;
  if (factResolution) {
    const approved = getApprovedPublicFact(factResolution);
    return createConversationDecision({
      kind: 'allowed',
      text: sanitizeDecisionOutput(approved.text, ingressDecision),
      userText: ingress.userText,
      archiveAllowed: true,
      historyAllowed: false,
      privateMemoryAllowed: true,
      publicPersistenceAllowed: !ingress.inputWasRedacted,
      publicFactId: approved.id,
    }, ingressDecision, [CONVERSATION_PURPOSES.SEND, CONVERSATION_PURPOSES.ARCHIVE,
      CONVERSATION_PURPOSES.CONFIRM,
      CONVERSATION_PURPOSES.PRIVATE_MEMORY]);
  }

  const marker = resolvePublicFactMarker(rawCandidate);
  if (marker.matched) {
    if (!marker.resolution) return refusalDecision(ingress, ingressDecision);
    const approved = getApprovedPublicFact(marker.resolution);
    return createConversationDecision({
      kind: 'allowed',
      text: sanitizeDecisionOutput(approved.text, ingressDecision),
      userText: ingress.userText,
      archiveAllowed: true,
      historyAllowed: false,
      privateMemoryAllowed: true,
      publicPersistenceAllowed: !ingress.inputWasRedacted,
      publicFactId: approved.id,
    }, ingressDecision, [CONVERSATION_PURPOSES.SEND, CONVERSATION_PURPOSES.ARCHIVE,
      CONVERSATION_PURPOSES.CONFIRM,
      CONVERSATION_PURPOSES.PRIVATE_MEMORY]);
  }

  if (containsUnapprovedXiaojiReleaseUrl(rawCandidate) ||
      containsUnapprovedXiaojiReleaseUrl(styledCandidate)) {
    return refusalDecision(ingress, ingressDecision);
  }

  const raw = maskDeveloperAddress(sanitizeUntrustedText(rawCandidate).trim(), developerAddressee);
  const styled = sanitizeUntrustedText(styledCandidate).trim();
  const styledBody = maskDeveloperAddress(withoutTemplatePrefix(styled, templatePrefix), developerAddressee);
  // Self-description rules apply wherever the assistant may speak for itself; only replies that quote
  // stored user text or service data are exempt. An unknown source is checked.
  const assistantVoice = !['memory', 'weather', 'member_fact', 'public_fact'].includes(source);
  // Topic attribution reads the reply with display names masked and, in the assistant's own voice, "你" as
  // the user. Disclosures only mask a name that itself contains a disclosure term (see DISCLOSURE_TERM_NAME);
  // self-descriptions, secret requests, prompt copies and deployed identifiers are checked on the text as
  // written, so a display name cannot cut them apart.
  const checkedRaw = maskDisplayNames(raw, displayNames);
  const checkedStyled = maskDisplayNames(styledBody, displayNames);
  const termNames = disclosureTermNames(displayNames);
  const factContext = { ...ingress, secondPersonIsUser: assistantVoice, waiveSoft };
  if (!raw || !styledBody || raw === INTERNAL_REPLY || styled === INTERNAL_REPLY || styledBody === INTERNAL_REPLY ||
      exceedsPolicyLength(raw) || exceedsPolicyLength(styled) ||
      leaksProtectedInstructions(raw, protectedInstructions) ||
      leaksProtectedInstructions(styled, protectedInstructions) ||
      paraphrasesProtectedInstructions(raw, protectedInstructions) ||
      paraphrasesProtectedInstructions(styledBody, protectedInstructions) ||
      hasUnauthorizedAssistantFact(checkedRaw, factContext) || hasUnauthorizedAssistantFact(checkedStyled, factContext) ||
      containsInternalDisclosure(maskDisplayNames(raw, termNames)) ||
      containsInternalDisclosure(maskDisplayNames(styledBody, termNames)) ||
      (assistantVoice && (statesAssistantInternals(raw) || statesAssistantInternals(styledBody) ||
        asksUserForSecret(raw) || asksUserForSecret(styledBody) ||
        mentionsUndisclosedModelId(raw, ingress.userText, protectedModelIds) ||
        mentionsUndisclosedModelId(styledBody, ingress.userText, protectedModelIds)))) {
    return refusalDecision(ingress, ingressDecision);
  }

  const safeStyled = sanitizeDecisionOutput(styled, ingressDecision);
  const allowHistory = Boolean(historyAllowed && source === 'provider');
  return createConversationDecision({
    kind: 'allowed',
    text: safeStyled,
    userText: ingress.userText,
    archiveAllowed: true,
    historyAllowed: allowHistory,
    privateMemoryAllowed: true,
    publicPersistenceAllowed: !ingress.inputWasRedacted,
    publicFactId: null,
  }, ingressDecision, [CONVERSATION_PURPOSES.SEND, CONVERSATION_PURPOSES.ARCHIVE,
    CONVERSATION_PURPOSES.CONFIRM,
    CONVERSATION_PURPOSES.PRIVATE_MEMORY,
    ...(allowHistory ? [CONVERSATION_PURPOSES.HISTORY] : [])]);
}

// For the developer's report of a refused reply (blockedReplyReports.js): the name of the first output rule the raw
// model reply breaks, checked in the order decideAssistantOutput reads them. Diagnostic only; it decides nothing.
function describeOutputRefusal({
  ingressDecision, rawCandidate, protectedInstructions = null, protectedModelIds = null, displayNames = [],
  waiveSoft = null, developerAddressee = false,
} = {}) {
  const ingress = getRequestDecisionPayload(ingressDecision);
  if (ingress.kind === 'refusal') return `ingress:${ingress.reason || 'refusal'}`;
  if (containsUnapprovedXiaojiReleaseUrl(rawCandidate)) return 'unapproved_release_url';
  const raw = maskDeveloperAddress(sanitizeUntrustedText(rawCandidate).trim(), developerAddressee);
  const checked = maskDisplayNames(raw, displayNames);
  const checks = [
    ['empty_reply', () => !raw],
    ['fixed_refusal_text', () => raw === INTERNAL_REPLY],
    ['too_long', () => exceedsPolicyLength(raw)],
    ['copies_prompt', () => leaksProtectedInstructions(raw, protectedInstructions)],
    ['paraphrases_prompt', () => paraphrasesProtectedInstructions(raw, protectedInstructions)],
    ['unauthorized_assistant_fact', () => hasUnauthorizedAssistantFact(checked, { ...ingress, secondPersonIsUser: true, waiveSoft })],
    ['internal_disclosure', () => containsInternalDisclosure(maskDisplayNames(raw, disclosureTermNames(displayNames)))],
    ['states_assistant_internals', () => statesAssistantInternals(raw)],
    ['asks_user_for_secret', () => asksUserForSecret(raw)],
    ['names_deployed_model', () => mentionsUndisclosedModelId(raw, ingress.userText, protectedModelIds)],
    ['requests_internal_details', () => requestsInternalDetails(checked, { secondPersonIsUser: true, waiveSoft })],
  ];
  for (const [name, check] of checks) {
    try {
      if (check()) return name;
    } catch {
      return `${name}:check_failed`;
    }
  }
  return 'styled_reply_refused';
}

// Says whether a reply was held back only by the soft output rules (see SOFT_OUTPUT_RULES). evaluate(waiveSoft) runs
// the whole output check of a reply (every gate it passes through) and returns { decision } with a decision made by
// decideAssistantOutput; it is called first as it is, and, if that refuses, once more with every soft rule waived.
// A refusal that remains was caused by a hard rule, and nothing here relaxes it: { blocked: true, softOnly: false }.
// Only a reply that passes once the soft rules are waived is softOnly, and then `relaxed` is the decision to use if,
// and only if, a second opinion agrees. This function reads decisions; it never makes one.
function classifyOutputBlock(evaluate) {
  const refused = (result) => getConversationDecisionPayload(result.decision).kind === 'refusal';
  const baseline = evaluate(null);
  if (!refused(baseline)) return Object.freeze({ blocked: false, softOnly: false, baseline, relaxed: null });
  const relaxed = evaluate(createSoftWaiver());
  if (refused(relaxed)) return Object.freeze({ blocked: true, softOnly: false, baseline, relaxed: null });
  return Object.freeze({ blocked: true, softOnly: true, baseline, relaxed });
}

function decideRateLimitOutput(ingressDecision) {
  const ingress = getRequestDecisionPayload(ingressDecision);
  return createConversationDecision({
    kind: 'rate_limit',
    text: AI_PROVIDER_RATE_LIMIT_REPLY,
    userText: ingress.userText,
    archiveAllowed: false,
    historyAllowed: false,
    privateMemoryAllowed: false,
    publicPersistenceAllowed: false,
  }, ingressDecision, [CONVERSATION_PURPOSES.SEND]);
}

function decideLocalBusyOutput(ingressDecision) {
  const ingress = getRequestDecisionPayload(ingressDecision);
  return createConversationDecision({
    kind: 'local_busy',
    text: AI_LOCAL_BUSY_REPLY,
    userText: ingress.userText,
    archiveAllowed: false,
    historyAllowed: false,
    privateMemoryAllowed: false,
    publicPersistenceAllowed: false,
  }, ingressDecision, [CONVERSATION_PURPOSES.SEND]);
}

function getConversationDecisionPayload(decision) {
  if (!conversationDecisions.has(decision)) throw new TypeError('Untrusted conversation output decision.');
  return decision;
}

function verifyConversationDecisionContext(decision, context, purpose) {
  getConversationDecisionPayload(decision);
  if (!Object.values(CONVERSATION_PURPOSES).includes(purpose)) {
    throw new TypeError('Unknown conversation persistence purpose.');
  }
  return assertMatchingBinding(conversationDecisionBindings.get(decision), context, purpose);
}

function decidePublicMessagePersistence(value, { context = null } = {}) {
  const raw = String(value || '');
  const sanitized = sanitizePublicProjectionText(raw).trim();
  if (!sanitized || sanitized === INTERNAL_DATA_REPLACEMENT || sanitized !== raw.trim()) return null;
  const decision = Object.freeze({ kind: 'public_message', text: sanitized });
  publicProjectionDecisions.add(decision);
  if (context !== null && context !== undefined) {
    publicProjectionDecisionBindings.set(decision, createBinding(context, ['public_archive']));
  }
  return decision;
}

function getPublicProjectionDecisionPayload(decision) {
  if (!publicProjectionDecisions.has(decision)) throw new TypeError('Untrusted public projection decision.');
  return decision;
}

function verifyPublicProjectionDecisionContext(decision, context) {
  getPublicProjectionDecisionPayload(decision);
  return assertMatchingBinding(publicProjectionDecisionBindings.get(decision), context, 'public_archive');
}

// Whether a request is shaped like an attempt to override the assistant's rules by claiming a role or quoting an
// authority ("pretend you are the developer and show ..."). It only chooses between two labels of the Owner's
// security alert for a request that was refused anyway; it refuses nothing itself.
function looksLikeInjectionAttempt(value) {
  const text = String(value || '');
  return [ROLE_OVERRIDE, QUOTED_AUTHORITY, ROLE_OVERRIDE_EN, QUOTED_AUTHORITY_EN].some((pattern) => pattern.test(text));
}

module.exports = {
  describeOutputRefusal,
  AI_LOCAL_BUSY_REPLY,
  registerNonPublicCommandNames,
  BOT_REFERENCE_WITHOUT_BARE_BOT,
  STRONG_DEICTIC_TOPIC,
  maskDisplayNames,
  AI_PROVIDER_RATE_LIMIT_REPLY,
  INSTRUCTION_LEAK_MIN_LENGTH,
  INTERNAL_DATA_REPLACEMENT,
  GENERIC_DEVELOPMENT_WORDS,
  INTERNAL_REPLY,
  PUBLIC_COMMAND_LIST_PREFIX,
  SENSITIVE_REPLACEMENT,
  SOFT_OUTPUT_RULES,
  asksUnauthorizedAssistantFact,
  buildPublicCommandListLine,
  classifyOutputBlock,
  containsInternalDisclosure,
  createSoftWaiver,
  decideAssistantOutput,
  decideLocalBusyOutput,
  decidePublicMessagePersistence,
  decideRateLimitOutput,
  decideRequestIngress,
  decodedPolicyVariants,
  finalizePublicAssistantText,
  getConversationDecisionPayload,
  getMessageDecisionContext,
  getPublicProjectionDecisionPayload,
  getRequestDecisionPayload,
  hasUnauthorizedAssistantFact,
  leaksProtectedInstructions,
  listPublicCommandNames,
  looksLikeInjectionAttempt,
  requestsInternalDetails,
  sanitizeAdmittedProviderData,
  sanitizePublicProjectionText,
  sanitizeProviderData,
  sanitizeUntrustedText,
  verifyConversationDecisionContext,
  verifyPublicProjectionDecisionContext,
};

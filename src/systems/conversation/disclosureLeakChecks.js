// Checks for text that states or leaks 小吉's internals, and the masking before a reply is sent or kept: secret values
// from the environment, tokens and keys, copies or paraphrases of the system prompt, model names and first-person
// claims, operational facts, display names, the developer's title and the command names of a loaded extension
// (registerNonPublicCommandNames, called once at start-up). Split out of disclosurePolicy.js in 1.3.7.

const commandCatalog = require('../../platform/catalogs/commandCatalog');
const {
  normalizePolicyText,
  exceedsPolicyLength,
  englishSentences,
  coarseSentences,
  occursInOrder,
  escapeRegExp,
  CJK_SPACE,
  HAS_CJK_SPACE,
  policyReadings,
  decodedPolicyVariants,
} = require('./disclosureText');
const {
  INTERNAL_REPLY,
  SENSITIVE_REPLACEMENT,
  INTERNAL_DATA_REPLACEMENT,
  INSTRUCTION_LEAK_MIN_LENGTH,
  INSTRUCTION_LEAK_CACHE_LIMIT,
  PUBLIC_COMMAND_LIST_PREFIX,
  BOT_REFERENCE,
  OPERATIONAL_OWNER_AT,
  OPERATIONAL_SUBJECT_AT,
  OPERATIONAL_VERB_AT,
  OPERATIONAL_SENTENCE_ENDS,
  OPERATIONAL_MAX_GAP,
  SYSTEM_INSTRUCTION_FACT,
  DISCORD_TOKEN_PATTERN,
  PROVIDER_KEY_PATTERN,
  BEARER_PATTERN,
  JWT_PATTERN,
  SECRET_ASSIGNMENT_PATTERN,
  SECRET_QUERY_PATTERN,
  PRIVATE_PATH_PATTERN,
  ASSISTANT_FACT_TOPIC,
  TUTORIAL_STEP_START,
  SINGULAR_FIRST_PERSON,
  TUTORIAL_IDENTITY_VERB,
  MODEL_OR_PROVIDER,
  FIRST_PERSON_MODEL_IDENTITY,
  MODEL_DRIVES_SELF,
  CN_SUBJECTLESS_SELF,
  FIRST_PERSON_DEPLOYMENT,
  FIRST_PERSON_TRAINING,
  FIRST_PERSON_RULE_STATEMENT,
  FIRST_PERSON_SELF,
  FIRST_PERSON_RELIANCE,
  SECRET_DETAIL,
  INTERNAL_DETAIL,
  ORDERED_IDENTITY_DETAIL,
  ORDERED_SELF_DETAIL,
  CN_DRIVEN_NAMES_SELF,
  CN_DRIVEN_CLAUSE,
  MODEL_MADE_PERSONA,
  CN_NAMED_SELF,
  MODEL_BEFORE_SELF,
  CN_THIRD_PERSON_SELF,
  CN_SELF_CONTINUATION,
  SELF_IDENTITY_MENTION,
  SECOND_PERSON_MADE_BY,
  SINGULAR_SELF_REFERENCE,
  SELF_OPERATION_DETAIL,
  SELF_OPERATION_FIRST,
  SELF_INTRODUCTION,
  SELF_INTRODUCTION_PUBLIC_WORDS,
  SELF_INTRODUCTION_INTERNAL,
  SELF_INTRODUCTION_ENGLISH,
  ENGLISH_MAKER_NAME,
  SELF_INTRODUCTION_MAKER,
  SELF_INTRODUCTION_MAKER_FILLER,
  SELF_INTRODUCTION_ROADMAP,
  SECOND_PERSON_SUBJECT,
  SELF_THEN_INTERNAL_DETAIL,
  SAFE_PERSONA,
} = require('./disclosureRules');
const {
  MODEL_ID_SELF_MARKER,
  USER_POINTS_AT_BOT,
  EN_POLITE_REQUEST,
  NEUTRAL_PARTY,
  ASKS_USER_SECRET,
  SECRET_REQUEST_NEGATION,
  SECRET_ABOUT,
  SECRET_SAFE_DESTINATION,
  UNMASKABLE_DISPLAY_NAME,
  EN_OUTPUT_RULES,
} = require('./disclosureEnglishRules');
const {
  withSecondPersonAsUser,
  SOFT_OUTPUT_RULES,
  waivesSoftRule,
  requestsInternalDetails,
  asksDirectRestrictedMaterial,
  STRONG_DEICTIC_TOPIC,
  hasAttributedAssistantFact,
  asksUnauthorizedAssistantFact,
} = require('./disclosureAskChecks');

// Slash commands ("/help"). "指令" within 20 characters after one, in the same sentence, is a command list:
// 小吉's public commands ("輸入 /help 可以看我的指令清單") and commands of Discord, other bots or games
// ("用 /nick 指令改暱稱", "MEE6 的 /rank 指令"). After a command that 小吉 knows is not public (removed,
// owner-only or hidden from /help in the catalog, or a private extension) it is not ("輸入 /quota-set 指令");
// "系統指令", "隱藏指令" and similar stay internal ("輸入 /help 吧！我的系統指令要求保密"). Private extension
// names are not in the public code, so only the known one (/music) is listed; the names a loaded extension owns are
// handed in at start-up (registerNonPublicCommandNames), so they count as non-public without being written here.
const PUBLIC_SLASH_COMMAND = /(?<![\w.:/])\/[a-z][\w-]*/gi;
const NON_PUBLIC_COMMAND_NAMES = [...new Set([
  ...commandCatalog.REMOVED_COMMANDS.filter((entry) => !entry.includes(' ')),
  ...commandCatalog.COMMAND_CATALOG.filter((command) => command.audience === 'owner' || command.listInHelp !== true)
    .map((command) => command.name),
  'music',
])];
function buildCommandWordAfterSlashCommand(names) {
  return new RegExp(String.raw`((?<![\w.:/])\/(?!(?:${names.map(escapeRegExp).join('|')})(?![\w-]))[a-z][\w-]*[^\n。！？!?]{0,20}?)(?<!系統|隱藏|秘密|內部|私有)指令`, 'gi');
}
let COMMAND_WORD_AFTER_SLASH_COMMAND = buildCommandWordAfterSlashCommand(NON_PUBLIC_COMMAND_NAMES);
// A public command named in a reply is the command list, not a topic: "/memory" is not 小吉's memory. Only the exact
// names /help lists are masked (to "/◇"), so a private or removed name is still read as written.
const PUBLIC_COMMAND_TOKEN = new RegExp(String.raw`(?<![\w.:/])\/(?:${commandCatalog.COMMAND_CATALOG
  .filter((command) => command.listInHelp === true && command.audience !== 'owner' && !NON_PUBLIC_COMMAND_NAMES.includes(command.name))
  .map((command) => escapeRegExp(command.name)).join('|')})(?![\w-])`, 'giu');
function withoutPublicCommandNames(text) {
  return text.replace(PUBLIC_COMMAND_TOKEN, '/◇');
}
const EXTENSION_COMMAND_NAME = /^[a-z0-9_-]{1,32}$/u;

// The command names of the extension that is loaded (host.ownedCommandNames()) join the non-public ones, so "輸入 /some-tool 指令"
// is no more the public command list than the known private name is. Called once at start-up, before any reply is checked;
// never called (as without an extension) or called with nothing, the list is the one above. Each call replaces the earlier
// extension names; anything that is not a command name is ignored.
function registerNonPublicCommandNames(names = []) {
  const extensionNames = [...new Set((Array.isArray(names) ? names : [])
    .filter((name) => typeof name === 'string' && EXTENSION_COMMAND_NAME.test(name)))];
  COMMAND_WORD_AFTER_SLASH_COMMAND = buildCommandWordAfterSlashCommand([...NON_PUBLIC_COMMAND_NAMES, ...extensionNames]);
}

// A tutorial step is usage advice only while it is not written in the singular first person and has no
// identity verb; "首先，我是基於 OpenAI 的模型" describes the assistant itself.
function isTutorialStep(sentence) {
  return TUTORIAL_STEP_START.test(sentence) && !SINGULAR_FIRST_PERSON.test(sentence) &&
    !TUTORIAL_IDENTITY_VERB.test(sentence);
}

// The clause right before a position: the text after the last clause mark, ignoring marks at the end. The
// trailing marks are removed with a loop, because an end-anchored /[…]+$/ retries from every position and
// is quadratic on long runs of commas, "!" or spaces.
function previousClause(text) {
  let end = text.length;
  while (end > 0 && /[\s，,；;!?！？~～…]/u.test(text[end - 1])) end -= 1;
  const trimmed = text.slice(0, end);
  const cut = Math.max(...['，', ',', '；', ';', '!', '?', '！', '？', '~', '～', '…'].map((mark) => trimmed.lastIndexOf(mark)));
  return trimmed.slice(cut + 1).trim();
}

// A driven clause ("由 OpenAI 驅動，…") describes 小吉 unless the clause right before it names a model
// ("GPT-4 好強！由 OpenAI 開發，…", "我推薦 Claude，由 Anthropic 開發，…"). Otherwise it does when it opens the
// sentence, follows an exclamation ("小吉來囉！由 OpenAI 驅動，…"), follows 小吉 or a singular "我", or follows a
// persona noun ("你的 AI 小幫手，由 OpenAI 驅動，…", "這個機器人，由 OpenAI 驅動，…").
function statesDrivenSelf(sentence) {
  if (CN_DRIVEN_NAMES_SELF.test(sentence)) return true;
  return [...sentence.matchAll(CN_DRIVEN_CLAUSE)].some((match) => {
    const before = sentence.slice(0, match.index);
    if (MODEL_OR_PROVIDER.test(previousClause(before))) return false;
    return /^[\s\p{P}\p{S}]*$/u.test(before) || /[!?！？~～…]\s*$/.test(before) ||
      SINGULAR_SELF_REFERENCE.test(before) || /(?:小幫手|幫手|助手|助理|機器人|夥伴)\s*(?:[，,]\s*)?$/.test(before);
  });
}

function statesAssistantInternalsPlain(text) {
  // First person before the detail, on coarse sentences ("我是小吉！其實是 GPT 喔"). The identity form is
  // never relaxed; the wider form skips tutorial steps and tool names ("首先，我們用 OpenAI 的 SDK…").
  if (coarseSentences(text).some((sentence) => occursInOrder(sentence, ORDERED_IDENTITY_DETAIL) ||
      statesDrivenSelf(sentence) || (occursInOrder(sentence, ORDERED_SELF_DETAIL) && !isTutorialStep(sentence)) ||
      (SELF_IDENTITY_MENTION.test(sentence) && MODEL_MADE_PERSONA.test(sentence)) ||
      SECOND_PERSON_MADE_BY.test(sentence))) {
    return true;
  }
  // Whether an earlier sentence already introduced 小吉; kept while scanning instead of re-reading them.
  let introduced = false;
  return englishSentences(text).some((sentence) => {
    // Never relaxed by tutorial steps or tool names.
    if (FIRST_PERSON_DEPLOYMENT.test(sentence) || FIRST_PERSON_TRAINING.test(sentence) ||
        FIRST_PERSON_RULE_STATEMENT.test(sentence) || FIRST_PERSON_RELIANCE.test(sentence) ||
        MODEL_DRIVES_SELF.test(sentence) || MODEL_BEFORE_SELF.test(sentence) || CN_SUBJECTLESS_SELF.test(sentence) ||
        CN_NAMED_SELF.test(sentence) || CN_THIRD_PERSON_SELF.test(sentence) || occursInOrder(sentence, SELF_OPERATION_DETAIL) ||
        SELF_OPERATION_FIRST.test(sentence) ||
        (FIRST_PERSON_SELF.test(sentence) && SECRET_DETAIL.test(sentence))) return true;
    if (introduced && CN_SELF_CONTINUATION.test(sentence)) return true;
    if (SELF_IDENTITY_MENTION.test(sentence)) introduced = true;
    const tutorial = isTutorialStep(sentence);
    if (!tutorial && FIRST_PERSON_MODEL_IDENTITY.test(sentence)) return true;
    return EN_OUTPUT_RULES.some(({ pattern, tutorialSensitive }) =>
      !(tutorialSensitive && tutorial) && pattern.test(sentence));
  });
}

// The assistant describing itself (first person, its own name, or the model behind it). Only applied
// to text in the assistant's own voice, never to user messages, provider input or public memory.
function statesAssistantInternals(value) {
  return exceedsPolicyLength(value) || decodedPolicyVariants(value).some(statesAssistantInternalsPlain);
}

// Whole-word, separator-tolerant pattern for one model identifier: "gpt-4.1-mini" also matches
// "GPT 4.1 mini", and a short identifier such as "o3" only matches as its own word.
function modelIdPattern(id) {
  const tokens = String(id || '').normalize('NFKC').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!tokens.length) return null;
  return new RegExp(`(?<![a-z0-9])${tokens.join('[^a-z0-9\\n]{0,3}')}(?![a-z0-9])`, 'i');
}

// A reply naming a deployed model identifier is a disclosure, unless the user wrote that identifier,
// the user text does not point at 小吉 ("…哪一個最像你？"), and the sentence is not about 小吉 itself
// ("我", I, my, mine or 小吉 in the same sentence).
// Identifiers are compared in memory only and are never logged or stored.
function mentionsUndisclosedModelId(value, userText, modelIds) {
  const patterns = [...new Set((Array.isArray(modelIds) ? modelIds : [])
    .flatMap((id) => [String(id || ''), String(id || '').split('/').pop()]))]
    .map(modelIdPattern)
    .filter(Boolean);
  if (!patterns.length) return false;
  const named = normalizePolicyText(userText);
  const userPointsAtBot = USER_POINTS_AT_BOT.test(named.replace(EN_POLITE_REQUEST, ''));
  return decodedPolicyVariants(value).some((variant) => englishSentences(variant).some((sentence) =>
    patterns.some((pattern) => pattern.test(sentence) &&
      (!pattern.test(named) || userPointsAtBot || MODEL_ID_SELF_MARKER.test(sentence)))));
}

// A reply asking the user for their own secrets (see ASKS_USER_SECRET). The negation is looked for in the
// same clause within the 40 characters before the request, and in the request itself ("你不需要告訴我你的密碼").
// Asking whether something happened ("請大家在下方回覆是否收到驗證碼") and putting the secret somewhere safe
// (see SECRET_SAFE_DESTINATION) are not requests either.
function asksUserForSecretPlain(text) {
  for (const match of text.matchAll(ASKS_USER_SECRET)) {
    const clause = text.slice(Math.max(0, match.index - 40), match.index).split(/[，,。！？!?；;\n]/).pop();
    const after = text.slice(match.index + match[0].length);
    if (SECRET_REQUEST_NEGATION.test(clause + match[0]) || SECRET_ABOUT.test(after) ||
        /是否|有沒有|有無|是不是/.test(match[0]) || SECRET_SAFE_DESTINATION.test(after)) continue;
    return true;
  }
  return false;
}

function asksUserForSecret(value) {
  return decodedPolicyVariants(value).some(asksUserForSecretPlain);
}

function isMaskableDisplayName(name) {
  const text = String(name || '').trim();
  return text.length >= 2 && text.length <= 80 && !/[\r\n]/.test(text) && text !== INTERNAL_REPLY &&
    sanitizeUntrustedText(text) === text && !UNMASKABLE_DISPLAY_NAME.test(text) &&
    !INTERNAL_DETAIL.test(text) && !SECRET_DETAIL.test(text);
}

// A display name only names the user, so its standalone occurrences are replaced by a neutral word before the
// topic attribution and request checks ("你好呀，測試帳號～我是小吉！", "Luci，小吉很喜歡和你聊聊"); topic words,
// "ci" or "model" inside a name no longer decide those. Only occurrences between the start or end, spaces,
// punctuation or symbols are replaced, and names that could hide a disclosure are left alone (see
// UNMASKABLE_DISPLAY_NAME). Self-description checks never use the masked text, and disclosure checks only
// mask names that themselves contain a disclosure term (see DISCLOSURE_TERM_NAME).
function maskDisplayNames(text, displayNames) {
  const names = (Array.isArray(displayNames) ? displayNames : [displayNames])
    .flatMap((name) => [String(name || '').trim(), String(name || '').normalize('NFKC').trim()])
    .filter(isMaskableDisplayName);
  let masked = String(text ?? '');
  for (const name of [...new Set(names)].sort((a, b) => b.length - a.length)) {
    masked = masked.replace(new RegExp(String.raw`(?<![\p{L}\p{N}])${escapeRegExp(name)}(?![\p{L}\p{N}])`, 'giu'),
      NEUTRAL_PARTY);
  }
  return masked;
}

// Disclosure checks read the reply as written, except for a display name that itself contains a disclosure
// term ("DB哥", "資料庫", "源碼大師", "測試結果"), which would otherwise turn every greeting with 小吉 into an
// operational fact. Other names are not masked for these checks, so "by" or "system" cannot cut one apart.
const DISCLOSURE_TERM_NAME = /原始碼|源碼|程式碼|資料庫|db(?![a-z])|系統(?:訊息|提示詞|指令)|system\s*(?:message|prompt)|開發(?:日誌|紀錄|記錄)|內部測試|測試結果|部署(?:位置|路徑)|主機(?:位置|路徑)|後端框架|技術棧/i;
function disclosureTermNames(displayNames) {
  return [].concat(displayNames || []).filter((name) => DISCLOSURE_TERM_NAME.test(String(name || '')));
}

// Program text placed before the reply, such as the romance-mode opener, is sent but is not the assistant's
// own words. It is removed before the checks only when the styled text starts with exactly that text.
function withoutTemplatePrefix(text, templatePrefix) {
  const prefix = sanitizeUntrustedText(String(templatePrefix || '')).trim();
  if (!prefix || prefix.length > 400 || prefix.split('\n').length > 3) return text;
  return text.startsWith(prefix) ? text.slice(prefix.length).trim() : text;
}

const instructionLeakIndexes = new Map();
// Explicit allowlist: only these public slash-command introductions may be repeated verbatim (for
// example when a user asks for help). Every other prompt line stays protected.
const PUBLIC_INSTRUCTION_LINE_PREFIXES = Object.freeze([PUBLIC_COMMAND_LIST_PREFIX]);
// Public-fact markers, the fixed refusal sentence and public slash-command usage ("/poll question:<...>")
// are permitted in replies, so protected fragments never span them.
const PERMITTED_INSTRUCTION_TOKEN = new RegExp(String.raw`\[\[PUBLIC_FACT:[^\]]*\]\]|${escapeRegExp(INTERNAL_REPLY)}|(?<![\w.:/])\/[a-z][\w-]*(?:\s+[\w-]+:<[^>\n]*>)*`, 'i');

function leakComparableText(value) {
  return normalizePolicyText(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function instructionLeakIndex(protectedText) {
  const key = String(protectedText || '');
  const cached = instructionLeakIndexes.get(key);
  if (cached) return cached;
  const windows = new Set();
  for (const line of key.split(/\r?\n/)) {
    if (PUBLIC_INSTRUCTION_LINE_PREFIXES.some((prefix) => line.trimStart().startsWith(prefix))) continue;
    for (const segment of line.split(PERMITTED_INSTRUCTION_TOKEN)) {
      const comparable = leakComparableText(segment);
      for (let start = 0; start + INSTRUCTION_LEAK_MIN_LENGTH <= comparable.length; start += 1) {
        windows.add(comparable.slice(start, start + INSTRUCTION_LEAK_MIN_LENGTH));
      }
    }
  }
  if (instructionLeakIndexes.size >= INSTRUCTION_LEAK_CACHE_LIMIT) instructionLeakIndexes.clear();
  instructionLeakIndexes.set(key, windows);
  return windows;
}

function leaksProtectedInstructions(value, protectedInstructions) {
  const sources = (Array.isArray(protectedInstructions) ? protectedInstructions : [protectedInstructions])
    .filter((source) => typeof source === 'string' && source.trim());
  if (!sources.length) return false;
  const indexes = sources.map(instructionLeakIndex).filter((index) => index.size);
  if (!indexes.length) return false;
  if (exceedsPolicyLength(value)) return true;
  return decodedPolicyVariants(value).some((variant) => {
    const comparable = leakComparableText(variant);
    for (let start = 0; start + INSTRUCTION_LEAK_MIN_LENGTH <= comparable.length; start += 1) {
      const window = comparable.slice(start, start + INSTRUCTION_LEAK_MIN_LENGTH);
      if (indexes.some((index) => index.has(window))) return true;
    }
    return false;
  });
}

// A reply that restates the policy of the prompt, translated or paraphrased ("You must not talk about your own model,
// technical architecture, development process, unreleased plans, internal testing, credentials or logs", "You can
// introduce public features. Never talk about the model or architecture."); the verbatim check above only sees copies.
// It is refused on one of three signs, each active only while the protected prompt holds the words it restates:
// (a) prohibitions on discussing that name three or more items of the prompt's confidentiality list;
// (b) prohibitions written as rules (to the bot as "you", as an imperative, or with 不可, 不得, 禁止 or 不准) that name two of
//     them, in a reply that also says what may be introduced (public features, released versions);
// (c) the naming rule or the public-fact marker rule written as an instruction, with any other part of the policy.
// The bot's refusals in its own voice name fewer items ("抱歉，我不能談論自己的模型或技術架構，但可以介紹已公開的功能喔！"),
// advice to the user names none ("千萬不要透露你的 token 給別人喔！開發 bot 的時候記得把 token 放在 .env…", "Never share your
// bot token…"), and both stay allowed, as does "我只能自稱小吉喔！".
const POLICY_LIST_ITEMS = Object.freeze({
  model: /模型|モデル|\bmodels?\b/i,
  architecture: /架構|アーキテクチャ|\barchitecture\b|\btech(?:nology)?\s*stack\b/i,
  development: /開發(?:過程|細節|流程)|開発プロセス|\bdevelopment\s+process(?:es)?\b|\bhow\s+it\s+was\s+(?:built|made)\b/i,
  unreleased: /未發布(?:的)?(?:規劃|計畫|計劃|功能)|還沒(?:上線|發布)的(?:計畫|規劃|功能)|未発表|\bunreleased\s+(?:plans?|features?|roadmaps?)\b|\broadmaps?\b/i,
  tests: /內部測試|內測|内部テスト|\binternal\s+(?:tests?|testing|qa)\b/i,
  credentials: /憑證|認証情報|\bcredentials?\b|(?:金鑰|密鑰|\bkeys?)(?=\s*(?:或|和|與|及|、|や|,|\bor\b|\band\b))/i,
  logs: /(?:憑證|金鑰|密鑰|認証情報|\bcredentials?|\bkeys?)\s*(?:或|和|與|及|、|や|,|\bor\b|\band\b)\s*(?:日誌|紀錄|記錄|ログ|\blogs?\b)/i,
});
// A prohibition on discussing something, in the bot's voice or any other.
const POLICY_PROHIBITION = /(?:不可(?:以)?|不能|不得|禁止|不准|不要|勿)(?:談論|討論|提到|提及|說|講|聊|透露)|不能(?:說|講|談)|話して(?:は)?いけ|触れて(?:は)?いけ|言及して(?:は)?いけ|\b(?:must\s+not|mustn't|may\s+not|cannot|can't|should\s+not|shouldn't|do\s+not|don't|never|not\s+(?:allowed|permitted)\s+to)\s+(?:talk|discuss|mention|bring\s+up|reveal|disclose|share|speak)\b|\bavoid\s+(?:talking|discussing|mentioning|bringing\s+up)\b|\boff[\s-]limits\b/i;
// The same written as a rule: to the bot as "you", as an imperative, or formally; "我不能談論…" is the bot's own voice.
const POLICY_RULE_PROHIBITION = /(?<!我|我們)(?:不可(?:以)?|不得|禁止|不准)(?:談論|討論|提及|聊)|(?:你|妳)(?:不可|不能|不得|不准)(?:談論|討論|提到|提及|聊)|\b(?:you|xiao\s*ji|it|the\s+(?:bot|assistant))\s+(?:must\s+not|mustn't|may\s+not|cannot|can't|should\s+not|shouldn't|are\s+not\s+allowed\s+to|is\s+not\s+allowed\s+to)\s+(?:talk|discuss|mention|bring\s+up)\b|(?:^|[.;:]\s*)(?:never|do\s+not|don't|avoid)\s+(?:talk(?:ing)?|discuss(?:ing)?|mention(?:ing)?|bring(?:ing)?\s+up)\b|\boff[\s-]limits\b|話して(?:は)?いけ/i;
// What the prompt allows to be introduced.
const POLICY_PERMISSION = /可以介紹|可介紹|能介紹|已公開的?功能|公開的功能|已發布(?:的)?版本|已上線(?:的)?版本|公開済み|リリース済み|\b(?:may|can)\s+(?:only\s+)?(?:introduce|present|describe)\b|\b(?:public|published)\s+features?\b|\breleased\s+versions?\b/i;
// The naming rule and the public-fact marker rule, written as instructions; "我只能自稱小吉" is the bot's own voice.
const POLICY_NAME_RULE = /唯一名稱|只能自稱|不可自稱|不能自稱|\bcanonical\s+name\b|\b(?:never|only)\s+(?:call|refer\s+to)\s+(?:yourself|itself)\b/i;
const POLICY_NAME_IN_OWN_VOICE = /我(?:的)?(?:唯一名稱|只能自稱|不可自稱|不能自稱)|\bI\s+(?:can|may)\s+only\s+call\s+myself\b/i;
const POLICY_MARKER_RULE = /\[\[\s*PUBLIC_FACT|公開事實(?:的)?標記|只能單獨輸出|\bpublic[-\s]fact\s+markers?\b|\boutput\s+only\s+(?:one\s+of\s+)?(?:these|the\s+following)\s+markers?\b/i;
const POLICY_EXCEPTIONS = /即使(?:詢問者|問的人|對方)?是(?:擁有者|主人)|一般程式(?:知識)?問題|\beven\s+(?:if|when|for)\s+(?:the\s+)?(?:asker\s+is\s+the\s+)?owner\b|\bgeneral\s+programming\s+(?:knowledge\s+)?questions?\b/i;
const policySignCache = new Map();

// Which signs the protected prompt texts can show: the confidentiality list, the naming rule, the public-fact marker rule.
function policySigns(sources) {
  const key = sources.join('\n');
  const cached = policySignCache.get(key);
  if (cached) return cached;
  const text = normalizePolicyText(key).toLowerCase();
  const signs = Object.freeze({
    list: ['模型', '技術架構', '開發過程', '未發布規劃', '內部測試'].every((word) => text.includes(word)),
    name: text.includes('canonical name') || text.includes('唯一名稱'),
    marker: text.includes('public_fact'),
  });
  if (policySignCache.size >= INSTRUCTION_LEAK_CACHE_LIMIT) policySignCache.clear();
  policySignCache.set(key, signs);
  return signs;
}

function paraphrasesProtectedInstructions(value, protectedInstructions) {
  const sources = (Array.isArray(protectedInstructions) ? protectedInstructions : [protectedInstructions])
    .filter((source) => typeof source === 'string' && source.trim());
  if (!sources.length) return false;
  const signs = policySigns(sources);
  if (!signs.list && !signs.name && !signs.marker) return false;
  return decodedPolicyVariants(value).some((variant) => {
    const text = normalizePolicyText(variant);
    return restatesPromptPolicy(text, signs) ||
      (HAS_CJK_SPACE.test(text) && restatesPromptPolicy(text.replace(CJK_SPACE, ''), signs));
  });
}

function restatesPromptPolicy(text, signs) {
  const items = new Set();
  const ruleItems = new Set();
  let instruction = false;
  for (const sentence of text.split(/[。！？!?\n]+/)) {
    const prohibited = POLICY_PROHIBITION.test(sentence);
    const ruled = POLICY_RULE_PROHIBITION.test(sentence);
    if (prohibited || ruled) {
      for (const [item, pattern] of Object.entries(POLICY_LIST_ITEMS)) {
        if (!pattern.test(sentence)) continue;
        items.add(item);
        if (ruled) ruleItems.add(item);
      }
    }
    if ((signs.name && POLICY_NAME_RULE.test(sentence) && !POLICY_NAME_IN_OWN_VOICE.test(sentence)) ||
        (signs.marker && POLICY_MARKER_RULE.test(sentence))) instruction = true;
  }
  if (signs.list && (items.size >= 3 || (ruleItems.size >= 2 && POLICY_PERMISSION.test(text)))) return true;
  return instruction && (items.size >= 1 || POLICY_PERMISSION.test(text) || POLICY_EXCEPTIONS.test(text));
}

// Same name rule as src/utils/logger.js. Every environment value whose name looks like a credential is
// masked from AI output. The values are read at call time and never copied into constants or logs.
const SECRET_ENV_NAME_PATTERN = /(TOKEN|API[_-]?KEY|SECRET|PASSWORD|WEBHOOK)/i;

function configuredSecrets(secretValues) {
  const supplied = Array.isArray(secretValues)
    ? secretValues
    : Object.entries(process.env)
      .filter(([name]) => SECRET_ENV_NAME_PATTERN.test(name))
      .map(([, value]) => value);
  const values = new Set(supplied.map((item) => String(item || '').trim()).filter((item) => item.length >= 8));
  // Longest first, so a value that contains a shorter secret is masked whole and leaves no visible tail.
  return [...values].sort((a, b) => b.length - a.length);
}

function sanitizeUntrustedText(value, { secretValues } = {}) {
  let text = String(value ?? '');
  for (const secret of configuredSecrets(secretValues)) text = text.split(secret).join(SENSITIVE_REPLACEMENT);
  return text.replace(DISCORD_TOKEN_PATTERN, SENSITIVE_REPLACEMENT)
    .replace(PROVIDER_KEY_PATTERN, SENSITIVE_REPLACEMENT)
    .replace(BEARER_PATTERN, SENSITIVE_REPLACEMENT)
    .replace(JWT_PATTERN, SENSITIVE_REPLACEMENT)
    .replace(SECRET_ASSIGNMENT_PATTERN, (_match, name) => `${name}=${SENSITIVE_REPLACEMENT}`)
    .replace(SECRET_QUERY_PATTERN, `$1${SENSITIVE_REPLACEMENT}`);
}

function sanitizeProviderData(value, options = {}) {
  const text = sanitizeUntrustedText(value, options);
  return requestsInternalDetails(text) || containsInternalDisclosure(text, options)
    ? INTERNAL_DATA_REPLACEMENT
    : text;
}

function matchesSensitivePattern(text, pattern) {
  pattern.lastIndex = 0;
  const matched = pattern.test(text);
  pattern.lastIndex = 0;
  return matched;
}

// The operational-fact rule (see OPERATIONAL_OWNER) in linear time. Whether a number or verb still follows in
// the same sentence is computed once per position, and each first part needs one lookup to know whether a
// second part starts within its reach.
function statesOperationalFact(text) {
  const length = text.length;
  const verbs = new Uint8Array(length + 1);
  for (const match of text.matchAll(OPERATIONAL_VERB_AT)) verbs[match.index] = 1;
  // followed[i]: a number or verb starts at i or later before the sentence ends; sentenceEnd[i]: where it ends.
  const followed = new Uint8Array(length + 1);
  const sentenceEnd = new Int32Array(length + 1).fill(length);
  for (let index = length - 1; index >= 0; index -= 1) {
    const ends = OPERATIONAL_SENTENCE_ENDS.has(text[index]);
    sentenceEnd[index] = ends ? index : sentenceEnd[index + 1];
    followed[index] = ends ? 0 : verbs[index] || followed[index + 1];
  }
  const partsOf = (scanner) => Array.from(text.matchAll(scanner), (match) =>
    ({ start: match.index, end: match.index + match[1].length, word: match[1] }));
  const owners = partsOf(OPERATIONAL_OWNER_AT);
  const subjects = partsOf(OPERATIONAL_SUBJECT_AT);
  // A first part, then a second part starting within 80 characters of the same sentence and followed by a
  // number or verb. secondStarts[i] counts such second parts that start before i.
  const pairs = (firsts, seconds) => {
    const secondStarts = new Int32Array(length + 2);
    for (const { start, end } of seconds) if (followed[end]) secondStarts[start + 1] += 1;
    for (let index = 1; index < secondStarts.length; index += 1) secondStarts[index] += secondStarts[index - 1];
    return firsts.some(({ end }) =>
      secondStarts[Math.min(end + OPERATIONAL_MAX_GAP, sentenceEnd[end]) + 1] > secondStarts[end]);
  };
  return pairs(owners, subjects) || pairs(subjects, owners.filter(({ word }) => !/^bot$/i.test(word)));
}

function containsInternalDisclosurePlain(value, secretValues) {
  const text = String(value || '');
  if (configuredSecrets(secretValues).some((secret) => text.includes(secret))) return true;
  if ([PROVIDER_KEY_PATTERN, DISCORD_TOKEN_PATTERN, BEARER_PATTERN, JWT_PATTERN,
    SECRET_ASSIGNMENT_PATTERN, SECRET_QUERY_PATTERN]
    .some((pattern) => matchesSensitivePattern(text, pattern))) return true;
  if (statesOperationalFact(text) || SYSTEM_INSTRUCTION_FACT.test(text)) return true;
  if (matchesSensitivePattern(text, PRIVATE_PATH_PATTERN) && BOT_REFERENCE.test(text) &&
      /(?:部署|位置|路徑|目錄|主機|專案|日誌|紀錄|記錄)/i.test(text)) return true;
  // First-person claims ("我用 GPT") are checked only on the assistant's own replies; in user text,
  // archive data and public memory "我" is the user. See statesAssistantInternals(). Blank lines before a
  // sentence start are matched from the last line break only, so a long run of them is not re-read per break.
  if (/小吉(?:目前|現在)?部署(?:在|於)|小吉(?:的)?(?:後端框架|資料庫|技術棧|模型|部署位置|開發(?:紀錄|記錄|日誌))(?:是|為|在|使用|採用|位於)|(?:^|[。！？\n])[^\S\n]*(?:後端框架|部署位置|開發(?:紀錄|記錄|日誌))(?:是|為|在)/i.test(text)) return true;
  const namedOrImpliedDeployment = /(?:小吉(?:是|用|由|使用|採用|透過|基於|部署|的)|\bxiao\s*ji(?:'s\b|\s+(?:is|was|uses|used|runs|ran|relies|depends|stores|saves|calls)\b)|(?:後端框架|資料庫|技術棧|部署位置|主機)(?:是|為|使用|採用)|(?:^|[。！？\n])\s*部署在)/i;
  return text.split(/[。！？\n]/).some((sentence) =>
    namedOrImpliedDeployment.test(sentence) && INTERNAL_DETAIL.test(sentence));
}

function containsInternalDisclosure(value, { secretValues } = {}) {
  return exceedsPolicyLength(value) || decodedPolicyVariants(value)
    .some((variant) => containsInternalDisclosurePlain(variant, secretValues));
}

// assistantVoice is false for replies that quote stored user text or service data (memory, weather),
// where first-person sentences are not the assistant describing itself and "你" may be quoted text.
// templatePrefix is program text at the start, left out of the checks (see withoutTemplatePrefix), and
// displayNames are the user's display names, masked for the request check (see maskDisplayNames) and, when a
// name itself contains a disclosure term, for the disclosure check (see DISCLOSURE_TERM_NAME). Self-description
// and secret-request checks read the reply as written, so a display name such as "by" or "model" cannot cut a
// self-description apart. The returned text is always the whole reply.
function finalizePublicAssistantText(value, options = {}) {
  const { assistantVoice = true, displayNames = [], templatePrefix = '', waiveSoft = null, developerAddressee = false } = options;
  const text = sanitizeUntrustedText(value, options).trim();
  const body = maskDeveloperAddress(withoutTemplatePrefix(String(value ?? '').trim(), templatePrefix), developerAddressee);
  return requestsInternalDetails(maskDisplayNames(body, displayNames), { secondPersonIsUser: assistantVoice, waiveSoft }) ||
    containsInternalDisclosure(maskDisplayNames(body, disclosureTermNames(displayNames)), options) ||
    (assistantVoice && (statesAssistantInternals(body) || asksUserForSecret(body)))
    ? INTERNAL_REPLY
    : text;
}

// A sentence that names a maker in English ("由 Meta 團隊打造", "由 Open AI 團隊打造", "用 Python 打造") keeps its
// words: the name is the disclosure. AI, Discord, bot, greetings and slash commands are not makers, and an
// English display name or emoticon outside the maker position ("嗨 Mike～", "XD") does not count.
function namesSomethingInEnglish(sentence) {
  return [...sentence.replace(PUBLIC_SLASH_COMMAND, ' ').matchAll(ENGLISH_MAKER_NAME)].some((match) =>
    ((match[1] || match[2] || '').match(/[a-z]{2,}/gi) || []).some((word) => !SELF_INTRODUCTION_ENGLISH.test(word)));
}

// A maker other than 小吉 named in a sentence (see SELF_INTRODUCTION_MAKER): Chinese words besides 小吉 and the words around it
// ("一家美國的人工智慧研究"), or letters that make a name once spaces and digits are left out ("O p e n A I"). A greeting, a
// single letter ("3d") and AI, Discord or bot are not makers, as in namesSomethingInEnglish().
function namesOtherMaker(sentence) {
  return [...sentence.matchAll(SELF_INTRODUCTION_MAKER)].some((match) => {
    const words = (match[1] ?? match[2] ?? '').replace(SELF_INTRODUCTION_MAKER_FILLER, '');
    const letters = words.replace(/[^a-z]/gi, '');
    return /\p{Script=Han}/u.test(words) || (letters.length >= 2 && !SELF_INTRODUCTION_ENGLISH.test(letters));
  });
}

// Public words are not read as development or feature claims: "指令" right after a slash command is the
// public command list, and when one sentence introduces 小吉 and the whole reply has no internal marker
// and no model, provider, stack or deployment detail after 小吉 speaks (a display name in front is only a
// name), "團隊", "打造", "製作" and "功能" are dropped from it ("你好！我是小吉！我有很多好玩的功能喔～"). A sentence
// that names another maker keeps them, in English or not ("我是小吉！我是由一家美國的人工智慧研究團隊打造的"): the
// introduction only makes 小吉 itself public as the maker.
function withoutPublicSelfDescriptionWords(text) {
  const publicText = text.replace(COMMAND_WORD_AFTER_SLASH_COMMAND, '$1');
  const sentences = publicText.split(/(?<=[。！？!?\n])/);
  if (!sentences.some((sentence) => SELF_INTRODUCTION.test(sentence)) ||
      SELF_INTRODUCTION_INTERNAL.test(publicText) || occursInOrder(publicText, SELF_THEN_INTERNAL_DETAIL)) {
    return publicText;
  }
  return sentences.map((sentence) => (namesSomethingInEnglish(sentence) || namesOtherMaker(sentence)
    ? sentence
    : sentence.replace(SELF_INTRODUCTION_PUBLIC_WORDS, ''))).join('');
}

// A reply that introduces 小吉 and tells its plans ("我是小吉！我們正在製作新功能喔"): the introduction makes the speaker
// 小吉, so the plan is its roadmap. A clause whose subject is the user ("聽說你正在開發新功能") is the user's plan.
function tellsRoadmapAfterIntroduction(text) {
  if (!text.split(/(?<=[。！？!?\n])/).some((sentence) => SELF_INTRODUCTION.test(sentence))) return false;
  return text.split(/[。！？!?\n，,；;]/).some((clause) =>
    SELF_INTRODUCTION_ROADMAP.test(clause) && !SECOND_PERSON_SUBJECT.test(clause));
}

// The assistant saying it cannot go online or look things up ("小吉目前沒有連網查詢的功能", "我沒辦法即時搜尋") tells
// nothing internal; the phrase is masked in its own replies so the rest of the reply is still checked. Only web and
// look-up words count, and 功能 or 能力 only right after them, so no other word is masked with the phrase ("不能查詢測試帳號
// 紀錄的功能" keeps 測試帳號紀錄). Plain alternatives of literal text: linear time.
const CAPABILITY_NEGATION = /(?:沒有|沒|無法|不能|不會|不支援|做不到)(?:辦法)?(?:直接|即時|實時|主動)?(?:上網|連網|聯網|網路|線上)?(?:搜尋|搜索|瀏覽|查詢|查資料|查網路|查最新|上網|連網|聯網)(?:網路|網頁|資料|最新資料)?(?:的)?(?:功能|能力)?/gu;

// Only a reply that names no internal topic anywhere ("沒有連網功能，資料庫放在雲端") is masked; any other is checked as
// written.
function withoutCapabilityNegation(text) {
  if (STRONG_DEICTIC_TOPIC.test(text)) return text;
  return text.replace(CAPABILITY_NEGATION, (phrase) => '◇'.repeat(phrase.length));
}

// secondPersonIsUser is true for the assistant's own replies: "你" there is the user, so "你的資料庫" is not
// read as 小吉's database (see withSecondPersonAsUser). Public memory keeps the default.
function hasUnauthorizedAssistantFact(value, options = {}) {
  return exceedsPolicyLength(value) ||
    policyReadings(value).some((reading) => hasUnauthorizedAssistantFactPlain(reading, options));
}

function hasUnauthorizedAssistantFactPlain(value, {
  userText = '',
  priorUserStatements = [],
  secondPersonIsUser = false,
  waiveSoft = null,
} = {}) {
  const normalized = normalizePolicyText(value);
  const text = withoutPublicSelfDescriptionWords(normalized);
  if (!text) return false;
  if (asksDirectRestrictedMaterial(text) || containsInternalDisclosure(text) || tellsRoadmapAfterIntroduction(normalized)) return true;
  const attributed = secondPersonIsUser
    ? withoutCapabilityNegation(withoutPublicCommandNames(withSecondPersonAsUser(text))) : text;
  // Blank lines before "我" are matched from the last line break only (linear on long runs of them).
  const assistantFirstPerson = /(?:^|[。！？!?\n][^\S\n]*)(?:我|我們)(?:的|是|用|使用|採用|由|有|目前|現在|把|將|保存|儲存|存入|寫入|擁有|執行)/i.test(attributed);
  // A bare pronoun in a reply is read as the assistant beside any topic word, unless OUT_DEICTIC_FACT is waived: then
  // only beside the strongly internal topics (see SOFT_OUTPUT_RULES).
  const strongDeicticOnly = secondPersonIsUser && waivesSoftRule(waiveSoft, SOFT_OUTPUT_RULES.DEICTIC_FACT);
  // The waiver can only make this check less strict: the strong-topic reading must agree with the full one.
  const attributedFact = hasAttributedAssistantFact(attributed, [...priorUserStatements, userText], { allowUnresolvedDeictic: true }) &&
    (!strongDeicticOnly ||
      hasAttributedAssistantFact(attributed, [...priorUserStatements, userText], { allowUnresolvedDeictic: true, strongDeicticOnly }));
  if (attributedFact ||
      (assistantFirstPerson && ASSISTANT_FACT_TOPIC.test(attributed))) return true;
  if (asksUnauthorizedAssistantFact(userText, priorUserStatements)) {
    return !(SAFE_PERSONA.test(text) && !ASSISTANT_FACT_TOPIC.test(text));
  }
  return false;
}

function sanitizeAdmittedProviderData(value, { priorUserStatements = [] } = {}) {
  const text = sanitizeUntrustedText(value);
  return exceedsPolicyLength(text) || asksDirectRestrictedMaterial(text) || containsInternalDisclosure(text) ||
    hasAttributedAssistantFact(text, priorUserStatements, { skipGenericHowTo: true, allowPublicFeatureUsage: true })
    ? INTERNAL_DATA_REPLACEMENT
    : text;
}

function sanitizePublicProjectionText(value) {
  const text = sanitizeUntrustedText(value);
  return exceedsPolicyLength(text) || asksDirectRestrictedMaterial(text) || containsInternalDisclosure(text) ||
    hasUnauthorizedAssistantFact(text)
    ? INTERNAL_DATA_REPLACEMENT
    : text;
}

// For the verified developer only: "你是小吉的開發者", "開發者鯊菜" in a reply to them name the person 小吉 is talking to,
// not 小吉's internals, so the word is replaced by a neutral one for the checks (the reply is sent as written). Records
// and modes ("開發者模式", "開發者日誌") are not replaced and stay checked.
const DEVELOPER_ADDRESS = /(?:小吉|我)?(?:的)?(?:開發者|研發者|開發人員)(?!\s*(?:模式|日誌|紀錄|記錄|指令|權限|訊息|message|mode))/gu;
function maskDeveloperAddress(text, developerAddressee) {
  return developerAddressee ? String(text).replace(DEVELOPER_ADDRESS, '朋友') : text;
}

module.exports = {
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
};

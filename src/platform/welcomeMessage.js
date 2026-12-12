'use strict';

// The text of a welcome message, in one place for the command that sets it (/set-welcome), the service that sends it
// and the gate that lets a welcome through to Discord (src/systems/safety/publicEffectAuthority.js). All three use the
// same rules, so a text the command accepts is a text the gate accepts, and a text the gate would refuse never gets
// stored.
//
// A server may set its own text with two placeholders: {member} (a mention of the new member) and {server} (the
// server's name). What the text may contain is deliberately narrow, because the welcome is sent by the bot on its own
// whenever someone joins: it may mention only the new member, and it never carries a link or a mass mention.
//
// Nothing here loads another module, so the platform, the services and the commands can all use it.

const DEFAULT_WELCOME_TEMPLATE = '歡迎 {member} 加入伺服器！小吉在這裡向你打招呼～';
const WELCOME_TEMPLATE_MAX_LENGTH = 300;
// Discord's limit for one message.
const WELCOME_CONTENT_MAX_LENGTH = 2000;
const SERVER_NAME_MAX_LENGTH = 50;
const FALLBACK_SERVER_NAME = '這個伺服器';
const WELCOME_PLACEHOLDERS = Object.freeze(['{member}', '{server}']);

const SNOWFLAKE = /^\d{17,20}$/u;
// A member id that is only used to check a text before it is stored; no real member has it.
const SAMPLE_MEMBER_ID = '10000000000000000';
const SAMPLE_SERVER_NAME = '示範伺服器';

function defaultWelcomeContent(memberId) {
  return `歡迎 <@${memberId}> 加入伺服器！小吉在這裡向你打招呼～`;
}

// The ways a text can be refused. A code, so the command can say which one in its own words.
const WELCOME_PROBLEMS = Object.freeze({
  EMPTY: 'empty',
  TOO_LONG: 'too_long',
  UNKNOWN_PLACEHOLDER: 'unknown_placeholder',
  MASS_MENTION: 'mass_mention',
  MENTION: 'mention',
  LINK: 'link',
  CONTROL: 'control',
});

// The only Discord tokens a welcome may hold besides the new member's own mention: a channel mention (it does not
// notify anyone) and a custom emoji.
function allowedTokens(memberId) {
  return new RegExp(`<@${memberId}>|<#\\d{17,20}>|<a?:\\w{2,32}:\\d{17,20}>`, 'gu');
}

// The first problem a finished welcome (placeholders already filled in) has, or null when it may be sent.
function findWelcomeContentProblem(content, memberId) {
  if (typeof content !== 'string' || !SNOWFLAKE.test(String(memberId))) return WELCOME_PROBLEMS.EMPTY;
  if (content === defaultWelcomeContent(memberId)) return null;
  if (!content.trim()) return WELCOME_PROBLEMS.EMPTY;
  if (content.length > WELCOME_CONTENT_MAX_LENGTH) return WELCOME_PROBLEMS.TOO_LONG;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(content)) return WELCOME_PROBLEMS.CONTROL;
  if (/@(?:everyone|here)/iu.test(content)) return WELCOME_PROBLEMS.MASS_MENTION;
  if (/(?:https?|ftp):\/\/|discord(?:app)?\.(?:gg|com\/invite)|www\./iu.test(content)) return WELCOME_PROBLEMS.LINK;
  // Every "<" that starts a Discord token must be one of the allowed tokens ("<3" and a lone "<" are plain text).
  if (/<[^\s\d]/u.test(content.replace(allowedTokens(memberId), ''))) return WELCOME_PROBLEMS.MENTION;
  return null;
}

function isAllowedWelcomeContent(content, memberId) {
  return findWelcomeContentProblem(content, memberId) === null;
}

// A server name that is safe to put into the text: no angle brackets, @, or link.
function safeServerName(name) {
  const cleaned = String(name ?? '')
    .replace(/(?:https?|ftp):\/\/\S*/giu, '')
    .replace(/discord(?:app)?\.(?:gg|com\/invite)\S*/giu, '')
    .replace(/[<>@]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, SERVER_NAME_MAX_LENGTH)
    .trim();
  return cleaned || FALLBACK_SERVER_NAME;
}

// The template with its placeholders filled in. One pass, so a server name that happens to read "{member}" stays as it is.
function renderWelcomeContent(template, { memberMention, serverName } = {}) {
  const values = { member: String(memberMention), server: safeServerName(serverName) };
  return String(template).replace(/\{(member|server)\}/gu, (_match, key) => values[key]);
}

// The text a server's admin typed, ready to store: "\n" typed as two characters becomes a line break (a slash command
// option is a single line), the ends are trimmed, and the text is checked as it would be sent for a sample member.
// { ok: true, template } or { ok: false, problem, detail }.
function validateWelcomeTemplate(input) {
  const template = String(input ?? '').replace(/\\n/gu, '\n').trim();
  if (!template) return { ok: false, problem: WELCOME_PROBLEMS.EMPTY };
  if (template.length > WELCOME_TEMPLATE_MAX_LENGTH) return { ok: false, problem: WELCOME_PROBLEMS.TOO_LONG };
  const unknown = (template.match(/\{[^{}\n]*\}/gu) || []).filter((placeholder) => !WELCOME_PLACEHOLDERS.includes(placeholder));
  if (unknown.length) return { ok: false, problem: WELCOME_PROBLEMS.UNKNOWN_PLACEHOLDER, detail: unknown[0] };
  const sample = renderWelcomeContent(template, { memberMention: `<@${SAMPLE_MEMBER_ID}>`, serverName: SAMPLE_SERVER_NAME });
  const problem = findWelcomeContentProblem(sample, SAMPLE_MEMBER_ID);
  return problem ? { ok: false, problem } : { ok: true, template };
}

module.exports = {
  DEFAULT_WELCOME_TEMPLATE,
  WELCOME_CONTENT_MAX_LENGTH,
  WELCOME_PLACEHOLDERS,
  WELCOME_PROBLEMS,
  WELCOME_TEMPLATE_MAX_LENGTH,
  defaultWelcomeContent,
  findWelcomeContentProblem,
  isAllowedWelcomeContent,
  renderWelcomeContent,
  safeServerName,
  validateWelcomeTemplate,
};

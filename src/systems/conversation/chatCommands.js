// A slash command prepared in a chat with 小吉. The model only proposes one (provider.js: propose_reminder,
// propose_calendar_event, propose_daily_checkin, propose_game); 小吉 shows what will run, written as the slash command
// it is the same as, with 確認 and 取消 buttons. Only the member who asked may press them, within two minutes, in the
// same channel. 確認 runs that member's real command through the button press (interactionCreate.js passes the
// runner), so it has the same checks, limits and replies as typing the command; nothing runs before the press.
const crypto = require('node:crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { getGame } = require('../../platform/catalogs/gameCatalog');

const CUSTOM_ID_PREFIX = 'chatcmd|1|';
const PROPOSAL_TTL_MS = 2 * 60 * 1000;
// Proposals waiting for a press; the oldest is dropped past this, so a flood cannot grow the map without end.
const MAX_PENDING_PROPOSALS = 500;
const COMMAND_PROPOSAL_TOOLS = Object.freeze([
  'propose_reminder', 'propose_calendar_event', 'propose_daily_checkin', 'propose_game',
]);
// The games a chat may start: the board games and the personal games. Casino and duel-tower games (bets) and the
// channel chains (a channel setting) are left to their own commands.
const CHAT_GAME_KEYS = Object.freeze([
  'chess', 'gomoku', 'go', 'xiangqi', 'checkers', 'turtle-soup', 'werewolf', 'tetris', 'number-match', 'sudoku',
]);
const DIFFICULTIES = Object.freeze(['easy', 'normal', 'complex', 'hard']);
const DIFFICULTY_LABELS = Object.freeze({ easy: '簡單', normal: '一般', complex: '複雜', hard: '困難' });
const MAX_REMINDER_TEXT = 200;
const MAX_EVENT_TITLE = 100;
const MAX_EVENT_DESCRIPTION = 300;
const MINUTE_MS = 60 * 1000;
const NO_MENTIONS = Object.freeze({ parse: [], users: [], roles: [], repliedUser: false });
const proposals = new Map();

function dropExpired(now) {
  for (const [id, proposal] of proposals) if (proposal.expiresAt <= now) proposals.delete(id);
  while (proposals.size >= MAX_PENDING_PROPOSALS) proposals.delete(proposals.keys().next().value);
}

const unixSeconds = (ms) => Math.floor(ms / 1000);
// Inside the `/command …` line: a backtick would end the code span, a line break would end the line.
const inCode = (text) => String(text).replace(/`/gu, '\'').replace(/\s+/gu, ' ').trim();

// A /remind duration for a number of minutes, in the largest unit that keeps it exact (90 → 90m, 120 → 2h).
function durationText(minutes) {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

// The moment a reminder asked for: "10m", "2h", "1d" from now, or a Taipei time "YYYY-MM-DD HH:mm". Null when the
// text is neither.
function reminderTarget(when, now) {
  const text = String(when ?? '').trim();
  const relative = text.match(/^(\d{1,6})\s*([mhd])$/iu);
  if (relative) {
    const unit = { m: MINUTE_MS, h: 60 * MINUTE_MS, d: 24 * 60 * MINUTE_MS }[relative[2].toLowerCase()];
    return now + Number(relative[1]) * unit;
  }
  const { parseTaipeiCalendarDate } = require('../schedule/calendar/calendarService');
  const date = /\d{1,2}:\d{2}$/u.test(text) ? parseTaipeiCalendarDate(text) : null;
  return date ? date.getTime() : null;
}

// The /remind duration for a reminder at `targetAt`, counted from `now`; null once it is less than a minute away or
// past what /remind accepts (30 days).
function reminderDuration(targetAt, now) {
  const minutes = Math.round((targetAt - now) / MINUTE_MS);
  if (minutes < 1) return null;
  const { parseReminderDuration } = require('../schedule/reminders/reminderService');
  const time = durationText(minutes);
  return parseReminderDuration(time) ? time : null;
}

const problem = (text) => ({ ok: false, problem: text });

function prepareReminder(raw, { checkText, now }) {
  const message = checkText(String(raw.message ?? '').trim().slice(0, MAX_REMINDER_TEXT));
  if (!message) return problem('提醒內容是空的，請告訴小吉要提醒你什麼。');
  const targetAt = reminderTarget(raw.when, now);
  if (targetAt === null) return problem('小吉看不懂提醒的時間，請說像「10 分鐘後」或「明天早上 8 點」這樣的時間。');
  const time = reminderDuration(targetAt, now);
  if (!time) {
    return problem(targetAt <= now + MINUTE_MS / 2
      ? '這個提醒時間已經過了，請給小吉一個之後的時間。'
      : '提醒最多只能設在 30 天內。');
  }
  return {
    ok: true,
    proposal: {
      kind: 'reminder',
      commandName: 'remind',
      subcommand: 'add',
      targetAt,
      options: { time, message },
      lines: [
        `**設定提醒**：${message}`,
        `時間：<t:${unixSeconds(targetAt)}:f>（<t:${unixSeconds(targetAt)}:R>），會在這個頻道提醒你`,
      ],
    },
  };
}

function prepareCalendarEvent(raw, { checkText, now }) {
  const title = checkText(String(raw.title ?? '').trim().slice(0, MAX_EVENT_TITLE));
  if (!title) return problem('行程名稱是空的，請告訴小吉要記什麼。');
  const rawDescription = String(raw.description ?? '').trim().slice(0, MAX_EVENT_DESCRIPTION);
  const description = rawDescription ? checkText(rawDescription) : '';
  if (description === null) return problem('這個行程說明小吉沒辦法幫你記，請換個說法。');
  const { parseTaipeiCalendarDate } = require('../schedule/calendar/calendarService');
  const startsAtText = String(raw.starts_at ?? '').trim();
  const startsAt = parseTaipeiCalendarDate(startsAtText);
  if (!startsAt) return problem('小吉看不懂行程的時間，請說出日期和幾點，例如「12 月 25 日晚上 7 點」。');
  if (startsAt.getTime() <= now) return problem('這個行程時間已經過了，請給小吉一個之後的時間。');
  const startsAtValue = startsAtText.replace('T', ' ');
  return {
    ok: true,
    proposal: {
      kind: 'calendar',
      commandName: 'calendar',
      subcommand: 'add',
      options: { title, 'starts-at': startsAtValue, ...(description ? { description } : {}) },
      lines: [
        `**新增行事曆**：${title}`,
        `時間：<t:${unixSeconds(startsAt.getTime())}:F>`,
        ...(description ? [`說明：${description}`] : []),
      ],
    },
  };
}

function prepareDailyCheckin() {
  return {
    ok: true,
    proposal: { kind: 'daily', commandName: 'daily', subcommand: null, options: {}, lines: ['**每日簽到**：領今天的吉幣'] },
  };
}

function prepareGame(raw) {
  const key = String(raw.game ?? '');
  const game = CHAT_GAME_KEYS.includes(key) ? getGame(key) : null;
  if (!game) return problem('這個遊戲小吉沒辦法從聊天幫你開，請用 /board start 選遊戲。');
  const solo = game.launcher === 'solo';
  const difficulty = solo && DIFFICULTIES.includes(raw.difficulty) ? raw.difficulty : 'normal';
  return {
    ok: true,
    proposal: {
      kind: 'game',
      commandName: 'board',
      subcommand: 'start',
      options: { game: game.key, ...(solo ? { difficulty } : {}) },
      lines: [
        `**開始遊戲**：${game.name}`,
        ...(solo ? [`難度：${DIFFICULTY_LABELS[difficulty]}`] : ['會在這個頻道開一個等候室，其他人可以加入']),
      ],
    },
  };
}

const PREPARERS = Object.freeze({
  propose_reminder: prepareReminder,
  propose_calendar_event: prepareCalendarEvent,
  propose_daily_checkin: prepareDailyCheckin,
  propose_game: prepareGame,
});

// The model's proposal ({ name, input }) checked before anything is shown: { ok: true, proposal } or
// { ok: false, problem } with a line to tell the member. checkText is the output check of an AI reply, returning
// null for text that must not be shown. Null for a tool that is not a command proposal.
function prepareCommandProposal(toolUse, { checkText = (text) => text, now = Date.now(), inGuild = true } = {}) {
  const prepare = PREPARERS[toolUse?.name];
  if (!prepare) return null;
  if (!inGuild) return problem('這個指令只能在伺服器裡使用，私訊沒辦法幫你執行。');
  const raw = toolUse.input && typeof toolUse.input === 'object' ? toolUse.input : {};
  return prepare(raw, { checkText, now });
}

// The slash command a proposal is the same as, as the member would type it.
function slashText(proposal) {
  const options = Object.entries(proposal.options).map(([name, value]) => `${name}:${inCode(value)}`);
  return `/${[proposal.commandName, proposal.subcommand, ...options].filter(Boolean).join(' ')}`;
}

function proposalPayload(id, proposal) {
  const lines = [
    '小吉幫你準備好了，確認內容沒問題就按「確認」：',
    ...proposal.lines,
    `等同於指令：\`${slashText(proposal)}\``,
    '（2 分鐘內沒按確認就會失效）',
  ];
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${CUSTOM_ID_PREFIX}confirm|${id}`).setLabel('確認').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${CUSTOM_ID_PREFIX}cancel|${id}`).setLabel('取消').setStyle(ButtonStyle.Secondary),
  );
  return { content: lines.join('\n'), components: [row], allowedMentions: NO_MENTIONS };
}

// Shows the preview under the member's message. Returns the proposal id, or null when nothing was sent.
async function offerChatCommand(message, proposal, { now = Date.now() } = {}) {
  if (!proposal) return null;
  dropExpired(now);
  const id = crypto.randomUUID().replace(/-/gu, '').slice(0, 16);
  proposals.set(id, {
    proposal,
    userId: message.author.id,
    guildId: message.guildId ?? null,
    channelId: message.channelId,
    expiresAt: now + PROPOSAL_TTL_MS,
  });
  try {
    await message.reply(proposalPayload(id, proposal));
    return id;
  } catch (error) {
    proposals.delete(id);
    throw error;
  }
}

// The button press seen as the slash command it confirms: the command name, subcommand and options are the
// proposal's, everything else (who pressed, where, reply, deferReply, followUp) is the press itself. A command that
// asks what kind of interaction it got is told it is a slash command, so it answers with a new message and never
// rewrites the preview.
function commandInteraction(interaction, { commandName, subcommand, options }) {
  const values = new Map(Object.entries(options).filter(([, value]) => value !== null && value !== undefined && value !== ''));
  const read = (name, required) => {
    if (values.has(name)) return values.get(name);
    if (required) throw new TypeError(`Required option "${name}" not found.`);
    return null;
  };
  const optionsView = Object.freeze({
    getSubcommand: (required = true) => {
      if (subcommand) return subcommand;
      if (required) throw new TypeError('A subcommand was not selected.');
      return null;
    },
    getSubcommandGroup: () => null,
    getString: (name, required = false) => { const value = read(name, required); return value === null ? null : String(value); },
    getInteger: (name, required = false) => { const value = read(name, required); return value === null ? null : Number(value); },
    getNumber: (name, required = false) => { const value = read(name, required); return value === null ? null : Number(value); },
    getBoolean: (name, required = false) => { const value = read(name, required); return value === null ? null : Boolean(value); },
    getChannel: (name, required = false) => read(name, required),
    getUser: (name, required = false) => read(name, required),
    getMember: () => null,
    getRole: (name, required = false) => read(name, required),
    getMentionable: (name, required = false) => read(name, required),
    getAttachment: (name, required = false) => read(name, required),
    getFocused: () => '',
    get: (name, required = false) => (values.has(name) ? { name, value: values.get(name) } : read(name, required)),
  });
  const overrides = {
    commandName,
    options: optionsView,
    isChatInputCommand: () => true,
    isCommand: () => true,
    isButton: () => false,
    isMessageComponent: () => false,
    isAutocomplete: () => false,
    isModalSubmit: () => false,
  };
  return new Proxy(interaction, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) return overrides[property];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function closePreview(interaction, content) {
  try {
    await interaction.message?.edit({ content, components: [], allowedMentions: NO_MENTIONS });
  } catch {
    // The preview may be gone; the command already answered the press.
  }
}

// runCommand(commandInteraction) runs the command and resolves to true when it finished (interactionCreate.js).
async function handleChatCommandButton(interaction, { runCommand, now = Date.now() } = {}) {
  const [, , action, id] = String(interaction.customId).split('|');
  const entry = proposals.get(id);
  if (!entry || entry.expiresAt <= now || entry.channelId !== interaction.channelId ||
      entry.guildId !== (interaction.guildId ?? null)) {
    if (entry && entry.expiresAt <= now) proposals.delete(id);
    await interaction.reply({ content: '這個指令預覽已經失效，請再跟小吉說一次。', ephemeral: true });
    return;
  }
  if (interaction.user?.id !== entry.userId) {
    await interaction.reply({ content: '只有請小吉準備這個指令的人可以確認或取消。', ephemeral: true });
    return;
  }
  if (action !== 'confirm' && action !== 'cancel') {
    await interaction.reply({ content: '這個按鈕無法使用。', ephemeral: true });
    return;
  }
  proposals.delete(id);
  const { proposal } = entry;
  if (action === 'cancel') {
    await interaction.update({ content: '好的，這個指令已取消。', components: [], allowedMentions: NO_MENTIONS });
    return;
  }
  let options = proposal.options;
  // A reminder keeps the moment it was asked for: the time between the preview and the press is taken off.
  if (proposal.kind === 'reminder') {
    const time = reminderDuration(proposal.targetAt, now);
    if (!time) {
      await interaction.update({ content: '這個提醒的時間已經過了，請再跟小吉說一次。', components: [], allowedMentions: NO_MENTIONS });
      return;
    }
    options = { ...options, time };
  }
  const confirmed = { ...proposal, options };
  const finished = await runCommand(commandInteraction(interaction, confirmed));
  await closePreview(interaction, finished
    ? `已執行：\`${slashText(confirmed)}\``
    : `這個指令沒有執行成功：\`${slashText(confirmed)}\``);
}

function clearChatCommandsForTests() {
  proposals.clear();
}

module.exports = {
  CHAT_GAME_KEYS,
  COMMAND_PROPOSAL_TOOLS,
  CUSTOM_ID_PREFIX,
  DIFFICULTIES,
  PROPOSAL_TTL_MS,
  clearChatCommandsForTests,
  commandInteraction,
  handleChatCommandButton,
  offerChatCommand,
  prepareCommandProposal,
  slashText,
};

'use strict';

// Slash commands prepared in a chat (src/systems/conversation/chatCommands.js): the model's proposal is checked and
// shown as the slash command it is the same as, with 確認 and 取消. Only the member who asked can press them, in time
// and in the same channel; 確認 runs the real command through the press, seen as that slash command.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CHAT_GAME_KEYS,
  COMMAND_PROPOSAL_TOOLS,
  PROPOSAL_TTL_MS,
  clearChatCommandsForTests,
  commandInteraction,
  handleChatCommandButton,
  offerChatCommand,
  prepareCommandProposal,
  slashText,
} = require('../src/systems/conversation/chatCommands');
// The real date reading, kept before a test replaces the calendar service.
const { parseTaipeiCalendarDate } = require('../src/systems/schedule/calendar/calendarService');
const realReminders = require('../src/systems/schedule/reminders/reminderSystem');

const ASKER = '500000000000000001';
const OTHER = '500000000000000002';
const GUILD = '500000000000000003';
const CHANNEL = '500000000000000004';
// 2026-12-18 14:05 in Taipei.
const NOW = Date.UTC(2026, 11, 18, 6, 5);
const MINUTE = 60 * 1000;

const prepare = (name, input, options = {}) => prepareCommandProposal({ name, input }, { now: NOW, ...options });

test('a reminder takes a relative time or a Taipei time, and refuses a past, too far or empty one', () => {
  const relative = prepare('propose_reminder', { message: '交作業', when: '90m' });
  assert.equal(relative.ok, true);
  assert.deepEqual(relative.proposal.options, { time: '90m', message: '交作業' });
  assert.equal(relative.proposal.targetAt, NOW + 90 * MINUTE);
  assert.equal(slashText(relative.proposal), '/remind add time:90m message:交作業');

  // Tomorrow 08:00 in Taipei is 17 h 55 min away; whole hours and days use the larger unit.
  const absolute = prepare('propose_reminder', { message: '起床', when: '2026-12-19 08:00' });
  assert.equal(absolute.proposal.options.time, '1075m');
  assert.equal(absolute.proposal.targetAt, Date.UTC(2026, 11, 19, 0, 0));
  assert.equal(prepare('propose_reminder', { message: 'a', when: '2h' }).proposal.options.time, '2h');
  assert.equal(prepare('propose_reminder', { message: 'a', when: '2026-12-20 14:05' }).proposal.options.time, '2d');
  assert.match(absolute.proposal.lines.join('\n'), /<t:\d+:f>/u);

  assert.match(prepare('propose_reminder', { message: 'a', when: '2026-12-18 13:00' }).problem, /已經過了/u);
  assert.match(prepare('propose_reminder', { message: 'a', when: '31d' }).problem, /30 天/u);
  assert.match(prepare('propose_reminder', { message: 'a', when: '明天' }).problem, /看不懂/u);
  // A date without a time is not a reminder time (it would mean midnight).
  assert.match(prepare('propose_reminder', { message: 'a', when: '2026-12-19' }).problem, /看不懂/u);
  assert.match(prepare('propose_reminder', { message: '  ', when: '10m' }).problem, /空的/u);
  // Text the output check refuses is never shown.
  assert.match(prepare('propose_reminder', { message: 'bad', when: '10m' }, { checkText: () => null }).problem, /空的/u);
});

test('a calendar event needs a future Taipei time; an empty description is left out', () => {
  const event = prepare('propose_calendar_event', { title: '期末考', starts_at: '2026-12-25 09:00', description: '' });
  assert.equal(event.ok, true);
  assert.deepEqual(event.proposal.options, { title: '期末考', 'starts-at': '2026-12-25 09:00' });
  assert.equal(slashText(event.proposal), '/calendar add title:期末考 starts-at:2026-12-25 09:00');
  const described = prepare('propose_calendar_event', { title: '聚餐', starts_at: '2026-12-24 19:00', description: '帶`禮物`\n早點到' });
  assert.equal(described.proposal.options.description, '帶`禮物`\n早點到');
  // Inside the code span a backtick or a line break would break the command line.
  assert.equal(slashText(described.proposal), "/calendar add title:聚餐 starts-at:2026-12-24 19:00 description:帶'禮物' 早點到");

  assert.match(prepare('propose_calendar_event', { title: 'a', starts_at: '2026-12-01 09:00', description: '' }).problem, /已經過了/u);
  assert.match(prepare('propose_calendar_event', { title: 'a', starts_at: '下週', description: '' }).problem, /看不懂/u);
  assert.match(prepare('propose_calendar_event', { title: '', starts_at: '2026-12-25 09:00', description: '' }).problem, /空的/u);
  assert.match(prepare('propose_calendar_event', { title: 'ok', starts_at: '2026-12-25 09:00', description: 'bad' }, {
    checkText: (text) => (text === 'bad' ? null : text),
  }).problem, /說明/u);
});

test('daily check-in and games become their slash commands; bets, unknown games, DMs and other tools do not', () => {
  assert.equal(slashText(prepare('propose_daily_checkin', {}).proposal), '/daily');
  const chess = prepare('propose_game', { game: 'chess', difficulty: 'hard' });
  assert.equal(slashText(chess.proposal), '/board start game:chess');
  assert.match(chess.proposal.lines.join('\n'), /西洋棋/u);
  const sudoku = prepare('propose_game', { game: 'sudoku', difficulty: 'hard' });
  assert.equal(slashText(sudoku.proposal), '/board start game:sudoku difficulty:hard');
  assert.equal(prepare('propose_game', { game: 'tetris', difficulty: 'nope' }).proposal.options.difficulty, 'normal');
  assert.match(prepare('propose_game', { game: 'casino-dice', difficulty: 'normal' }).problem, /board start/u);
  assert.match(prepare('propose_game', { game: 'not-a-game', difficulty: 'normal' }).problem, /board start/u);
  assert.ok(!CHAT_GAME_KEYS.some((key) => key.startsWith('casino') || key === 'duel-tower'));

  assert.match(prepare('propose_daily_checkin', {}, { inGuild: false }).problem, /伺服器/u);
  assert.equal(prepare('propose_poll', {}), null);
  assert.equal(prepareCommandProposal(null), null);
  assert.deepEqual([...COMMAND_PROPOSAL_TOOLS].sort(),
    ['propose_calendar_event', 'propose_daily_checkin', 'propose_game', 'propose_reminder']);
});

function chatMessage() {
  const sent = [];
  return {
    sent,
    message: {
      author: { id: ASKER }, guildId: GUILD, channelId: CHANNEL,
      reply: async (payload) => { sent.push(payload); return { id: 'preview-1' }; },
    },
  };
}

// A button press, shaped like discord.js's ButtonInteraction for what the commands use.
function press(customId, { userId = ASKER, channelId = CHANNEL } = {}) {
  const answers = [];
  const edits = [];
  const interaction = {
    id: '700000000000000001',
    createdTimestamp: NOW,
    customId,
    user: { id: userId, toString: () => `<@${userId}>` },
    guildId: GUILD,
    channelId,
    channel: { isTextBased: () => true },
    client: { marker: 'client' },
    replied: false,
    deferred: false,
    inGuild() { return true; },
    isButton() { return true; },
    isChatInputCommand() { return false; },
    message: { edit: async (payload) => edits.push(payload) },
    async reply(payload) { this.replied = true; answers.push(['reply', payload]); },
    async update(payload) { answers.push(['update', payload]); },
    async deferReply(payload) { this.deferred = true; answers.push(['defer', payload]); },
    async editReply(payload) { answers.push(['edit', payload]); },
    async followUp(payload) { answers.push(['followUp', payload]); },
    async fetchReply() { return { id: 'reply-message' }; },
  };
  return { answers, edits, interaction };
}

const buttonIds = (payload) => payload.components[0].components.map((button) => button.data.custom_id);

test('the preview shows the slash command; only the asker may press, once, in time and in the same channel', async () => {
  clearChatCommandsForTests();
  const { message, sent } = chatMessage();
  const { proposal } = prepare('propose_game', { game: 'chess', difficulty: 'normal' });
  await offerChatCommand(message, proposal, { now: NOW });
  assert.match(sent[0].content, /\*\*開始遊戲\*\*：西洋棋/u);
  assert.match(sent[0].content, /等同於指令：`\/board start game:chess`/u);
  assert.deepEqual(sent[0].allowedMentions.parse, []);
  const [confirmId, cancelId] = buttonIds(sent[0]);
  assert.match(confirmId, /^chatcmd\|1\|confirm\|/u);
  assert.match(cancelId, /^chatcmd\|1\|cancel\|/u);

  const runs = [];
  const runCommand = async (view) => { runs.push(view); return true; };
  const stranger = press(confirmId, { userId: OTHER });
  await handleChatCommandButton(stranger.interaction, { runCommand, now: NOW });
  assert.match(stranger.answers[0][1].content, /只有請小吉準備/u);
  const elsewhere = press(confirmId, { channelId: 'other-channel' });
  await handleChatCommandButton(elsewhere.interaction, { runCommand, now: NOW });
  assert.match(elsewhere.answers[0][1].content, /失效/u);
  assert.equal(runs.length, 0);

  const asker = press(confirmId);
  await handleChatCommandButton(asker.interaction, { runCommand, now: NOW + 1000 });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].commandName, 'board');
  assert.equal(runs[0].options.getSubcommand(), 'start');
  assert.equal(runs[0].options.getString('game', true), 'chess');
  assert.match(asker.edits[0].content, /已執行：`\/board start game:chess`/u);
  assert.deepEqual(asker.edits[0].components, []);

  const again = press(confirmId);
  await handleChatCommandButton(again.interaction, { runCommand, now: NOW + 2000 });
  assert.match(again.answers[0][1].content, /失效/u);
  assert.equal(runs.length, 1);
});

test('cancel and an expired preview run nothing; a failed run says so on the preview', async () => {
  clearChatCommandsForTests();
  const runs = [];
  const first = chatMessage();
  await offerChatCommand(first.message, prepare('propose_daily_checkin', {}).proposal, { now: NOW });
  const cancel = press(buttonIds(first.sent[0])[1]);
  await handleChatCommandButton(cancel.interaction, { runCommand: async (view) => runs.push(view), now: NOW });
  assert.equal(cancel.answers[0][0], 'update');
  assert.match(cancel.answers[0][1].content, /已取消/u);

  const second = chatMessage();
  await offerChatCommand(second.message, prepare('propose_daily_checkin', {}).proposal, { now: NOW });
  const late = press(buttonIds(second.sent[0])[0]);
  await handleChatCommandButton(late.interaction, { runCommand: async (view) => runs.push(view), now: NOW + PROPOSAL_TTL_MS + 1 });
  assert.match(late.answers[0][1].content, /失效/u);
  assert.equal(runs.length, 0);

  const third = chatMessage();
  await offerChatCommand(third.message, prepare('propose_daily_checkin', {}).proposal, { now: NOW });
  const failing = press(buttonIds(third.sent[0])[0]);
  await handleChatCommandButton(failing.interaction, { runCommand: async () => false, now: NOW });
  assert.match(failing.edits[0].content, /沒有執行成功：`\/daily`/u);
});

test('a confirmed reminder keeps its moment: the time since the preview is taken off, and a passed one is refused', async () => {
  clearChatCommandsForTests();
  const { message, sent } = chatMessage();
  await offerChatCommand(message, prepare('propose_reminder', { message: '喝水', when: '2026-12-18 15:05' }).proposal, { now: NOW });
  assert.match(sent[0].content, /time:1h message:喝水/u);
  const runs = [];
  const pressed = press(buttonIds(sent[0])[0]);
  await handleChatCommandButton(pressed.interaction, { runCommand: async (view) => { runs.push(view); return true; }, now: NOW + 90 * 1000 });
  // 58.5 minutes are left, rounded to the minute.
  assert.equal(runs[0].options.getString('time', true), '59m');
  assert.match(pressed.edits[0].content, /time:59m message:喝水/u);

  const soon = chatMessage();
  await offerChatCommand(soon.message, prepare('propose_reminder', { message: '關火', when: '1m' }).proposal, { now: NOW });
  const tooLate = press(buttonIds(soon.sent[0])[0]);
  await handleChatCommandButton(tooLate.interaction, { runCommand: async (view) => runs.push(view), now: NOW + 100 * 1000 });
  assert.equal(tooLate.answers[0][0], 'update');
  assert.match(tooLate.answers[0][1].content, /時間已經過了/u);
  assert.equal(runs.length, 1);
});

test('the command view is the press with the command\'s name and options, and answers as a slash command', async () => {
  const { interaction, answers } = press('chatcmd|1|confirm|x');
  const view = commandInteraction(interaction, { commandName: 'remind', subcommand: 'add', options: { time: '10m', message: 'hi', days: 7 } });
  assert.equal(view.commandName, 'remind');
  assert.equal(view.isChatInputCommand(), true);
  assert.equal(view.isButton(), false);
  assert.equal(view.inGuild(), true);
  assert.equal(view.user.id, ASKER);
  assert.equal(view.options.getString('message', true), 'hi');
  assert.equal(view.options.getInteger('days'), 7);
  assert.equal(view.options.getString('description'), null);
  assert.throws(() => view.options.getString('id', true), /Required option/u);
  assert.equal(commandInteraction(interaction, { commandName: 'daily', subcommand: null, options: {} }).options.getSubcommand(false), null);

  // Methods run on the press itself, and what a command sets on the view lands on the press.
  await view.deferReply({ ephemeral: true });
  assert.equal(view.deferred, true);
  assert.equal(interaction.deferred, true);
  view.__boardReplyDeferred = true;
  assert.equal(interaction.__boardReplyDeferred, true);
  assert.deepEqual(answers[0], ['defer', { ephemeral: true }]);
});

// Loads a command with its service replaced, the way calendarService.test.js does.
function loadCommandWith(t, commandFile, serviceFile, service) {
  const servicePath = require.resolve(serviceFile);
  const commandPath = require.resolve(commandFile);
  const originalService = require.cache[servicePath];
  const originalCommand = require.cache[commandPath];
  require.cache[servicePath] = { id: servicePath, filename: servicePath, loaded: true, exports: service };
  delete require.cache[commandPath];
  const command = require(commandPath);
  t.after(() => {
    delete require.cache[commandPath];
    if (originalCommand) require.cache[commandPath] = originalCommand;
    if (originalService) require.cache[servicePath] = originalService;
    else delete require.cache[servicePath];
  });
  return command;
}

test('a confirmed calendar event and reminder reach the real /calendar and /remind with the proposal\'s options', async (t) => {
  const added = [];
  const calendar = loadCommandWith(t, '../src/commands/calendar', '../src/systems/schedule/calendar/calendarService', {
    MAX_LIST_DAYS: 365,
    parseTaipeiCalendarDate,
    addPersonalCalendarEvent: (input) => {
      added.push(input);
      return { event: { id: 'event-1', title: input.title, startsAt: input.startsAt } };
    },
  });
  const event = prepare('propose_calendar_event', { title: '期末考', starts_at: '2026-12-25 09:00', description: '帶筆' });
  const calendarPress = press('chatcmd|1|confirm|calendar');
  await calendar.execute(commandInteraction(calendarPress.interaction, event.proposal));
  assert.equal(added.length, 1);
  assert.equal(added[0].title, '期末考');
  assert.equal(added[0].description, '帶筆');
  assert.equal(added[0].userId, ASKER);
  assert.equal(added[0].startsAt, Date.UTC(2026, 11, 25, 1, 0));
  assert.equal(calendarPress.answers[0][0], 'reply');
  assert.match(calendarPress.answers[0][1].content, /已新增個人行事曆事件/u);
  assert.equal(calendarPress.answers[0][1].ephemeral, true);

  const scheduled = [];
  const reminderShape = realReminders.createReminderSystem({ filePath: '/nonexistent/reminders.json', logger: { warn() {}, info() {}, error() {} } });
  const remind = loadCommandWith(t, '../src/commands/remind', '../src/systems/schedule/reminders/reminderService', {
    parseReminderDuration: reminderShape.parseReminderDuration,
    createReminder: reminderShape.createReminder,
    addReminder: (client, reminder) => scheduled.push({ client, reminder }),
    listUserReminders: () => [],
    deleteUserReminder: () => null,
  });
  const reminder = prepare('propose_reminder', { message: '交作業', when: '2h' });
  const remindPress = press('chatcmd|1|confirm|remind');
  await remind.execute(commandInteraction(remindPress.interaction, reminder.proposal));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].client.marker, 'client');
  assert.equal(scheduled[0].reminder.message, '交作業');
  assert.equal(scheduled[0].reminder.userId, ASKER);
  assert.match(remindPress.answers[0][1].content, /提醒已設定/u);
});

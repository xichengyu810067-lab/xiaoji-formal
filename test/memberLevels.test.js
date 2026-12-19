'use strict';
// Member levels: text and voice points per server, a level-up notice that pings nobody, 吉幣 from level 3 up and the
// memberLevelUp hand-off (src/systems/community/levels/, src/commands/level.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { makeRealTempDir, removeRealTempDir } = require('./support/realTempDir');
const rules = require('../src/systems/community/levels/levelRules');
const { createLevelStore, setLevelStoreForTests } = require('../src/systems/community/levels/levelStore');
const levels = require('../src/systems/community/levels/levelService');
const levelCommand = require('../src/commands/level');
const { featureRewardReason } = require('../src/systems/economy/transactionReasons');

const GUILD = '100000000000000401';
const BOT = '100000000000000409';
const MEMBER = '100000000000000411';
const SECOND = '100000000000000412';
const OTHER_BOT = '100000000000000413';
const MANAGER = '100000000000000414';
const CHAT = '100000000000000421';
const NOTICES = '100000000000000422';
const VOICE = '100000000000000423';
const SILENT_LOGGER = Object.freeze({ info() {}, warn() {}, error() {} });

function tempStore(t, { now = () => 1_800_000_000_000 } = {}) {
  const root = makeRealTempDir('xiaoji-member-levels-');
  t.after(() => removeRealTempDir(root));
  const filePath = path.join(root, 'memberLevels.json');
  return { filePath, store: createLevelStore({ filePath, now, logger: SILENT_LOGGER, flushDelayMs: 60_000 }) };
}

function channel(id, { type = ChannelType.GuildText, canSend = true } = {}) {
  const sent = [];
  return {
    id, type, sent, guildId: GUILD,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => canSend }),
    async send(payload) { sent.push(payload); return { id: `9${sent.length}` }; },
    toString() { return `<#${id}>`; },
  };
}

function member(id, name, { bot = false } = {}) {
  return { id, displayName: name, user: { id, bot, username: name } };
}

function guildWith(channels) {
  const cache = new Map(channels.map((item) => [item.id, item]));
  const guild = {
    id: GUILD,
    channels: { cache, fetch: async (id) => cache.get(id) || null },
    members: { me: { id: BOT }, cache: new Map() },
    voiceStates: { cache: new Map() },
  };
  for (const item of channels) item.guild = guild;
  return guild;
}

function message(guild, origin, author, content, extra = {}) {
  return {
    guild, guildId: guild.id, channel: origin, content,
    author: { id: author.id, bot: false }, member: author,
    attachments: new Map(), stickers: new Map(), ...extra,
  };
}

// A grant stub that records each call and answers like grantRewardOnce.
function grants({ fail = null } = {}) {
  const calls = [];
  const paid = new Set();
  const grant = async (...args) => {
    calls.push(args);
    if (fail) throw Object.assign(new Error('stub'), { code: fail });
    const key = args.slice(0, 5).join('|');
    const alreadyGranted = paid.has(key);
    paid.add(key);
    return { alreadyGranted };
  };
  return { calls, grant };
}

test.afterEach(() => {
  levels.resetLevelStateForTests();
  setLevelStoreForTests(null);
});

test('levels get harder to reach and pay 50 + 50 × (level − 3) 吉幣 from level 3 up', () => {
  assert.deepEqual([0, 1, 2, 3].map(rules.pointsToNextLevel), [100, 155, 220, 295]);
  assert.equal(rules.levelFor(474), 2);
  assert.equal(rules.levelFor(475), 3);
  assert.equal(rules.levelFor(1150), 5);
  assert.equal(rules.levelFor(4675), 10);
  assert.deepEqual(rules.levelProgress(500), { level: 3, into: 25, needed: 295 });
  assert.deepEqual([1, 2, 3, 4, 5, 10].map(rules.levelReward), [0, 0, 50, 100, 150, 400]);
  assert.equal(rules.textPoints(() => 0), 15);
  assert.equal(rules.textPoints(() => 0.9999), 25);
  assert.equal(rules.isCountableMessage({ content: '嗨', hasMedia: false }), false);
  assert.equal(rules.isCountableMessage({ content: ' 嗨嗨 ', hasMedia: false }), true);
  assert.equal(rules.isCountableMessage({ content: '\u200B a', hasMedia: false }), false);
  assert.equal(rules.isCountableMessage({ content: '', hasMedia: true }), true);
  assert.equal(featureRewardReason('level_text'), '文字等級升級獎勵');
  assert.equal(featureRewardReason('level_voice'), '語音等級升級獎勵');
});

test('a server keeps nothing until its levels are on, and keeps what was earned when they go off', async (t) => {
  const { filePath, store } = tempStore(t);
  assert.deepEqual(store.getSettings(GUILD), { enabled: false, notify: 'here', channelId: null });
  assert.equal(store.addPoints(GUILD, MEMBER, 'text', 20), null);
  store.updateSettings(GUILD, { enabled: true });
  assert.deepEqual(store.addPoints(GUILD, MEMBER, 'text', 20), { before: 0, after: 20 });
  assert.deepEqual(store.addPoints(GUILD, MEMBER, 'voice', 10), { before: 0, after: 10 });
  store.addPoints(GUILD, SECOND, 'text', 50);
  assert.deepEqual(store.ranking(GUILD, 'text'), [{ userId: SECOND, points: 50 }, { userId: MEMBER, points: 20 }]);
  store.updateSettings(GUILD, { enabled: false });
  assert.equal(store.addPoints(GUILD, MEMBER, 'text', 20), null);
  assert.deepEqual(store.getMember(GUILD, MEMBER), { text: 20, voice: 10 });
  assert.throws(() => store.updateSettings(GUILD, { notify: 'channel', channelId: 'nope' }), TypeError);
  store.updateSettings(GUILD, { notify: 'channel', channelId: NOTICES });
  assert.equal(store.flush(), true);

  const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(Object.keys(saved.guilds[GUILD].members).sort(), [MEMBER, SECOND]);
  assert.deepEqual(saved.guilds[GUILD].members[MEMBER].slice(0, 2), [20, 10]);
  const reopened = createLevelStore({ filePath, logger: SILENT_LOGGER, flushDelayMs: 60_000 });
  assert.deepEqual(reopened.getSettings(GUILD), { enabled: false, notify: 'channel', channelId: NOTICES });
  assert.deepEqual(reopened.getMember(GUILD, SECOND), { text: 50, voice: 0 });
});

test('a counted message earns text points once a minute; short and repeated messages do not count', async (t) => {
  const { store } = tempStore(t);
  const chat = channel(CHAT);
  const guild = guildWith([chat]);
  const author = member(MEMBER, '小明');
  const { grant } = grants();
  const options = { store, grant, random: () => 0, logger: SILENT_LOGGER };
  assert.deepEqual(await levels.recordTextMessage(message(guild, chat, author, '大家好'), { ...options, now: 0 }), { counted: false });

  store.updateSettings(GUILD, { enabled: true });
  assert.deepEqual(await levels.recordTextMessage(message(guild, chat, author, '大家好'), { ...options, now: 0 }), { counted: true, level: 0 });
  assert.equal((await levels.recordTextMessage(message(guild, chat, author, '還在嗎'), { ...options, now: 30_000 })).counted, false);
  assert.equal((await levels.recordTextMessage(message(guild, chat, author, '大家好'), { ...options, now: 120_000 })).counted, false);
  assert.equal((await levels.recordTextMessage(message(guild, chat, author, '嗯'), { ...options, now: 180_000 })).counted, false);
  assert.equal((await levels.recordTextMessage(message(guild, chat, author, '', { attachments: new Map([['1', {}]]) }),
    { ...options, now: 240_000 })).counted, true);
  assert.equal((await levels.recordTextMessage({ ...message(guild, chat, author, '我是機器人'), author: { id: OTHER_BOT, bot: true } },
    { ...options, now: 300_000 })).counted, false);
  assert.deepEqual(store.getMember(GUILD, MEMBER), { text: 30, voice: 0 });
  assert.deepEqual(chat.sent, []);
});

test('a text level-up is announced in the channel without a ping, pays its 吉幣 once and is handed on', async (t) => {
  const { store } = tempStore(t);
  const chat = channel(CHAT);
  const guild = guildWith([chat]);
  const author = member(MEMBER, '小明 **粗體**');
  const { calls, grant } = grants();
  const handed = [];
  levels.setLevelUpListener(async (event) => { handed.push(event); });
  store.updateSettings(GUILD, { enabled: true });
  store.addPoints(GUILD, MEMBER, 'text', 460);

  const result = await levels.recordTextMessage(message(guild, chat, author, '升級了嗎'),
    { store, grant, random: () => 0, now: 0, logger: SILENT_LOGGER });
  assert.deepEqual(result, { counted: true, level: 3 });
  assert.deepEqual(calls, [[GUILD, MEMBER, 'member-level', 'text:3', 'level_text', 50, { kind: 'text', level: 3 }]]);
  assert.equal(chat.sent.length, 1);
  assert.equal(chat.sent[0].content, '🎉 **小明 \\*\\*粗體\\*\\*** 的文字等級升到 **Lv.3**，獲得 **50** 吉幣！');
  assert.deepEqual(chat.sent[0].allowedMentions, { parse: [], users: [], roles: [], repliedUser: false });
  assert.equal(handed.length, 1);
  assert.deepEqual({ ...handed[0], guild: handed[0].guild.id, member: handed[0].member.id },
    { guild: GUILD, member: MEMBER, kind: 'text', level: 3, previousLevel: 2 });

  // A level already paid (a restart that lost the last seconds of points) is announced without coins.
  assert.equal(await levels.payLevel({ guildId: GUILD, userId: MEMBER, kind: 'text', level: 3 }, { grant }), 0);
  assert.equal(await levels.payLevel({ guildId: GUILD, userId: MEMBER, kind: 'text', level: 2 }, { grant }), 0);
  assert.equal(calls.length, 2, 'level 2 pays nothing and asks for nothing');
});

test('a server without coins, with notices off or with a notice channel', async (t) => {
  const { store } = tempStore(t);
  const chat = channel(CHAT);
  const notices = channel(NOTICES);
  const guild = guildWith([chat, notices]);
  store.updateSettings(GUILD, { enabled: true, notify: 'channel', channelId: NOTICES });
  store.addPoints(GUILD, MEMBER, 'text', 460);
  const disabled = grants({ fail: 'COIN_DISABLED' });
  await levels.recordTextMessage(message(guild, chat, member(MEMBER, '小明'), '升級'),
    { store, grant: disabled.grant, random: () => 0, now: 0, logger: SILENT_LOGGER });
  assert.deepEqual(chat.sent, []);
  assert.equal(notices.sent[0].content, '🎉 **小明** 的文字等級升到 **Lv.3**！');

  store.updateSettings(GUILD, { notify: 'off' });
  store.addPoints(GUILD, SECOND, 'text', 460);
  const paid = grants();
  await levels.recordTextMessage(message(guild, chat, member(SECOND, '小華'), '升級'),
    { store, grant: paid.grant, random: () => 0, now: 0, logger: SILENT_LOGGER });
  assert.equal(paid.calls.length, 1, 'coins are still paid with notices off');
  assert.equal(notices.sent.length + chat.sent.length, 1);
});

test('voice earns a minute for members there at two ticks in a row, alone or not, and never for bots', async (t) => {
  const { store } = tempStore(t);
  const voice = channel(VOICE, { type: ChannelType.GuildVoice });
  const guild = guildWith([voice]);
  const listener = member(MEMBER, '小明');
  const bot = member(OTHER_BOT, '別的機器人', { bot: true });
  const state = (who) => ({ id: who.id, channelId: VOICE, channel: voice, member: who });
  guild.voiceStates.cache.set(MEMBER, state(listener));
  guild.voiceStates.cache.set(OTHER_BOT, state(bot));
  const client = { guilds: { cache: new Map([[GUILD, guild]]) } };
  const { calls, grant } = grants();
  const options = { store, grant, logger: SILENT_LOGGER };

  assert.equal(await levels.tickVoiceLevels(client, options), 0, 'nothing is counted before the levels are on');
  store.updateSettings(GUILD, { enabled: true });
  assert.equal(await levels.tickVoiceLevels(client, options), 0, 'the first tick only sees who is there');
  assert.equal(await levels.tickVoiceLevels(client, options), 1);
  assert.deepEqual(store.getMember(GUILD, MEMBER), { text: 0, voice: rules.VOICE_POINTS });
  assert.deepEqual(store.getMember(GUILD, OTHER_BOT), { text: 0, voice: 0 });

  store.addPoints(GUILD, MEMBER, 'voice', 460);
  assert.equal(await levels.tickVoiceLevels(client, options), 1);
  assert.equal(voice.sent[0].content, '🎧 **小明** 的語音等級升到 **Lv.3**，獲得 **50** 吉幣！');
  assert.deepEqual(calls.map((call) => call.slice(3, 6)), [['voice:3', 'level_voice', 50]]);

  guild.voiceStates.cache.delete(MEMBER);
  await levels.tickVoiceLevels(client, options);
  guild.voiceStates.cache.set(MEMBER, state(listener));
  assert.equal(await levels.tickVoiceLevels(client, options), 0, 'a member who just came back waits one more tick');
});

function interactionFor(subcommand, { userId = MEMBER, manage = false, strings = {}, channel: picked = null, user = null } = {}) {
  const replies = [];
  const notices = channel(NOTICES);
  const guild = guildWith([notices]);
  guild.members.fetchMe = async () => guild.members.me;
  const interaction = {
    guildId: GUILD, guild, user: { id: userId, bot: false, username: 'someone' },
    member: member(userId, '查詢的人'),
    memberPermissions: { has: (flag) => manage && [PermissionFlagsBits.ManageGuild, PermissionFlagsBits.Administrator].includes(flag) },
    inGuild: () => true,
    replied: false,
    deferred: false,
    options: {
      getSubcommand: () => subcommand,
      getString: (name) => strings[name] ?? null,
      getChannel: () => picked,
      getUser: () => user,
      getMember: () => null,
    },
    async reply(payload) { replies.push(payload); this.replied = true; },
    async followUp(payload) { replies.push(payload); },
  };
  return { interaction, replies, notices };
}

test('/level: managers turn it on and set the notices, members see ranks and boards without pings', async (t) => {
  const { store } = tempStore(t);
  setLevelStoreForTests(store);

  let run = interactionFor('rank');
  await levelCommand.execute(run.interaction);
  assert.match(run.replies[0].content, /還沒有開啟等級/u);

  run = interactionFor('enable');
  await levelCommand.execute(run.interaction);
  assert.deepEqual(run.replies, [{ content: '你需要 Manage Server 權限才能使用 /level。', ephemeral: true }]);
  assert.equal(store.getSettings(GUILD).enabled, false);

  run = interactionFor('enable', { userId: MANAGER, manage: true });
  await levelCommand.execute(run.interaction);
  assert.equal(store.getSettings(GUILD).enabled, true);
  assert.match(run.replies[0].content, /已開啟文字與語音等級/u);
  assert.equal(run.replies[0].ephemeral, true);

  run = interactionFor('notify', { userId: MANAGER, manage: true, strings: { where: 'channel' } });
  await levelCommand.execute(run.interaction);
  assert.match(run.replies[0].content, /請在 channel 選/u);
  run = interactionFor('notify', { userId: MANAGER, manage: true, strings: { where: 'channel' } });
  await levelCommand.execute({ ...run.interaction, options: { ...run.interaction.options, getChannel: () => run.notices } });
  assert.deepEqual(store.getSettings(GUILD), { enabled: true, notify: 'channel', channelId: NOTICES });

  store.addPoints(GUILD, MEMBER, 'text', 500);
  store.addPoints(GUILD, SECOND, 'text', 900);
  store.addPoints(GUILD, MEMBER, 'voice', 30);
  run = interactionFor('rank');
  await levelCommand.execute(run.interaction);
  assert.equal(run.replies[0].content, [
    '**查詢的人** 的等級',
    '文字 **Lv.3**（共 500 點，距離下一級 25/295 點，伺服器第 2 名）',
    '語音 **Lv.0**（共 30 點，距離下一級 30/100 點，伺服器第 1 名）',
  ].join('\n'));

  run = interactionFor('leaderboard');
  await levelCommand.execute(run.interaction);
  assert.equal(run.replies[0].content, [
    '**文字等級排行榜**',
    `1. <@${SECOND}> **Lv.4**（900 點）`,
    `2. <@${MEMBER}> **Lv.3**（500 點）`,
  ].join('\n'));
  assert.deepEqual(run.replies[0].allowedMentions.parse, []);
});

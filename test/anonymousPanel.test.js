'use strict';

// The 匿名投稿 panel: /anon-panel create posts it, a member's form becomes "📝 匿名投稿 #N" in the chosen channel
// without their name, and /anon-panel lookup tells a manager who wrote a post, for 30 days
// (src/systems/community/anonymousPanel.js, anonymousPosts.js, src/commands/anon-panel.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { makeRealTempDir, removeRealTempDir } = require('./support/realTempDir');
const { RETENTION_MS, createAnonymousPosts, setAnonymousPostsForTests } = require('../src/systems/community/anonymousPosts');
const {
  CUSTOM_ID_PREFIX,
  POSTS_PER_HOUR,
  POST_COOLDOWN_MS,
  buildPanelPayload,
  buildPostPayload,
  createAnonymousPanel,
  parseCustomId,
  postProblem,
} = require('../src/systems/community/anonymousPanel');
const anonPanelCommand = require('../src/commands/anon-panel');

const GUILD = '100000000000000301';
const OTHER_GUILD = '100000000000000302';
const BOT = '100000000000000309';
const MEMBER = '100000000000000311';
const SECOND_MEMBER = '100000000000000312';
const MANAGER = '100000000000000313';
const TARGET = '100000000000000321';
const PANEL = '100000000000000322';
const SILENT_LOGGER = Object.freeze({ info() {}, warn() {}, error() {} });
const ALL_CHANNEL_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];

function tempStore(t, { now }) {
  const root = makeRealTempDir('xiaoji-anonymous-posts-');
  t.after(() => removeRealTempDir(root));
  const filePath = path.join(root, 'anonymousPosts.json');
  return { filePath, store: createAnonymousPosts({ filePath, now, logger: SILENT_LOGGER, flushDelayMs: 60_000 }) };
}

function channel(id, { guildId = GUILD, type = ChannelType.GuildText, botPermissions = ALL_CHANNEL_PERMISSIONS } = {}) {
  const sent = [];
  return {
    id, guildId, type, sent,
    permissionsFor: (member) => ({ has: (flag) => member?.id === BOT && botPermissions.includes(flag) }),
    async send(payload) {
      sent.push(payload);
      return { id: `90000000000000000${sent.length}` };
    },
    toString() { return `<#${id}>`; },
  };
}

function guildWith(channels) {
  const cache = new Map(channels.map((entry) => [entry.id, entry]));
  return {
    id: GUILD,
    channels: { cache, async fetch(id) { return cache.get(id) || null; } },
    members: { me: { id: BOT, permissions: { has: () => true } }, async fetch(id) { return { id }; } },
  };
}

function interactionBase(guild, { userId = MEMBER, customId, kind }) {
  const answers = [];
  const interaction = {
    customId,
    guildId: guild.id,
    guild,
    user: { id: userId },
    client: { user: { id: BOT } },
    deferred: false,
    replied: false,
    answers,
    inGuild: () => true,
    isButton: () => kind === 'button',
    isModalSubmit: () => kind === 'modal',
    async reply(payload) { this.replied = true; answers.push(payload.content); },
    async deferReply() { this.deferred = true; },
    async editReply(payload) { this.replied = true; answers.push(payload.content); },
    async followUp(payload) { answers.push(payload.content); },
  };
  return interaction;
}

function pressButton(guild, { userId, channelId = TARGET, fromBot = true } = {}) {
  const interaction = interactionBase(guild, { userId, customId: `${CUSTOM_ID_PREFIX}open|${channelId}`, kind: 'button' });
  interaction.message = { author: { id: fromBot ? BOT : '100000000000000999' } };
  interaction.modals = [];
  interaction.showModal = async (modal) => { interaction.modals.push(modal.toJSON()); };
  return interaction;
}

function submitForm(guild, text, { userId, channelId = TARGET } = {}) {
  const interaction = interactionBase(guild, { userId, customId: `${CUSTOM_ID_PREFIX}send|${channelId}`, kind: 'modal' });
  interaction.fields = { getTextInputValue: (id) => (id === 'content' ? text : '') };
  return interaction;
}

function setup(t, { botPermissions } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const { store, filePath } = tempStore(t, { now });
  const target = channel(TARGET, { botPermissions });
  const panelChannel = channel(PANEL);
  const guild = guildWith([target, panelChannel]);
  const panel = createAnonymousPanel({ store, now, logger: SILENT_LOGGER });
  return { panel, store, filePath, guild, target, panelChannel, advance: (ms) => { clock += ms; } };
}

// ---- the panel -------------------------------------------------------------------------------

test('the panel says how it works, that managers can look up the author for 30 days, and pings no one', () => {
  const payload = buildPanelPayload(TARGET);
  const embed = payload.embeds[0].toJSON();
  assert.equal(embed.title, '🔒・匿名投稿面板');
  assert.match(embed.description, /請遵守伺服器規範，違規將依規定處理/u);
  assert.match(embed.description, new RegExp(`匿名投稿會發送到 <#${TARGET}>`, 'u'));
  assert.match(embed.description, /不會顯示你的身分/u);
  assert.match(embed.description, /伺服器管理員可以查詢投稿者；投稿紀錄保存 30 天後自動刪除/u);
  const [button] = payload.components[0].toJSON().components;
  assert.equal(button.label, '點擊發送匿名投稿');
  assert.equal(button.custom_id, `anon|1|open|${TARGET}`);
  assert.deepEqual(payload.allowedMentions.parse, []);
  assert.deepEqual(parseCustomId(button.custom_id), { action: 'open', channelId: TARGET });
  assert.equal(parseCustomId('anon|1|open|not-an-id'), null);
  assert.equal(parseCustomId('anon|2|open|' + TARGET), null);
});

test('a post is plain text: links, invites, mentions and @everyone are refused, with a reason', () => {
  assert.equal(postProblem('今天的午餐好好吃'), null);
  assert.equal(postProblem('<3 也可以'), null);
  assert.match(postProblem(''), /不能是空的/u);
  assert.match(postProblem('a'.repeat(1001)), /最多 1000 字/u);
  assert.match(postProblem('看這個 https://example.com'), /連結或邀請/u);
  assert.match(postProblem('來玩 discord.gg/abcdef'), /連結或邀請/u);
  assert.match(postProblem('去 example.com 看'), /連結或邀請/u);
  assert.match(postProblem('@everyone 快來'), /@everyone 或 @here/u);
  assert.match(postProblem('嗨 <@123456789012345678>'), /成員、身分組或頻道/u);
  assert.match(postProblem('<@&123456789012345678>'), /成員、身分組或頻道/u);
  assert.match(postProblem('<#123456789012345678>'), /成員、身分組或頻道/u);
});

test('the post shows the number and the text only', () => {
  const payload = buildPostPayload(12, '謝謝大家');
  const embed = payload.embeds[0].toJSON();
  assert.equal(embed.title, '📝 匿名投稿 #12');
  assert.equal(embed.description, '謝謝大家');
  assert.doesNotMatch(JSON.stringify(embed), new RegExp(MEMBER, 'u'));
  assert.deepEqual(payload.allowedMentions.parse, []);
});

// ---- posting -----------------------------------------------------------------------------------

test('pressing the button opens the form for the panel\'s channel', async (t) => {
  const { panel, guild } = setup(t);
  const press = pressButton(guild);
  const result = await panel.handleInteraction(press);
  assert.equal(result.reason, 'form_shown');
  assert.equal(press.modals.length, 1);
  assert.equal(press.modals[0].custom_id, `anon|1|send|${TARGET}`);
  assert.equal(press.modals[0].components[0].components[0].max_length, 1000);
});

test('a form becomes an anonymous numbered post, and who wrote it is remembered', async (t) => {
  const { panel, guild, target, store, advance } = setup(t);
  const first = await panel.handleInteraction(submitForm(guild, '  第一則投稿  \r\n\r\n\r\n\r\n\r\n第二段  '));
  assert.equal(first.posted, true);
  assert.equal(first.number, 1);
  assert.equal(target.sent.length, 1);
  const embed = target.sent[0].embeds[0].toJSON();
  assert.equal(embed.title, '📝 匿名投稿 #1');
  assert.equal(embed.description, '第一則投稿\n\n\n第二段');
  assert.doesNotMatch(JSON.stringify(target.sent[0]), new RegExp(MEMBER, 'u'));
  assert.deepEqual(store.lookup(GUILD, 1), {
    number: 1, authorId: MEMBER, channelId: TARGET, messageId: '900000000000000001', postedAtMs: 1_800_000_000_000,
  });

  advance(5_000);
  const second = submitForm(guild, '另一個人的投稿', { userId: SECOND_MEMBER });
  await panel.handleInteraction(second);
  assert.equal(store.lookup(GUILD, 2).authorId, SECOND_MEMBER);
  assert.deepEqual(second.answers, [`已匿名投稿到 <#${TARGET}>（#2）。`]);
});

test('one member may post once a minute and six times an hour; a refused post sends nothing', async (t) => {
  const { panel, guild, target, advance } = setup(t);
  await panel.handleInteraction(submitForm(guild, '一'));
  const soon = submitForm(guild, '二');
  assert.equal((await panel.handleInteraction(soon)).reason, 'cooldown');
  assert.match(soon.answers[0], /你剛剛才投過稿，請約 1 分鐘後再試/u);
  const pressSoon = pressButton(guild);
  assert.equal((await panel.handleInteraction(pressSoon)).reason, 'cooldown');
  assert.equal(pressSoon.modals.length, 0);
  assert.equal(target.sent.length, 1);

  for (let index = 1; index < POSTS_PER_HOUR; index += 1) {
    advance(POST_COOLDOWN_MS);
    assert.equal((await panel.handleInteraction(submitForm(guild, `第 ${index} 則`))).posted, true);
  }
  advance(POST_COOLDOWN_MS);
  const capped = submitForm(guild, '第七則');
  assert.equal((await panel.handleInteraction(capped)).reason, 'cooldown');
  assert.match(capped.answers[0], /分鐘後再試/u);
  assert.equal(target.sent.length, POSTS_PER_HOUR);
  // Another member is not held back.
  assert.equal((await panel.handleInteraction(submitForm(guild, '我也想說', { userId: SECOND_MEMBER }))).posted, true);
});

test('a post with a link is refused before anything is sent, and does not start the cooldown', async (t) => {
  const { panel, guild, target } = setup(t);
  const linked = submitForm(guild, '看 https://example.com');
  assert.equal((await panel.handleInteraction(linked)).reason, 'invalid_post');
  assert.match(linked.answers[0], /不能包含連結或邀請。這則沒有送出/u);
  assert.equal(target.sent.length, 0);
  assert.equal((await panel.handleInteraction(submitForm(guild, '沒有連結了'))).posted, true);
});

test('a deleted channel, a channel of another server, or missing permissions are told, and nothing is sent', async (t) => {
  const { panel, guild } = setup(t);
  const gone = submitForm(guild, '你好', { channelId: '100000000000000399' });
  assert.equal((await panel.handleInteraction(gone)).reason, 'target_unavailable');
  assert.match(gone.answers[0], /投稿頻道已經不存在/u);

  const foreign = channel('100000000000000398', { guildId: OTHER_GUILD });
  guild.channels.cache.set(foreign.id, foreign);
  assert.equal((await panel.handleInteraction(submitForm(guild, '你好', { channelId: foreign.id }))).reason, 'target_unavailable');
  assert.equal(foreign.sent.length, 0);

  const muted = setup(t, { botPermissions: [PermissionFlagsBits.ViewChannel] });
  const refused = submitForm(muted.guild, '你好');
  assert.equal((await muted.panel.handleInteraction(refused)).reason, 'target_unavailable');
  assert.match(refused.answers[0], /缺少 Send Messages, Embed Links 權限/u);
  assert.equal(muted.target.sent.length, 0);
});

test('a panel 小吉 did not send, a stale control and other custom IDs are handled safely', async (t) => {
  const { panel, guild } = setup(t);
  const forged = pressButton(guild, { fromBot: false });
  assert.equal((await panel.handleInteraction(forged)).reason, 'binding_mismatch');
  assert.equal(forged.modals.length, 0);
  const stale = interactionBase(guild, { customId: `${CUSTOM_ID_PREFIX}other|${TARGET}`, kind: 'button' });
  assert.equal((await panel.handleInteraction(stale)).reason, 'stale_control');
  assert.deepEqual(await panel.handleInteraction({ customId: 'poll:vote' }), { handled: false });
});

test('a failed send is told, records nobody, and leaves the member free to try again', async (t) => {
  const { panel, guild, target, store } = setup(t);
  target.send = async () => { throw Object.assign(new Error('limit'), { code: 'EGRESS_RATE_LIMITED' }); };
  const failed = submitForm(guild, '你好');
  await panel.handleInteraction(failed);
  assert.match(failed.answers[0], /投稿太多了，請稍後再試。這則沒有送出/u);
  assert.equal(store.lookup(GUILD, 1), null);
  delete target.send;
  target.send = async () => ({ id: '900000000000000077' });
  const again = await panel.handleInteraction(submitForm(guild, '你好'));
  assert.equal(again.posted, true);
  assert.equal(again.number, 2, 'the number of the failed post is not given again');
});

// ---- the store ---------------------------------------------------------------------------------

test('the records survive a restart, the numbers go on, and a post is forgotten after 30 days', async (t) => {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const { store, filePath } = tempStore(t, { now });
  const number = store.takeNumber(GUILD);
  store.record({ guildId: GUILD, number, authorId: MEMBER, channelId: TARGET, messageId: '900000000000000001' });
  assert.equal(store.flush(), true);
  const written = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(written, {
    schema: 1,
    guilds: { [GUILD]: { next: 2, posts: [[1, MEMBER, TARGET, '900000000000000001', 1_800_000_000_000]] } },
  });
  assert.doesNotMatch(fs.readFileSync(filePath, 'utf8'), /投稿/u, 'the text of a post is never stored');

  const again = createAnonymousPosts({ filePath, now, logger: SILENT_LOGGER, flushDelayMs: 60_000 });
  assert.equal(again.lookup(GUILD, 1).authorId, MEMBER);
  assert.equal(again.takeNumber(GUILD), 2);
  assert.equal(again.takeNumber(OTHER_GUILD), 1, 'every server counts on its own');

  clock += RETENTION_MS - 1;
  assert.equal(again.lookup(GUILD, 1).authorId, MEMBER);
  clock += 1;
  assert.equal(again.lookup(GUILD, 1), null);
  again.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).guilds[GUILD], { next: 3, posts: [] });
});

test('a damaged file starts from empty and is kept aside', async (t) => {
  const { filePath } = tempStore(t, { now: () => 1 });
  fs.writeFileSync(filePath, '{"schema":1,"guilds":');
  const store = createAnonymousPosts({ filePath, now: () => 1, logger: SILENT_LOGGER, flushDelayMs: 60_000 });
  assert.equal(store.lookup(GUILD, 1), null);
  assert.equal(store.takeNumber(GUILD), 1);
  assert.ok(fs.existsSync(`${filePath}.corrupt`));
});

// ---- /anon-panel -------------------------------------------------------------------------------

function commandInteraction(guild, { subcommand, userId = MANAGER, permissions = [PermissionFlagsBits.ManageGuild], options = {}, channelHere }) {
  const answers = [];
  return {
    answers,
    commandName: 'anon-panel',
    guildId: guild.id,
    guild,
    channel: channelHere,
    user: { id: userId },
    replied: false,
    deferred: false,
    memberPermissions: { has: (flag) => permissions.includes(flag) },
    inGuild: () => true,
    options: {
      getSubcommand: () => subcommand,
      getChannel: (name, required) => {
        if (options[name]) return options[name];
        if (required) throw new Error(`missing ${name}`);
        return null;
      },
      getInteger: (name) => options[name],
    },
    async reply(payload) { this.replied = true; answers.push(payload.content); },
    async followUp(payload) { answers.push(payload.content); },
  };
}

test('/anon-panel create posts the panel in the current channel, its button pointing at the target', async (t) => {
  const { guild, target, panelChannel } = setup(t);
  const interaction = commandInteraction(guild, { subcommand: 'create', options: { target }, channelHere: panelChannel });
  await anonPanelCommand.execute(interaction);
  assert.equal(panelChannel.sent.length, 1);
  assert.equal(panelChannel.sent[0].components[0].toJSON().components[0].custom_id, `anon|1|open|${TARGET}`);
  assert.match(interaction.answers[0], new RegExp(`已在 <#${PANEL}> 放上匿名投稿面板，投稿會發送到 <#${TARGET}>`, 'u'));
  assert.equal(target.sent.length, 0);
});

test('/anon-panel create refuses a member without Manage Server and a target the bot cannot post in', async (t) => {
  const { guild, target, panelChannel } = setup(t);
  const member = commandInteraction(guild, { subcommand: 'create', userId: MEMBER, permissions: [], options: { target }, channelHere: panelChannel });
  await anonPanelCommand.execute(member);
  assert.match(member.answers[0], /你需要 Manage Server 權限才能使用 \/anon-panel。/u);
  assert.equal(panelChannel.sent.length, 0);

  const muted = channel('100000000000000397', { botPermissions: [PermissionFlagsBits.ViewChannel] });
  guild.channels.cache.set(muted.id, muted);
  const blocked = commandInteraction(guild, { subcommand: 'create', options: { target: muted }, channelHere: panelChannel });
  await anonPanelCommand.execute(blocked);
  assert.match(blocked.answers[0], /小吉需要在投稿頻道 <#100000000000000397> 有 Send Messages, Embed Links 權限/u);
  assert.equal(panelChannel.sent.length, 0);
});

test('/anon-panel lookup tells a manager who wrote a post, and nobody else', async (t) => {
  const { panel, guild, store } = setup(t);
  setAnonymousPostsForTests(store);
  t.after(() => setAnonymousPostsForTests(null));
  await panel.handleInteraction(submitForm(guild, '匿名的話'));

  const manager = commandInteraction(guild, { subcommand: 'lookup', options: { number: 1 } });
  await anonPanelCommand.execute(manager);
  assert.match(manager.answers[0], new RegExp(`匿名投稿 #1 的投稿者：<@${MEMBER}>（ID ${MEMBER}）`, 'u'));
  assert.match(manager.answers[0], /請只在處理違規時使用，不要公開投稿者的身分/u);

  const member = commandInteraction(guild, { subcommand: 'lookup', userId: SECOND_MEMBER, permissions: [], options: { number: 1 } });
  await anonPanelCommand.execute(member);
  assert.deepEqual(member.answers, ['你需要 Manage Server 權限才能使用 /anon-panel。']);

  const missing = commandInteraction(guild, { subcommand: 'lookup', options: { number: 9 } });
  await anonPanelCommand.execute(missing);
  assert.match(missing.answers[0], /找不到匿名投稿 #9 的紀錄（超過 30 天的紀錄會自動刪除）/u);
});

test('/anon-panel is for managers only and cannot be used in direct messages', () => {
  const json = anonPanelCommand.data.toJSON();
  assert.equal(json.default_member_permissions, String(PermissionFlagsBits.ManageGuild));
  assert.equal(json.dm_permission, false);
  assert.deepEqual(json.options.map((option) => option.name), ['create', 'lookup']);
});

test('a post passes the real request boundary unchanged and with no mention', async () => {
  const { installEgressGuard } = require('../src/platform/egressGuard');
  const { createSyntheticRest } = require('./fixtures/syntheticRest');
  const received = [];
  const rest = createSyntheticRest({ post(route, request) { received.push({ route, ...request }); return { id: '900000000000000099' }; } });
  installEgressGuard(rest, { approvedReleaseTag: 'v1.1.2', resolveChannelGuild: () => GUILD });
  const payload = buildPostPayload(3, '今天辛苦了，大家晚安');
  await rest.post(`/channels/${TARGET}/messages`, {
    body: { embeds: payload.embeds.map((embed) => embed.toJSON()), allowed_mentions: { parse: [] } },
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].body.embeds[0].title, '📝 匿名投稿 #3');
  assert.equal(received[0].body.embeds[0].description, '今天辛苦了，大家晚安');
  assert.deepEqual(received[0].body.allowed_mentions.parse, []);
});

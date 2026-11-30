'use strict';

// A reply of several parts continues in a thread under its first part (src/systems/conversation/longReplyThread.js),
// and in a thread 小吉 opened the answer may be long (provider.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType, PermissionFlagsBits, ThreadAutoArchiveDuration } = require('discord.js');

const retainedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoji-long-reply-')));
require('../src/platform/retainedDataSource').configureRetainedDataSourceRoot(retainedRoot);
test.after(() => fs.rmSync(retainedRoot, { recursive: true, force: true }));

const {
  LONG_REPLY_THREAD_NAME,
  canOpenLongReplyThread,
  isLongReplyThread,
  openLongReplyThread,
  wantsLongAnswer,
} = require('../src/systems/conversation/longReplyThread');
const { replyInChunks, splitReply } = require('../src/systems/conversation/chatFlow');
const {
  buildStyledDeveloperInstructions,
  generateChatReply,
  getProtectedPromptTexts,
} = require('../src/systems/conversation/provider');
const { providerCallGuard } = require('../src/systems/conversation/providerGuard');

const BOT = '100000000000000009';
const NO_MENTIONS = { parse: [], users: [], roles: [], repliedUser: false };
const ALL_PERMISSIONS = Object.values({
  a: PermissionFlagsBits.ViewChannel,
  b: PermissionFlagsBits.SendMessages,
  c: PermissionFlagsBits.CreatePublicThreads,
  d: PermissionFlagsBits.SendMessagesInThreads,
});

function permissions(granted) {
  return { has: (flag) => granted.includes(flag) };
}

// A message in a server text channel whose reply carries a startThread, recording what is sent where.
function world({ granted = ALL_PERMISSIONS, type = ChannelType.GuildText, inThread = false, guild = true,
  startThread, send } = {}) {
  const log = { channel: [], thread: [], reply: [], threads: [] };
  const thread = {
    id: 'thread-1',
    send: async (payload) => { if (send) await send(payload); log.thread.push(payload); },
  };
  const firstMessage = {
    id: 'first',
    thread: null,
    startThread: startThread || (async (options) => { log.threads.push(options); return thread; }),
  };
  const message = {
    guild: guild ? { members: { me: { id: BOT } } } : null,
    channel: {
      type,
      isThread: () => inThread,
      permissionsFor: () => permissions(granted),
      send: async (payload) => { log.channel.push(payload); return { id: 'channel-message' }; },
    },
    reply: async (payload) => { log.reply.push(payload); return firstMessage; },
  };
  return { message, log, firstMessage, thread };
}

const LONG = '第一段。'.repeat(1500);   // 6000 characters: four parts

// ---- where a thread may be opened ------------------------------------------------------------

test('a thread is opened only in a server text or announcement channel where 小吉 may create threads and write in them', () => {
  assert.equal(canOpenLongReplyThread(world().message), true);
  assert.equal(canOpenLongReplyThread(world({ type: ChannelType.GuildAnnouncement }).message), true);
  assert.equal(canOpenLongReplyThread(world({ guild: false }).message), false, 'a direct message');
  assert.equal(canOpenLongReplyThread(world({ inThread: true }).message), false, 'already in a thread');
  assert.equal(canOpenLongReplyThread(world({ type: ChannelType.GuildVoice }).message), false);
  for (const missing of ALL_PERMISSIONS) {
    assert.equal(canOpenLongReplyThread(world({ granted: ALL_PERMISSIONS.filter((flag) => flag !== missing) }).message), false, String(missing));
  }
  assert.equal(canOpenLongReplyThread({}), false);
  assert.equal(canOpenLongReplyThread(null), false);
});

test('the thread is named, kept a day and never made twice or without a message to start it from', async () => {
  const w = world();
  assert.equal(await openLongReplyThread(w.message, w.firstMessage), w.thread);
  assert.deepEqual(w.log.threads[0].name, LONG_REPLY_THREAD_NAME);
  assert.equal(w.log.threads[0].autoArchiveDuration, ThreadAutoArchiveDuration.OneDay);

  assert.equal(await openLongReplyThread(w.message, undefined), null);
  assert.equal(await openLongReplyThread(w.message, { thread: { id: 'x' }, startThread: async () => assert.fail('asked') }), null);
  assert.equal(await openLongReplyThread(w.message, { startThread: async () => { throw new Error('refused'); } }), null);
});

test('only a thread 小吉 started for a long reply counts as one', () => {
  const thread = (extra) => ({ isThread: () => true, ownerId: BOT, name: LONG_REPLY_THREAD_NAME, ...extra });
  assert.equal(isLongReplyThread(thread(), BOT), true);
  assert.equal(isLongReplyThread(thread({ name: `${LONG_REPLY_THREAD_NAME}・續` }), BOT), true);
  assert.equal(isLongReplyThread(thread({ ownerId: '100000000000000777' }), BOT), false, 'somebody else\'s thread of that name');
  assert.equal(isLongReplyThread(thread({ name: '小吉好奇寶寶' }), BOT), false);
  assert.equal(isLongReplyThread(thread({ isThread: () => false }), BOT), false);
  assert.equal(isLongReplyThread(thread(), undefined), false);
  assert.equal(isLongReplyThread(null, BOT), false);
});

// ---- the reply -------------------------------------------------------------------------------

test('a long reply is replied in the channel as its first part and goes on in a thread, not in the channel', async () => {
  const w = world();
  let delivered = 0;

  const result = await replyInChunks(w.message, LONG, { onChunkDelivered: () => { delivered += 1; } });

  const parts = splitReply(LONG);
  assert.equal(parts.length, 4);
  assert.equal(result, true);
  assert.deepEqual(w.log.reply.map((payload) => payload.content), [parts[0]]);
  assert.equal(w.log.threads.length, 1);
  assert.deepEqual(w.log.thread.map((payload) => payload.content), parts.slice(1));
  assert.deepEqual(w.log.channel, [], 'nothing more in the channel');
  assert.equal(delivered, 4);
  for (const payload of [...w.log.reply, ...w.log.thread]) assert.deepEqual(payload.allowedMentions, NO_MENTIONS);
});

test('the thread opens under the placeholder when the placeholder carries the first part', async () => {
  const w = world();
  const edits = [];
  const placeholderMessage = {
    id: 'placeholder',
    thread: null,
    edit: async (payload) => { edits.push(payload); return w.firstMessage; },
  };

  await replyInChunks(w.message, LONG, { placeholder: async () => placeholderMessage });

  assert.equal(edits.length, 1);
  assert.deepEqual(w.log.reply, []);
  assert.equal(w.log.threads.length, 1);
  assert.equal(w.log.thread.length, 3);
});

test('a reply that fits in one message opens no thread', async () => {
  const w = world();
  await replyInChunks(w.message, '短短的回覆');
  assert.equal(w.log.threads.length, 0);
  assert.deepEqual(w.log.reply.map((payload) => payload.content), ['短短的回覆']);

  const edge = world();
  await replyInChunks(edge.message, 'a'.repeat(1800));
  assert.equal(edge.log.threads.length, 0, 'exactly one part');
  const over = world();
  await replyInChunks(over.message, 'a'.repeat(1801));
  assert.equal(over.log.threads.length, 1, 'a second part is needed');
});

test('where a thread cannot be had, the reply goes on in the channel as it always did', async () => {
  const cases = [
    ['no permission', world({ granted: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] })],
    ['inside a thread', world({ inThread: true })],
    ['a direct message', world({ guild: false })],
    ['Discord refuses the thread', world({ startThread: async () => { throw new Error('Missing Access'); } })],
  ];
  for (const [label, w] of cases) {
    const result = await replyInChunks(w.message, LONG);
    assert.equal(result, true, label);
    assert.equal(w.log.reply.length, 1, label);
    assert.equal(w.log.channel.length, 3, label);
    assert.deepEqual(w.log.thread, [], label);
  }
});

test('a held-back message in the thread ends the reply as unsent, like one in the channel', async () => {
  const w = world({ send: async () => { throw Object.assign(new Error('deferred'), { code: 'EGRESS_RATE_LIMITED' }); } });
  let delivered = 0;
  const result = await replyInChunks(w.message, LONG, { onChunkDelivered: () => { delivered += 1; } });
  assert.equal(result, false);
  assert.equal(delivered, 1, 'only the first part was delivered');
});

// ---- a long answer in the thread -------------------------------------------------------------

function fakeClaude() {
  const calls = [];
  return {
    calls,
    client: { beta: { messages: { create: async (request, options) => {
      calls.push({ request, options });
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: '好的，這是回答。' }], usage: {} };
    } } } },
  };
}

function ask(fake, extra = {}) {
  providerCallGuard.resetForTests();
  return generateChatReply({
    userText: '請寫一篇完整的教學', displayName: '甲', userId: '222222222222222222', channelId: 'room', guildId: null,
    chatStyle: 'cute', romanceEnabled: false, ...extra,
  }, { anthropicClient: fake.client });
}

test('a normal request keeps the short-answer advice, 4000 tokens and the client\'s own timeout', async () => {
  const fake = fakeClaude();
  await ask(fake);
  const [{ request, options }] = fake.calls;
  assert.equal(request.max_tokens, 4000);
  assert.match(request.system, /盡量在 400 字內講完/u);
  assert.doesNotMatch(request.system, /回答不受字數限制/u);
  assert.equal(options?.timeout, undefined);
});

test('in a thread 小吉 opened, the model is told the answer has no length limit and is given room and time', async () => {
  const fake = fakeClaude();
  await ask(fake, { longForm: true });
  const [{ request, options }] = fake.calls;
  assert.equal(request.max_tokens, 6000);
  assert.match(request.system, /回答不受字數限制/u);
  assert.doesNotMatch(request.system, /盡量在 400 字內講完/u);
  assert.equal(options.timeout, 60_000);
});

test('the long-answer instructions are protected from being copied out, and differ from the short ones only in that line', () => {
  const style = 'cute';
  const long = buildStyledDeveloperInstructions(style, false, { tools: true, memoryEnabled: true, images: true, longForm: true });
  const short = buildStyledDeveloperInstructions(style, false, { tools: true, memoryEnabled: true, images: true });
  assert.ok(getProtectedPromptTexts(style, false).includes(long));
  assert.notEqual(long, short);
  assert.equal(long.split('\n').length, short.split('\n').length);
  assert.equal(buildStyledDeveloperInstructions(style, false, { longForm: false }), buildStyledDeveloperInstructions(style, false));
});

test('a request that plainly asks for a long text may be answered at length, an ordinary one may not', () => {
  for (const text of [
    '請寫一篇不少於 2500 字的攻略', '幫我寫 3000字的故事', '寫個一萬字不夠就 10,000 字', '給我完整的攻略，不要省略',
    '我要長文', '寫一篇長篇介紹',
  ]) assert.equal(wantsLongAnswer(text), true, text);
  for (const text of [
    '', '今天天氣如何', '簡單說明一下農場', '用 100 字介紹自己', '寫 500 字就好', '我有 12 個字母', '房間 2024 號在哪', null, undefined,
  ]) assert.equal(wantsLongAnswer(text), false, String(text));
});

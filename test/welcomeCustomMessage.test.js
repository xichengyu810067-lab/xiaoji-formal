const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A server's own welcome text: the rules in platform/welcomeMessage.js, the gate that lets a welcome through
// (publicEffectAuthority.js), the service that fills the text in, and the /set-welcome command that stores it.
// The retained-data root has to be set before anything loads guildConfig, and it only decides the file outside
// test-control mode.
delete process.env.XIAOJI_RUNTIME_MODE;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoji-welcome-text-')));
require('../src/platform/retainedDataSource').configureRetainedDataSourceRoot(root);
const configFile = path.join(root, 'src', 'data', 'guildConfig.json');

const {
  WELCOME_PROBLEMS,
  WELCOME_TEMPLATE_MAX_LENGTH,
  defaultWelcomeContent,
  findWelcomeContentProblem,
  renderWelcomeContent,
  safeServerName,
  validateWelcomeTemplate,
} = require('../src/platform/welcomeMessage');
const { createPublicEffectAuthority } = require('../src/systems/safety/publicEffectAuthority');
const { formatWelcomeMessage, handleGuildMemberWelcome } = require('../src/systems/community/welcomeService');
const setWelcomeCommand = require('../src/commands/set-welcome');
const guildConfig = require('../src/utils/guildConfig');

const BOT_ID = '10000000000000001';
const GUILD_ID = '10000000000000002';
const MEMBER_ID = '10000000000000003';
const CHANNEL_ID = '10000000000000004';
const RULES_CHANNEL_ID = '10000000000000005';

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function problemOf(text) {
  const checked = validateWelcomeTemplate(text);
  return checked.ok ? null : checked.problem;
}

// ---- what a text may hold --------------------------------------------------------------------

test('a text with the two placeholders, a channel mention and a line break is accepted and stored trimmed', () => {
  const checked = validateWelcomeTemplate(`  歡迎 {member} 來到 {server}！\\n請先看 <#${RULES_CHANNEL_ID}> :) <3  `);
  assert.deepEqual(checked, { ok: true, template: `歡迎 {member} 來到 {server}！\n請先看 <#${RULES_CHANNEL_ID}> :) <3` });
});

test('a text is refused for what it could do when the bot sends it on its own', () => {
  assert.equal(problemOf(''), WELCOME_PROBLEMS.EMPTY);
  assert.equal(problemOf('   '), WELCOME_PROBLEMS.EMPTY);
  assert.equal(problemOf('字'.repeat(WELCOME_TEMPLATE_MAX_LENGTH)), null);
  assert.equal(problemOf('字'.repeat(WELCOME_TEMPLATE_MAX_LENGTH + 1)), WELCOME_PROBLEMS.TOO_LONG);
  assert.equal(problemOf('歡迎 @everyone'), WELCOME_PROBLEMS.MASS_MENTION);
  assert.equal(problemOf('嗨 @HERE'), WELCOME_PROBLEMS.MASS_MENTION);
  assert.equal(problemOf('看這裡 https://example.com'), WELCOME_PROBLEMS.LINK);
  assert.equal(problemOf('加入 discord.gg/abcdef'), WELCOME_PROBLEMS.LINK);
  assert.equal(problemOf('嗨 www.example.com'), WELCOME_PROBLEMS.LINK);
  assert.equal(problemOf('嗨 <@900000000000000009>'), WELCOME_PROBLEMS.MENTION);
  assert.equal(problemOf('嗨 <@&900000000000000009>'), WELCOME_PROBLEMS.MENTION);
  assert.equal(problemOf('嗨 <t:1700000000:R>'), WELCOME_PROBLEMS.MENTION);
  assert.equal(problemOf('嗨 {user}'), WELCOME_PROBLEMS.UNKNOWN_PLACEHOLDER);
  assert.equal(validateWelcomeTemplate('嗨 {user} {member}').detail, '{user}');
  assert.equal(problemOf('嗨\u0007'), WELCOME_PROBLEMS.CONTROL);
});

test('the default text always passes, whatever is stored', () => {
  assert.equal(findWelcomeContentProblem(defaultWelcomeContent(MEMBER_ID), MEMBER_ID), null);
});

// ---- filling the text in ---------------------------------------------------------------------

test('placeholders are filled in one pass and a server name cannot add anything to the text', () => {
  assert.equal(renderWelcomeContent('{member} 來到 {server}', { memberMention: `<@${MEMBER_ID}>`, serverName: '小吉村' }),
    `<@${MEMBER_ID}> 來到 小吉村`);
  // A name that reads like a placeholder, a pattern of String.replace, a mention or a link stays plain text.
  assert.equal(renderWelcomeContent('{server}', { memberMention: 'm', serverName: '{member} $& <@123> @everyone' }), '{member} $& 123 everyone');
  assert.equal(safeServerName('看 https://example.com 與 discord.gg/abc'), '看 與');
  assert.equal(safeServerName(''), '這個伺服器');
  assert.equal(safeServerName(undefined), '這個伺服器');
  assert.equal(safeServerName('字'.repeat(80)).length, 50);
});

test('formatWelcomeMessage uses the default text without a template and the server text with one', () => {
  const member = { id: MEMBER_ID, toString: () => `<@${MEMBER_ID}>`, guild: { name: '小吉村' } };
  assert.equal(formatWelcomeMessage(member), `歡迎 <@${MEMBER_ID}> 加入伺服器！小吉在這裡向你打招呼～`);
  assert.equal(formatWelcomeMessage(member, null), formatWelcomeMessage(member));
  assert.equal(formatWelcomeMessage(member, '嗨 {member}，這裡是 {server}'), `嗨 <@${MEMBER_ID}>，這裡是 小吉村`);
});

test('a stored text that is not allowed (a file edited by hand) is not sent: the default text goes out', () => {
  const member = { id: MEMBER_ID, toString: () => `<@${MEMBER_ID}>`, guild: { name: '小吉村' } };
  for (const bad of ['@everyone 快來', '看 https://example.com', '<@&123456789012345678> 嗨']) {
    assert.equal(formatWelcomeMessage(member, bad), formatWelcomeMessage(member), bad);
  }
});

// ---- the gate --------------------------------------------------------------------------------

function issue(content, { memberId = MEMBER_ID, mentions } = {}) {
  const authority = createPublicEffectAuthority();
  const eventGrant = authority.captureGuildMemberAdd({ botId: BOT_ID, guildId: GUILD_ID, memberId, joinedTimestamp: 2_000 });
  return authority.issueEffect(eventGrant, {
    purposeId: 'welcome',
    action: 'welcome-message.create',
    target: CHANNEL_ID,
    method: 'POST',
    route: `/channels/${CHANNEL_ID}/messages`,
    body: {
      content,
      allowed_mentions: mentions || { parse: [], users: [memberId], roles: [], replied_user: false },
    },
  });
}

test('the gate lets the default welcome and a server text through, and nothing else', () => {
  assert.ok(issue(defaultWelcomeContent(MEMBER_ID)));
  assert.ok(issue(`嗨 <@${MEMBER_ID}>，這裡是小吉村\n請看 <#${RULES_CHANNEL_ID}>`));

  assert.equal(issue('@everyone 快來'), null);
  assert.equal(issue('看 https://example.com'), null);
  assert.equal(issue('<@&123456789012345678> 嗨'), null);
  assert.equal(issue(`嗨 <@900000000000000009>`), null);
  assert.equal(issue(''), null);
  assert.equal(issue('字'.repeat(2001)), null);
  assert.equal(issue(42), null);
});

test('the gate still wants exactly the new member to be the only one who may be notified', () => {
  const text = `嗨 <@${MEMBER_ID}>`;
  assert.equal(issue(text, { mentions: { parse: ['everyone'], users: [MEMBER_ID], roles: [], replied_user: false } }), null);
  assert.equal(issue(text, { mentions: { parse: [], users: [MEMBER_ID, '900000000000000009'], roles: [], replied_user: false } }), null);
  assert.equal(issue(text, { mentions: { parse: [], users: [MEMBER_ID], roles: ['900000000000000009'], replied_user: false } }), null);
});

// ---- the welcome can be turned off ------------------------------------------------------------

test('a server that never chose has the welcome on, and only a stored false turns it off', () => {
  resetConfig();
  assert.equal(guildConfig.getGuildConfig(GUILD_ID).welcomeEnabled, true);
  assert.equal(guildConfig.normalizeGuildConfig({}).welcomeEnabled, true);
  assert.equal(guildConfig.normalizeGuildConfig({ welcomeEnabled: false }).welcomeEnabled, false);
  assert.equal(guildConfig.normalizeGuildConfig({ welcomeEnabled: 'false' }).welcomeEnabled, true);
});

// ---- the service puts the stored text into the welcome ---------------------------------------

function createMember() {
  const botMember = { id: BOT_ID };
  const channel = {
    id: CHANNEL_ID,
    type: 0,
    rawPosition: 0,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
  };
  return {
    id: MEMBER_ID,
    joinedTimestamp: 2_000,
    user: { bot: false },
    client: { user: { id: BOT_ID } },
    toString: () => `<@${MEMBER_ID}>`,
    guild: {
      id: GUILD_ID,
      name: '小吉村',
      members: { me: botMember, fetchMe: async () => botMember },
      channels: { cache: new Map([[CHANNEL_ID, channel]]), fetch: async () => channel },
      systemChannel: null,
    },
  };
}

function protectedOptions(member) {
  const calls = [];
  const authority = createPublicEffectAuthority();
  return {
    calls,
    options: {
      runtime: { accept: (_grant, effect) => { calls.push(effect); return true; } },
      getContext: () => ({
        guildId: member.guild.id,
        memberId: member.id,
        joinedTimestamp: member.joinedTimestamp,
        publicEffectEventGrant: authority.captureGuildMemberAdd({
          botId: BOT_ID, guildId: member.guild.id, memberId: member.id, joinedTimestamp: member.joinedTimestamp,
        }),
      }),
      issueGrant: (eventGrant, effect) => authority.issueEffect(eventGrant, effect),
    },
  };
}

test('a join sends the stored text, with the same safe mentions as the default welcome', async () => {
  const member = createMember();
  const { options, calls } = protectedOptions(member);

  assert.equal(await handleGuildMemberWelcome(member, { ...options,
    config: { welcomeChannelId: CHANNEL_ID, welcomeMessage: '嗨 {member}，歡迎來到 {server}' } }), true);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.content, `嗨 <@${MEMBER_ID}>，歡迎來到 小吉村`);
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [], users: [MEMBER_ID], roles: [], replied_user: false });
});

test('a join with no stored text still sends the default welcome', async () => {
  const member = createMember();
  const { options, calls } = protectedOptions(member);

  assert.equal(await handleGuildMemberWelcome(member, { ...options, config: { welcomeChannelId: CHANNEL_ID } }), true);
  assert.equal(calls[0].body.content, defaultWelcomeContent(MEMBER_ID));
});

// ---- /set-welcome ----------------------------------------------------------------------------

function createChannel({ id = CHANNEL_ID } = {}) {
  return {
    id,
    toString: () => `<#${id}>`,
    isTextBased: () => true,
    send: async () => {},
    permissionsFor: () => ({ has: () => true }),
  };
}

function createInteraction({ channel = null, message = null, reset = null, enabled = null, canManage = true } = {}) {
  const replies = [];
  const hooks = [];
  const fixed = createChannel();
  return {
    replies,
    hooks,
    interaction: {
      client: { extensionHost: { runHook: async (name, payload) => { hooks.push({ name, payload }); return []; } } },
      guild: {
        id: GUILD_ID,
        name: '小吉村',
        channels: { fetch: async (id) => (channel && id === fixed.id ? fixed : null) },
        members: { me: { id: BOT_ID, permissions: {} }, fetch: async () => null },
      },
      guildId: GUILD_ID,
      channelId: 'room',
      commandName: 'set-welcome',
      user: { id: '900000000000000077' },
      memberPermissions: { has: () => canManage },
      replied: false,
      deferred: false,
      inGuild: () => true,
      options: {
        getChannel: () => (channel ? { id: fixed.id } : null),
        getString: () => message,
        getBoolean: (name) => (name === 'enabled' ? enabled : reset),
      },
      reply: async (payload) => { replies.push(payload); },
    },
  };
}

function resetConfig() {
  fs.rmSync(configFile, { force: true });
}

test('/set-welcome message: stores the text, previews it and leaves the channel alone', async () => {
  resetConfig();
  guildConfig.setGuildWelcomeChannel(GUILD_ID, '910000000000000099');
  const { interaction, replies, hooks } = createInteraction({ message: '嗨 {member}，歡迎來到 {server}\\n請遵守規則' });

  await setWelcomeCommand.execute(interaction);

  const stored = guildConfig.getGuildConfig(GUILD_ID);
  assert.equal(stored.welcomeMessage, '嗨 {member}，歡迎來到 {server}\n請遵守規則');
  assert.equal(stored.welcomeChannelId, '910000000000000099');
  assert.deepEqual(replies, [{
    content: ['新人歡迎文字已更新，新成員會看到：', '> 嗨 <@900000000000000077>，歡迎來到 小吉村', '> 請遵守規則'].join('\n'),
    ephemeral: true,
    allowedMentions: { parse: [] },
  }]);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].payload.action, '/set-welcome');
  assert.equal(hooks[0].payload.reason, '設定新人歡迎文字');
  assert.equal(hooks[0].payload.target, `伺服器 ${GUILD_ID}`);
});

test('/set-welcome with a channel and a message changes both in one reply', async () => {
  resetConfig();
  const { interaction, replies, hooks } = createInteraction({ channel: true, message: '嗨 {member}' });

  await setWelcomeCommand.execute(interaction);

  const stored = guildConfig.getGuildConfig(GUILD_ID);
  assert.equal(stored.welcomeChannelId, CHANNEL_ID);
  assert.equal(stored.welcomeMessage, '嗨 {member}');
  assert.match(replies[0].content, /^新人歡迎頻道已設定為 <#10000000000000004>。\n新人歡迎文字已更新/u);
  assert.equal(hooks[0].payload.reason, '設定新人歡迎頻道、設定新人歡迎文字');
});

test('/set-welcome reset-message goes back to the default text and leaves the channel alone', async () => {
  resetConfig();
  guildConfig.setGuildWelcomeSettings(GUILD_ID, { welcomeChannelId: CHANNEL_ID, welcomeMessage: '嗨 {member}' });
  const { interaction, replies, hooks } = createInteraction({ reset: true });

  await setWelcomeCommand.execute(interaction);

  const stored = guildConfig.getGuildConfig(GUILD_ID);
  assert.equal(stored.welcomeMessage, null);
  assert.equal(stored.welcomeChannelId, CHANNEL_ID);
  assert.equal(replies[0].content, '新人歡迎文字已還原成預設。');
  assert.equal(hooks[0].payload.reason, '還原預設歡迎文字');
});

test('/set-welcome refuses a bad text, or both a text and a reset, and changes nothing', async () => {
  resetConfig();
  guildConfig.setGuildWelcomeSettings(GUILD_ID, { welcomeMessage: '舊的 {member}' });
  const cases = [
    [{ message: '歡迎 @everyone' }, '歡迎文字不能包含 @everyone 或 @here。'],
    [{ message: '看 https://example.com' }, '歡迎文字不能包含連結。想帶新成員去哪裡，請直接提到頻道（例如 #規則）。'],
    [{ message: '嗨 {user}' }, '歡迎文字裡的 {user} 不認得。可以用的只有 {member}（新成員）與 {server}（伺服器名稱）。'],
    [{ message: '嗨 {member}', reset: true }, 'message 和 reset-message 不能同時使用：要換文字就填 message，要還原就只設 reset-message。'],
  ];
  for (const [options, content] of cases) {
    const { interaction, replies, hooks } = createInteraction(options);
    await setWelcomeCommand.execute(interaction);
    assert.deepEqual(replies, [{ content, ephemeral: true }], content);
    assert.deepEqual(hooks, [], content);
    assert.equal(guildConfig.getGuildConfig(GUILD_ID).welcomeMessage, '舊的 {member}', content);
  }
});

test('/set-welcome without any option shows the current settings and changes nothing', async () => {
  resetConfig();
  guildConfig.setGuildWelcomeSettings(GUILD_ID, { welcomeChannelId: CHANNEL_ID, welcomeMessage: '嗨 {member}，歡迎來到 {server}' });
  const before = fs.readFileSync(configFile, 'utf8');
  const { interaction, replies, hooks } = createInteraction();

  await setWelcomeCommand.execute(interaction);

  assert.equal(replies.length, 1);
  assert.equal(replies[0].ephemeral, true);
  assert.deepEqual(replies[0].allowedMentions, { parse: [] });
  assert.match(replies[0].content, /頻道：<#10000000000000004>/u);
  assert.match(replies[0].content, /> 嗨 @新成員，歡迎來到 小吉村/u);
  assert.deepEqual(hooks, []);
  assert.equal(fs.readFileSync(configFile, 'utf8'), before);
});

test('/set-welcome asks for Manage Server before it shows or changes anything', async () => {
  resetConfig();
  const { interaction, replies } = createInteraction({ message: '嗨 {member}', canManage: false });
  await setWelcomeCommand.execute(interaction);
  assert.deepEqual(replies, [{ content: '你需要 Manage Server 權限才能使用 /set-welcome。', ephemeral: true }]);
  assert.equal(guildConfig.getGuildConfig(GUILD_ID).welcomeMessage, null);
});

// ---- /set-welcome enabled and the welcome when it is off --------------------------------------

test('/set-welcome enabled:False turns the welcome off and True turns it on, leaving channel and text alone', async () => {
  resetConfig();
  guildConfig.setGuildWelcomeSettings(GUILD_ID, { welcomeChannelId: CHANNEL_ID, welcomeMessage: '嗨 {member}' });

  const off = createInteraction({ enabled: false });
  await setWelcomeCommand.execute(off.interaction);
  let stored = guildConfig.getGuildConfig(GUILD_ID);
  assert.equal(stored.welcomeEnabled, false);
  assert.equal(stored.welcomeChannelId, CHANNEL_ID);
  assert.equal(stored.welcomeMessage, '嗨 {member}');
  assert.deepEqual(off.replies, [{ content: '新人歡迎訊息已關閉，新成員加入時小吉不會發歡迎訊息。', ephemeral: true }]);
  assert.equal(off.hooks[0].payload.reason, '關閉新人歡迎訊息');
  assert.equal(off.hooks[0].payload.target, `伺服器 ${GUILD_ID}`);

  const on = createInteraction({ enabled: true });
  await setWelcomeCommand.execute(on.interaction);
  stored = guildConfig.getGuildConfig(GUILD_ID);
  assert.equal(stored.welcomeEnabled, true);
  assert.equal(stored.welcomeMessage, '嗨 {member}');
  assert.deepEqual(on.replies, [{ content: '新人歡迎訊息已開啟。', ephemeral: true }]);
  assert.equal(on.hooks[0].payload.reason, '開啟新人歡迎訊息');
});

test('changing the channel or the text never switches the welcome back on', async () => {
  resetConfig();
  guildConfig.setGuildWelcomeSettings(GUILD_ID, { welcomeEnabled: false });

  await setWelcomeCommand.execute(createInteraction({ message: '嗨 {member}' }).interaction);
  await setWelcomeCommand.execute(createInteraction({ channel: true }).interaction);
  await setWelcomeCommand.execute(createInteraction({ reset: true }).interaction);

  assert.equal(guildConfig.getGuildConfig(GUILD_ID).welcomeEnabled, false);
});

test('/set-welcome can turn the welcome on and change the text in one go', async () => {
  resetConfig();
  guildConfig.setGuildWelcomeSettings(GUILD_ID, { welcomeEnabled: false });
  const { interaction, replies, hooks } = createInteraction({ message: '嗨 {member}', enabled: true });

  await setWelcomeCommand.execute(interaction);

  const stored = guildConfig.getGuildConfig(GUILD_ID);
  assert.equal(stored.welcomeEnabled, true);
  assert.equal(stored.welcomeMessage, '嗨 {member}');
  assert.match(replies[0].content, /新人歡迎文字已更新[\s\S]*新人歡迎訊息已開啟。$/u);
  assert.equal(hooks[0].payload.reason, '設定新人歡迎文字、開啟新人歡迎訊息');
});

test('the current settings say whether the welcome is on', async () => {
  resetConfig();
  const first = createInteraction();
  await setWelcomeCommand.execute(first.interaction);
  assert.match(first.replies[0].content, /歡迎訊息：開啟/u);

  guildConfig.setGuildWelcomeSettings(GUILD_ID, { welcomeEnabled: false });
  const second = createInteraction();
  await setWelcomeCommand.execute(second.interaction);
  assert.match(second.replies[0].content, /歡迎訊息：關閉/u);
});

test('a server with the welcome off sends nothing and does not use up the member, and sends again once it is on', async () => {
  const member = createMember();
  const off = protectedOptions(member);
  assert.equal(await handleGuildMemberWelcome(member, { ...off.options,
    config: { welcomeChannelId: CHANNEL_ID, welcomeEnabled: false } }), false);
  assert.deepEqual(off.calls, []);

  const on = protectedOptions(member);
  assert.equal(await handleGuildMemberWelcome(member, { ...on.options,
    config: { welcomeChannelId: CHANNEL_ID, welcomeEnabled: true } }), true);
  assert.equal(on.calls.length, 1);
});

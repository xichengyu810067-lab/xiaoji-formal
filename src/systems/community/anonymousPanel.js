'use strict';

// The 匿名投稿 panel. A manager posts it with /anon-panel create, naming the channel the posts go to. A member presses
// its button, writes in the form that opens, and 小吉 posts the text in that channel as "📝 匿名投稿 #12", without
// the member's name. Who wrote each post is remembered for 30 days (anonymousPosts.js) and told only to a member who
// can manage the server, with /anon-panel lookup; the panel says so before anyone writes.
//
// The channel a post goes to is in the button's custom ID ("anon|1|open|<channelId>") and the form's
// ("anon|1|send|<channelId>"): the panel needs no stored setting, and a panel whose channel was deleted says so. Only
// a panel 小吉 sent counts, and only a channel of the same server.
//
// A post is plain text: no links or invites (they would be removed on the way out anyway), no mentions of members,
// roles or channels, and no @everyone or @here. A member may post once every POST_COOLDOWN_MS in a server and at
// most POSTS_PER_HOUR times an hour; the cooldown is kept in memory only.

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { rewriteLinks } = require('../../platform/linkPolicy');
const { RETENTION_DAYS, getAnonymousPosts } = require('./anonymousPosts');
const defaultLogger = require('../../utils/logger');

const CUSTOM_ID_PREFIX = 'anon|1|';
const MAX_POST_LENGTH = 1000;
const POST_COOLDOWN_MS = 60 * 1000;
const POSTS_PER_HOUR = 6;
const HOUR_MS = 60 * 60 * 1000;
// Members tracked for the cooldown; the oldest is dropped past this, so a flood cannot grow the map without end.
const MAX_TRACKED_MEMBERS = 5_000;
const NO_MENTIONS = Object.freeze({ parse: [], users: [], roles: [], repliedUser: false });
const ID_PATTERN = /^\d{17,20}$/u;
const PANEL_COLOR = 0x5865f2;
const POST_COLOR = 0x8b8fd6;
const CHANNEL_PERMISSIONS = Object.freeze([
  [PermissionFlagsBits.ViewChannel, 'View Channel'],
  [PermissionFlagsBits.SendMessages, 'Send Messages'],
  [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
]);
const TEXT_CHANNEL_TYPES = Object.freeze([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

function customId(action, channelId) {
  return `${CUSTOM_ID_PREFIX}${action}|${channelId}`;
}

function parseCustomId(value) {
  const parts = String(value || '').split('|');
  if (parts.length !== 4 || `${parts[0]}|${parts[1]}|` !== CUSTOM_ID_PREFIX || !ID_PATTERN.test(parts[3])) return null;
  return { action: parts[2], channelId: parts[3] };
}

function buildPanelPayload(targetChannelId) {
  return {
    embeds: [new EmbedBuilder()
      .setColor(PANEL_COLOR)
      .setTitle('🔒・匿名投稿面板')
      .setDescription([
        '📝・請遵守伺服器規範，違規將依規定處理！',
        `📝・點選下方按鈕，匿名投稿會發送到 <#${targetChannelId}>！`,
        '📝・頻道裡只會顯示文字內容，不會顯示你的身分！',
        `🛡️・為了處理違規，伺服器管理員可以查詢投稿者；投稿紀錄保存 ${RETENTION_DAYS} 天後自動刪除。`,
      ].join('\n'))],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(customId('open', targetChannelId)).setLabel('點擊發送匿名投稿').setStyle(ButtonStyle.Primary),
    )],
    allowedMentions: NO_MENTIONS,
  };
}

function buildModal(targetChannelId) {
  return new ModalBuilder()
    .setCustomId(customId('send', targetChannelId))
    .setTitle('匿名投稿')
    .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('content')
      .setLabel('投稿內容（只會顯示文字，不會顯示你是誰）')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('想說的話寫在這裡，請遵守伺服器規範。')
      .setMinLength(1)
      .setMaxLength(MAX_POST_LENGTH)
      .setRequired(true)));
}

function buildPostPayload(number, content) {
  return {
    embeds: [new EmbedBuilder()
      .setColor(POST_COLOR)
      .setTitle(`📝 匿名投稿 #${number}`)
      .setDescription(content)
      .setFooter({ text: '這是一則匿名投稿，想投稿請用伺服器的匿名投稿面板。' })
      .setTimestamp(new Date())],
    allowedMentions: NO_MENTIONS,
  };
}

// What is wrong with a post's text, in the words the member sees, or null when it may be posted.
function postProblem(text) {
  if (!text) return '投稿內容不能是空的。';
  if (text.length > MAX_POST_LENGTH) return `投稿最多 ${MAX_POST_LENGTH} 字。`;
  if (/@(?:everyone|here)/iu.test(text)) return '投稿不能使用 @everyone 或 @here。';
  if (/<(?:@[!&]?|#)\d+>|<id:[a-z]+>|<\/[^>]+:\d+>/iu.test(text)) return '投稿不能提到成員、身分組或頻道。';
  const { rewritten } = rewriteLinks(text, { approve: () => false, bareInvites: true, bareDomains: true });
  if (rewritten) return '投稿不能包含連結或邀請。';
  return null;
}

function normalizePost(value) {
  return String(value ?? '').replace(/\r\n?/gu, '\n').replace(/[^\S\n]+$/gmu, '').replace(/\n{4,}/gu, '\n\n\n').trim();
}

function missingPermissions(channel, member) {
  const permissions = channel?.permissionsFor?.(member);
  return CHANNEL_PERMISSIONS.filter(([flag]) => !permissions?.has?.(flag)).map(([, name]) => name);
}

async function botMemberOf(guild) {
  return guild?.members?.me || (await guild?.members?.fetchMe?.().catch(() => null)) || null;
}

function waitText(waitMs) {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.ceil(seconds / 60)} 分鐘`;
}

function createAnonymousPanel({
  store = null,
  now = () => Date.now(),
  logger = defaultLogger,
} = {}) {
  const postsOf = () => store || getAnonymousPosts();
  // `${guildId}:${userId}` -> post times in the last hour, oldest first.
  const recent = new Map();
  // Members whose post is being sent, so a double submit cannot pass the cooldown twice.
  const sending = new Set();

  function cooldownMs(key, at) {
    const times = (recent.get(key) || []).filter((time) => at - time < HOUR_MS);
    if (times.length) recent.set(key, times);
    else recent.delete(key);
    let waitMs = 0;
    const last = times[times.length - 1];
    if (last !== undefined) waitMs = Math.max(waitMs, last + POST_COOLDOWN_MS - at);
    if (times.length >= POSTS_PER_HOUR) waitMs = Math.max(waitMs, times[times.length - POSTS_PER_HOUR] + HOUR_MS - at);
    return Math.max(0, waitMs);
  }

  function notePost(key, at) {
    const times = recent.get(key) || [];
    recent.delete(key);
    times.push(at);
    recent.set(key, times);
    while (recent.size > MAX_TRACKED_MEMBERS) recent.delete(recent.keys().next().value);
  }

  async function answer(interaction, content) {
    const payload = { content, allowedMentions: NO_MENTIONS };
    try {
      if (interaction.deferred && !interaction.replied) await interaction.editReply(payload);
      else if (interaction.replied) await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
      else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    } catch (error) {
      logger.warn(`[ANON_PANEL] answer failed: ${error?.code || 'unknown'}`);
    }
  }

  // The channel a post goes to, checked when it is used: a text channel of the same server where 小吉 can post.
  async function resolveTarget(interaction, channelId) {
    const guild = interaction.guild;
    const channel = guild?.channels?.cache?.get(channelId) || await guild?.channels?.fetch?.(channelId).catch(() => null);
    if (!channel || channel.guildId !== guild.id || !TEXT_CHANNEL_TYPES.includes(channel.type)) {
      return { problem: '這個面板的投稿頻道已經不存在了，請管理員用 /anon-panel create 重新放一個面板。' };
    }
    const botMember = await botMemberOf(guild);
    const missing = missingPermissions(channel, botMember);
    if (!botMember || missing.length) {
      return { problem: `小吉在投稿頻道缺少 ${missing.join(', ') || '必要'} 權限，請通知管理員處理。` };
    }
    return { channel };
  }

  async function openForm(interaction, channelId) {
    if (!interaction.client?.user?.id || interaction.message?.author?.id !== interaction.client.user.id) {
      await answer(interaction, '這不是小吉發出的匿名投稿面板。');
      return { handled: true, reason: 'binding_mismatch' };
    }
    const waitMs = cooldownMs(`${interaction.guildId}:${interaction.user.id}`, now());
    if (waitMs > 0) {
      await answer(interaction, `你剛剛才投過稿，請約 ${waitText(waitMs)}後再試。`);
      return { handled: true, reason: 'cooldown' };
    }
    await interaction.showModal(buildModal(channelId));
    return { handled: true, reason: 'form_shown' };
  }

  async function send(interaction, channelId) {
    const key = `${interaction.guildId}:${interaction.user.id}`;
    const text = normalizePost(interaction.fields?.getTextInputValue?.('content'));
    const problem = postProblem(text);
    if (problem) {
      await answer(interaction, `${problem}這則沒有送出，請修改後再投一次。`);
      return { handled: true, reason: 'invalid_post' };
    }
    if (sending.has(key)) {
      await answer(interaction, '你的上一則投稿還在送出中，請稍等一下。');
      return { handled: true, reason: 'busy' };
    }
    const waitMs = cooldownMs(key, now());
    if (waitMs > 0) {
      await answer(interaction, `你剛剛才投過稿，請約 ${waitText(waitMs)}後再試。這則沒有送出。`);
      return { handled: true, reason: 'cooldown' };
    }
    sending.add(key);
    try {
      // Sending may wait for Discord's limits, longer than the 3 seconds an unanswered form gets.
      if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const target = await resolveTarget(interaction, channelId);
      if (target.problem) {
        await answer(interaction, target.problem);
        return { handled: true, reason: 'target_unavailable' };
      }
      const posts = postsOf();
      const number = posts.takeNumber(interaction.guildId);
      const message = await target.channel.send(buildPostPayload(number, text));
      notePost(key, now());
      try {
        posts.record({
          guildId: interaction.guildId, number, authorId: interaction.user.id, channelId: target.channel.id, messageId: message.id,
        });
      } catch (error) {
        logger.warn(`[ANON_PANEL] record failed: ${error?.code || error?.name || 'unknown'}`);
      }
      await answer(interaction, `已匿名投稿到 <#${target.channel.id}>（#${number}）。`);
      return { handled: true, posted: true, number };
    } catch (error) {
      logger.warn(`[ANON_PANEL] post failed: ${error?.code || 'unknown'}`);
      await answer(interaction, error?.code === 'EGRESS_RATE_LIMITED'
        ? '這個伺服器的投稿太多了，請稍後再試。這則沒有送出。'
        : '小吉暫時無法送出這則投稿，請稍後再試。這則沒有送出。');
      return { handled: true, reason: error?.code || 'post_failed' };
    } finally {
      sending.delete(key);
    }
  }

  // A press of the panel's button or a sent form. Returns { handled: false } for any other interaction.
  async function handleInteraction(interaction) {
    const parsed = parseCustomId(interaction?.customId);
    if (!parsed) return { handled: false };
    if (!interaction.inGuild?.() || !interaction.guild || interaction.guild.id !== interaction.guildId) {
      await answer(interaction, '匿名投稿只能在伺服器裡使用。');
      return { handled: true, reason: 'not_in_guild' };
    }
    if (parsed.action === 'open' && interaction.isButton?.()) return openForm(interaction, parsed.channelId);
    if (parsed.action === 'send' && interaction.isModalSubmit?.()) return send(interaction, parsed.channelId);
    await answer(interaction, '這個按鈕已失效，請使用目前的匿名投稿面板。');
    return { handled: true, reason: 'stale_control' };
  }

  return Object.freeze({ handleInteraction });
}

let shared = null;

function getAnonymousPanel() {
  if (shared === null) shared = createAnonymousPanel();
  return shared;
}

function setAnonymousPanelForTests(instance) {
  shared = instance || null;
}

async function handleAnonymousPanelInteraction(interaction) {
  return getAnonymousPanel().handleInteraction(interaction);
}

module.exports = {
  CHANNEL_PERMISSIONS,
  CUSTOM_ID_PREFIX,
  MAX_POST_LENGTH,
  POSTS_PER_HOUR,
  POST_COOLDOWN_MS,
  TEXT_CHANNEL_TYPES,
  buildModal,
  buildPanelPayload,
  buildPostPayload,
  createAnonymousPanel,
  getAnonymousPanel,
  handleAnonymousPanelInteraction,
  missingPermissions,
  normalizePost,
  parseCustomId,
  postProblem,
  setAnonymousPanelForTests,
};

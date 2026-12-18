const { PermissionFlagsBits, SlashCommandBuilder } = require('discord.js');
const {
  TEXT_CHANNEL_TYPES,
  buildPanelPayload,
  missingPermissions,
} = require('../systems/community/anonymousPanel');
const { RETENTION_DAYS, getAnonymousPosts } = require('../systems/community/anonymousPosts');
const { ensureModerationAccess, handleCommandError, replyEphemeral } = require('../utils/moderation');
const logger = require('../utils/logger');

const NO_MENTIONS = Object.freeze({ parse: [], users: [], roles: [], repliedUser: false });

// Posts the 匿名投稿 panel (systems/community/anonymousPanel.js) in a channel, the posts going to the channel named.
async function createPanel(interaction) {
  const target = interaction.options.getChannel('target', true);
  const panelOption = interaction.options.getChannel('channel');
  const access = await ensureModerationAccess(interaction, {
    userPermission: PermissionFlagsBits.ManageGuild,
    userPermissionName: 'Manage Server',
  });
  if (!access.ok) return;

  const guild = interaction.guild;
  const fetchChannel = async (id) => guild.channels.cache.get(id) || guild.channels.fetch(id).catch(() => null);
  const targetChannel = await fetchChannel(target.id);
  const panelChannel = panelOption ? await fetchChannel(panelOption.id) : interaction.channel;
  for (const [channel, role] of [[targetChannel, '投稿頻道'], [panelChannel, '面板頻道']]) {
    if (!channel || channel.guildId !== guild.id || !TEXT_CHANNEL_TYPES.includes(channel.type)) {
      await replyEphemeral(interaction, `${role}請選擇這個伺服器的文字頻道或公告頻道。`);
      return;
    }
    const missing = missingPermissions(channel, access.botMember);
    if (missing.length) {
      await replyEphemeral(interaction, `小吉需要在${role} ${channel} 有 ${missing.join(', ')} 權限。`);
      return;
    }
  }

  await panelChannel.send(buildPanelPayload(targetChannel.id));
  await replyEphemeral(interaction, {
    content: `已在 ${panelChannel} 放上匿名投稿面板，投稿會發送到 ${targetChannel}。` +
      `\n管理員可以用 \`/anon-panel lookup number:<編號>\` 查詢投稿者（紀錄保存 ${RETENTION_DAYS} 天）。`,
    allowedMentions: NO_MENTIONS,
  });
}

// Tells a manager who wrote an anonymous post. Only a member who can manage this server may ask, the bot's owner
// included only when they can, so that a post's author is never told outside the server's own managers.
async function lookupPost(interaction) {
  if (!interaction.inGuild() || !interaction.guild) {
    await replyEphemeral(interaction, '這個指令只能在伺服器內使用。');
    return;
  }
  const permissions = interaction.memberPermissions;
  if (!permissions?.has(PermissionFlagsBits.ManageGuild) && !permissions?.has(PermissionFlagsBits.Administrator)) {
    await replyEphemeral(interaction, '你需要 Manage Server 權限才能使用 /anon-panel。');
    return;
  }
  const number = interaction.options.getInteger('number', true);
  const post = getAnonymousPosts().lookup(interaction.guildId, number);
  if (!post) {
    await replyEphemeral(interaction, `找不到匿名投稿 #${number} 的紀錄（超過 ${RETENTION_DAYS} 天的紀錄會自動刪除）。`);
    return;
  }
  // A lookup leaves a line with the server and the number only: who asked and who wrote it stay out of the log.
  logger.info(`[ANON_PANEL] lookup guild=${interaction.guildId} number=${number}`);
  await replyEphemeral(interaction, {
    content: [
      `匿名投稿 #${number} 的投稿者：<@${post.authorId}>（ID ${post.authorId}）`,
      `投稿時間：<t:${Math.floor(post.postedAtMs / 1000)}:f>`,
      `投稿位置：<#${post.channelId}>（訊息 ID ${post.messageId}）`,
      '請只在處理違規時使用，不要公開投稿者的身分。',
    ].join('\n'),
    allowedMentions: NO_MENTIONS,
  });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('anon-panel')
    .setDescription('放上匿名投稿面板，或查詢匿名投稿的投稿者')
    .setDMPermission(false)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) => subcommand
      .setName('create')
      .setDescription('放上匿名投稿面板，成員按按鈕就能匿名投稿到指定頻道')
      .addChannelOption((option) => option
        .setName('target')
        .setDescription('匿名投稿要發送到的頻道')
        .setRequired(true)
        .addChannelTypes(...TEXT_CHANNEL_TYPES))
      .addChannelOption((option) => option
        .setName('channel')
        .setDescription('要放面板的頻道；未填時放在目前頻道')
        .addChannelTypes(...TEXT_CHANNEL_TYPES)))
    .addSubcommand((subcommand) => subcommand
      .setName('lookup')
      .setDescription(`查詢匿名投稿的投稿者（限管理伺服器的成員，紀錄保存 ${RETENTION_DAYS} 天）`)
      .addIntegerOption((option) => option
        .setName('number')
        .setDescription('投稿編號，例如 #12 就填 12')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(999_999_999))),

  async execute(interaction) {
    try {
      if (interaction.options.getSubcommand() === 'lookup') await lookupPost(interaction);
      else await createPanel(interaction);
    } catch (error) {
      await handleCommandError(interaction, error, '匿名投稿面板處理失敗，請稍後再試。');
    }
  },
};

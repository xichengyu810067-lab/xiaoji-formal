const { ChannelType, PermissionFlagsBits, SlashCommandBuilder } = require('discord.js');
const { KIND_LABELS, levelProgress } = require('../systems/community/levels/levelRules');
const { getLevelStore } = require('../systems/community/levels/levelStore');
const { NO_MENTIONS, displayName } = require('../systems/community/levels/levelService');
const { handleCommandError, replyEphemeral } = require('../utils/moderation');

const NOTICE_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const LEADERBOARD_SIZE = 10;
const NOT_ENABLED = '這個伺服器還沒有開啟等級，請管理員用 `/level enable` 開啟。';
const RULES = [
  '文字：每分鐘最多算一則訊息，每次 15–25 點；太短或重複的訊息不算。',
  '語音：待在語音頻道每滿 1 分鐘 10 點。',
  '升到 3 級起，每升一級得到 50 + 50 ×（等級 − 3）吉幣；通知不會 @ 任何人。',
];
const NOTIFY_LABELS = Object.freeze({
  here: '發在成員說話的頻道（語音升級發在該語音頻道的文字聊天）',
  channel: '發在指定頻道',
  off: '不發通知（仍會升級與發吉幣）',
});

function canManage(interaction) {
  const permissions = interaction.memberPermissions;
  return Boolean(permissions?.has(PermissionFlagsBits.ManageGuild) || permissions?.has(PermissionFlagsBits.Administrator));
}

function describeNotify(settings) {
  return settings.notify === 'channel' ? `發在 <#${settings.channelId}>` : NOTIFY_LABELS[settings.notify];
}

function progressLine(kind, points, place) {
  const { level, into, needed } = levelProgress(points);
  const next = needed ? `，距離下一級 ${into}/${needed} 點` : '';
  const rank = place ? `，伺服器第 ${place} 名` : '';
  return `${KIND_LABELS[kind]} **Lv.${level}**（共 ${points} 點${next}${rank}）`;
}

async function showRank(interaction, store) {
  const user = interaction.options.getUser('member') || interaction.user;
  if (user.bot) {
    await replyEphemeral(interaction, '機器人不會累積等級。');
    return;
  }
  const points = store.getMember(interaction.guildId, user.id);
  const place = (kind) => {
    const index = store.ranking(interaction.guildId, kind).findIndex((entry) => entry.userId === user.id);
    return index >= 0 ? index + 1 : null;
  };
  const member = interaction.options.getMember?.('member') ||
    (user.id === interaction.user.id ? interaction.member : null);
  await interaction.reply({
    content: [
      `**${displayName(member || { user }, user.id)}** 的等級`,
      progressLine('text', points.text, place('text')),
      progressLine('voice', points.voice, place('voice')),
    ].join('\n'),
    allowedMentions: NO_MENTIONS,
  });
}

async function showLeaderboard(interaction, store) {
  const kind = interaction.options.getString('type') || 'text';
  const rows = store.ranking(interaction.guildId, kind).slice(0, LEADERBOARD_SIZE);
  const lines = rows.map((row, index) =>
    `${index + 1}. <@${row.userId}> **Lv.${levelProgress(row.points).level}**（${row.points} 點）`);
  await interaction.reply({
    content: [`**${KIND_LABELS[kind]}等級排行榜**`, ...(lines.length ? lines : ['還沒有人累積等級。'])].join('\n'),
    allowedMentions: NO_MENTIONS,
  });
}

async function changeEnabled(interaction, store, enabled) {
  const settings = store.updateSettings(interaction.guildId, { enabled });
  await replyEphemeral(interaction, {
    content: enabled
      ? ['已開啟文字與語音等級。', ...RULES, `升級通知：${describeNotify(settings)}；可用 \`/level notify\` 更改。`].join('\n')
      : '已停止計算等級。成員已累積的等級會保留，之後用 `/level enable` 可以繼續。',
    allowedMentions: NO_MENTIONS,
  });
}

async function changeNotify(interaction, store) {
  const where = interaction.options.getString('where', true);
  const selected = interaction.options.getChannel('channel');
  let channelId = null;
  if (where === 'channel') {
    const channel = selected
      ? interaction.guild.channels.cache.get(selected.id) || await interaction.guild.channels.fetch(selected.id).catch(() => null)
      : null;
    if (!channel || channel.guildId !== interaction.guildId || !NOTICE_CHANNEL_TYPES.includes(channel.type)) {
      await replyEphemeral(interaction, '選「指定頻道」時，請在 channel 選這個伺服器的文字頻道或公告頻道。');
      return;
    }
    const botMember = interaction.guild.members.me || await interaction.guild.members.fetchMe().catch(() => null);
    const permissions = botMember ? channel.permissionsFor?.(botMember) : null;
    if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
      await replyEphemeral(interaction, `小吉需要在 ${channel} 有 View Channel、Send Messages 權限。`);
      return;
    }
    channelId = channel.id;
  }
  const settings = store.updateSettings(interaction.guildId, { notify: where, channelId });
  const tail = settings.enabled ? '' : '\n等級目前沒有開啟，用 `/level enable` 開啟後才會開始計算。';
  await replyEphemeral(interaction, { content: `升級通知：${describeNotify(settings)}。${tail}`, allowedMentions: NO_MENTIONS });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('level')
    .setDescription('文字與語音等級：查看等級與排行榜，管理員可開啟與設定通知')
    .setDMPermission(false)
    .addSubcommand((subcommand) => subcommand
      .setName('rank')
      .setDescription('查看自己或某位成員的文字與語音等級')
      .addUserOption((option) => option.setName('member').setDescription('要查看的成員；未填時看自己')))
    .addSubcommand((subcommand) => subcommand
      .setName('leaderboard')
      .setDescription('查看這個伺服器的等級排行榜（前 10 名）')
      .addStringOption((option) => option
        .setName('type')
        .setDescription('要看文字還是語音等級；未填時看文字')
        .addChoices({ name: '文字', value: 'text' }, { name: '語音', value: 'voice' })))
    .addSubcommand((subcommand) => subcommand
      .setName('enable')
      .setDescription('開始計算這個伺服器成員的文字與語音等級（需要 Manage Server）'))
    .addSubcommand((subcommand) => subcommand
      .setName('disable')
      .setDescription('停止計算等級，已累積的等級會保留（需要 Manage Server）'))
    .addSubcommand((subcommand) => subcommand
      .setName('notify')
      .setDescription('設定升級通知發在哪裡（需要 Manage Server）')
      .addStringOption((option) => option
        .setName('where')
        .setDescription('通知發在哪裡')
        .setRequired(true)
        .addChoices(
          { name: '成員說話的頻道', value: 'here' },
          { name: '指定頻道', value: 'channel' },
          { name: '不發通知', value: 'off' },
        ))
      .addChannelOption((option) => option
        .setName('channel')
        .setDescription('選「指定頻道」時要發通知的頻道')
        .addChannelTypes(...NOTICE_CHANNEL_TYPES))),

  async execute(interaction) {
    try {
      if (!interaction.inGuild() || !interaction.guild) {
        await replyEphemeral(interaction, '這個指令只能在伺服器內使用。');
        return;
      }
      const subcommand = interaction.options.getSubcommand();
      if (['enable', 'disable', 'notify'].includes(subcommand) && !canManage(interaction)) {
        await replyEphemeral(interaction, '你需要 Manage Server 權限才能使用 /level。');
        return;
      }
      const store = getLevelStore();
      if (subcommand === 'enable' || subcommand === 'disable') {
        await changeEnabled(interaction, store, subcommand === 'enable');
        return;
      }
      if (subcommand === 'notify') {
        await changeNotify(interaction, store);
        return;
      }
      if (!store.getSettings(interaction.guildId).enabled) {
        await replyEphemeral(interaction, NOT_ENABLED);
        return;
      }
      if (subcommand === 'leaderboard') await showLeaderboard(interaction, store);
      else await showRank(interaction, store);
    } catch (error) {
      await handleCommandError(interaction, error, '等級處理失敗，請稍後再試。');
    }
  },
};

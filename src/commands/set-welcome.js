const { ChannelType, PermissionFlagsBits, SlashCommandBuilder } = require('discord.js');
const { getWelcomeSettings, setWelcomeSettings } = require('../systems/community/welcomeService');
const {
  WELCOME_PLACEHOLDERS,
  WELCOME_PROBLEMS,
  WELCOME_TEMPLATE_MAX_LENGTH,
  renderWelcomeContent,
  validateWelcomeTemplate,
} = require('../platform/welcomeMessage');
const {
  ensureModerationAccess,
  handleCommandError,
  replyEphemeral,
} = require('../utils/moderation');
const { getClientExtensionHost } = require('../extensions/extensionHost');

// What is wrong with a welcome text, in the words the admin sees.
function describeTemplateProblem({ problem, detail }) {
  if (problem === WELCOME_PROBLEMS.EMPTY) return '歡迎文字不能是空的。要還原成預設文字，請把 reset-message 設為 True。';
  if (problem === WELCOME_PROBLEMS.TOO_LONG) return `歡迎文字最多 ${WELCOME_TEMPLATE_MAX_LENGTH} 字。`;
  if (problem === WELCOME_PROBLEMS.UNKNOWN_PLACEHOLDER) {
    return `歡迎文字裡的 ${detail} 不認得。可以用的只有 ${WELCOME_PLACEHOLDERS.join('（新成員）與 ')}（伺服器名稱）。`;
  }
  if (problem === WELCOME_PROBLEMS.MASS_MENTION) return '歡迎文字不能包含 @everyone 或 @here。';
  if (problem === WELCOME_PROBLEMS.LINK) return '歡迎文字不能包含連結。想帶新成員去哪裡，請直接提到頻道（例如 #規則）。';
  if (problem === WELCOME_PROBLEMS.MENTION) {
    return '歡迎文字只能提到新成員（用 {member}）和頻道（#頻道），不能提到其他使用者或身分組，也不能放特殊標記。';
  }
  return '歡迎文字含有不能使用的字元。';
}

function describeCurrentSettings(settings, guildName) {
  const channel = settings.channelId
    ? `<#${settings.channelId}>`
    : '未設定（先用系統頻道，再退回第一個小吉能發言的文字頻道）';
  const text = settings.message
    ? `自訂\n${renderWelcomeContent(settings.message, { memberMention: '@新成員', serverName: guildName })
      .split('\n').map((line) => `> ${line}`).join('\n')}`
    : '預設（歡迎 @新成員 加入伺服器！小吉在這裡向你打招呼～）';
  return ['目前的新人歡迎設定：', `歡迎訊息：${settings.enabled ? '開啟' : '關閉'}`, `頻道：${channel}`, `文字：${text}`,
    `要改的話：enabled 開關歡迎、channel 換頻道、message 換文字（可用 ${WELCOME_PLACEHOLDERS.join('、')}，換行請打 \\n）、reset-message 還原預設文字。`].join('\n');
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('set-welcome')
    .setDescription('設定新人歡迎訊息的頻道、文字與開關')
    // Hides the command from members without Manage Server. The check in execute stays the real guard.
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    // default_member_permissions does not apply in DMs, so a command that is only for servers is kept out of them.
    .setDMPermission(false)
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('要發送新人歡迎訊息的頻道')
        .setRequired(false)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    )
    .addStringOption((option) =>
      option
        .setName('message')
        .setDescription('自訂歡迎文字，{member} 是新成員、{server} 是伺服器名稱，換行請打 \\n')
        .setRequired(false)
        .setMaxLength(WELCOME_TEMPLATE_MAX_LENGTH)
    )
    .addBooleanOption((option) =>
      option
        .setName('reset-message')
        .setDescription('把歡迎文字還原成小吉的預設文字')
        .setRequired(false)
    )
    .addBooleanOption((option) =>
      option
        .setName('enabled')
        .setDescription('開啟或關閉這個伺服器的新人歡迎訊息（沒設定過就是開啟）')
        .setRequired(false)
    ),

  async execute(interaction) {
    try {
      if (!interaction.inGuild() || !interaction.guild) {
        await replyEphemeral(interaction, '這個設定只能在伺服器內使用。');
        return;
      }

      const selectedChannel = interaction.options.getChannel('channel');
      const message = interaction.options.getString('message');
      const resetMessage = interaction.options.getBoolean('reset-message') === true;
      // null when the option was left out, so that changing the text or the channel never switches the welcome.
      const enabled = interaction.options.getBoolean('enabled');

      let channel = null;
      if (selectedChannel) {
        channel = await interaction.guild.channels.fetch(selectedChannel.id).catch(() => null);

        if (!channel) {
          await replyEphemeral(interaction, '找不到這個頻道，請重新選擇。');
          return;
        }
      }

      const access = await ensureModerationAccess(interaction, {
        userPermission: PermissionFlagsBits.ManageGuild,
        userPermissionName: 'Manage Server',
        // The bot only needs to speak in the channel being set; changing the text alone asks nothing of it.
        ...(channel ? {
          botPermissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
          botPermissionNames: ['View Channel', 'Send Messages'],
          permissionChannel: channel,
        } : {}),
      });

      if (!access.ok) {
        return;
      }

      if (channel && (!channel.isTextBased?.() || typeof channel.send !== 'function')) {
        await replyEphemeral(interaction, '請選擇小吉可以傳送訊息的文字頻道。');
        return;
      }

      if (message !== null && resetMessage) {
        await replyEphemeral(interaction, 'message 和 reset-message 不能同時使用：要換文字就填 message，要還原就只設 reset-message。');
        return;
      }

      if (!channel && message === null && !resetMessage && enabled === null) {
        await interaction.reply({
          content: describeCurrentSettings(getWelcomeSettings(interaction.guildId), interaction.guild.name),
          ephemeral: true,
          allowedMentions: { parse: [] },
        });
        return;
      }

      let template;
      if (message !== null) {
        const checked = validateWelcomeTemplate(message);
        if (!checked.ok) {
          await replyEphemeral(interaction, describeTemplateProblem(checked));
          return;
        }
        template = checked.template;
      } else if (resetMessage) {
        template = null;
      }

      setWelcomeSettings(interaction.guildId, {
        ...(channel ? { channelId: channel.id } : {}),
        ...(template !== undefined ? { message: template } : {}),
        ...(enabled !== null ? { enabled } : {}),
      });

      const lines = [];
      if (channel) lines.push(`新人歡迎頻道已設定為 ${channel}。`);
      if (template) {
        const preview = renderWelcomeContent(template, { memberMention: `<@${interaction.user.id}>`, serverName: interaction.guild.name });
        lines.push('新人歡迎文字已更新，新成員會看到：', ...preview.split('\n').map((line) => `> ${line}`));
      } else if (template === null) {
        lines.push('新人歡迎文字已還原成預設。');
      }
      if (enabled === true) lines.push('新人歡迎訊息已開啟。');
      else if (enabled === false) lines.push('新人歡迎訊息已關閉，新成員加入時小吉不會發歡迎訊息。');
      // A reply that only sets the channel is the same as it always was; one that shows text can carry a mention, which must not notify.
      await interaction.reply(template === undefined
        ? { content: lines.join('\n'), ephemeral: true }
        : { content: lines.join('\n'), ephemeral: true, allowedMentions: { parse: [] } });

      const changes = [];
      if (channel) changes.push('設定新人歡迎頻道');
      if (template) changes.push('設定新人歡迎文字');
      else if (template === null) changes.push('還原預設歡迎文字');
      if (enabled === true) changes.push('開啟新人歡迎訊息');
      else if (enabled === false) changes.push('關閉新人歡迎訊息');
      await getClientExtensionHost(interaction.client).runHook('publicCommandCompleted', {
        interaction,
        action: '/set-welcome',
        target: channel ? `${channel} (${channel.id})` : `伺服器 ${interaction.guildId}`,
        reason: changes.join('、'),
      });
    } catch (error) {
      await handleCommandError(interaction, error, '設定新人歡迎頻道失敗，請稍後再試。');
    }
  },
};

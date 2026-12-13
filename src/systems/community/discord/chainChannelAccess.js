// The checks the number chain and the word chain run before any chain action, in this order: inside a guild, a text
// channel the bot can send to (the channel option, or the channel the command was used in), Manage Server for the
// person, four channel permissions for the bot. A failed check has already answered the interaction and gives
// { ok: false }; otherwise { ok: true, channel }. Each launch file (numberChainLaunch.js, wordChainLaunch.js) turns
// that into an access object only its own start accepts.
const { PermissionFlagsBits } = require('discord.js');
const { ensureModerationAccess, replyEphemeral } = require('../../../utils/moderation');

function getTargetChannel(interaction) {
  return interaction.options.getChannel('channel') || interaction.channel;
}

// label is the name members read: 數字接龍 or 文字接龍.
async function checkChainChannelAccess(interaction, label) {
  if (!interaction.guildId || !interaction.guild || !interaction.inGuild()) {
    await replyEphemeral(interaction, `${label}只能在伺服器內管理。`);
    return { ok: false };
  }
  const channel = getTargetChannel(interaction);
  if (!channel?.isTextBased?.() || typeof channel.send !== 'function') {
    await replyEphemeral(interaction, '請選擇小吉可以傳送訊息的伺服器文字頻道。');
    return { ok: false };
  }
  const access = await ensureModerationAccess(interaction, {
    userPermission: PermissionFlagsBits.ManageGuild,
    userPermissionName: 'Manage Server',
    botPermissions: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.AddReactions,
      PermissionFlagsBits.ReadMessageHistory,
    ],
    botPermissionNames: ['View Channel', 'Send Messages', 'Add Reactions', 'Read Message History'],
    permissionChannel: channel,
  });
  if (!access.ok) return { ok: false };
  return { ok: true, channel };
}

module.exports = { checkChainChannelAccess };

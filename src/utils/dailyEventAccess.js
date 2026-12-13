'use strict';

// The access check the two daily event commands (/daily-riddle, /daily-discussion) share: the member must be an
// administrator, and when a channel is given, 小吉 needs the permissions it posts the event and runs its thread with
// in that channel.
const { PermissionFlagsBits } = require('discord.js');
const { ensureModerationAccess } = require('./moderation');

const REQUIRED_BOT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.ReadMessageHistory,
];

const REQUIRED_BOT_PERMISSION_NAMES = [
  'View Channel',
  'Send Messages',
  'Create Public Threads',
  'Send Messages in Threads',
  'Read Message History',
];

async function ensureDailyEventAccess(interaction, permissionChannel = null) {
  return ensureModerationAccess(interaction, {
    userPermission: PermissionFlagsBits.Administrator,
    userPermissionName: 'Administrator',
    botPermissions: permissionChannel ? REQUIRED_BOT_PERMISSIONS : [],
    botPermissionNames: permissionChannel ? REQUIRED_BOT_PERMISSION_NAMES : [],
    permissionChannel,
  });
}

module.exports = { ensureDailyEventAccess };

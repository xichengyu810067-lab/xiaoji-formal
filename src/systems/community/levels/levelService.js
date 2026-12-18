'use strict';

// Member levels (levelRules.js has the numbers): text points from the messages of a server, voice points from its voice
// channels, a level-up notice that pings nobody, 吉幣 from level 3 up, and the level-up handed on to whoever listens
// (the levelUp listener: an extension that gives roles for levels). A server turns the levels on with /level enable;
// before that nothing about its members is counted or kept.

const { PermissionFlagsBits, escapeMarkdown } = require('discord.js');
const { grantRewardOnce } = require('../../rewards/rewardLedger');
const defaultLogger = require('../../../utils/logger');
const {
  KIND_LABELS,
  TEXT_COOLDOWN_MS,
  VOICE_POINTS,
  isCountableMessage,
  levelFor,
  levelReward,
  textKey,
  textPoints,
} = require('./levelRules');
const { getLevelStore } = require('./levelStore');

const NO_MENTIONS = Object.freeze({ parse: [], users: [], roles: [], repliedUser: false });
const REWARD_SOURCE = 'member-level';
const NOTICE_ICONS = Object.freeze({ text: '🎉', voice: '🎧' });
const MAX_NAME_LENGTH = 64;
const MAX_TEXT_COOLDOWNS = 50_000;
const SEND_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];

// guildId:userId -> { at, key }: when a member's last counted message was and what it said (normalized), so a message
// within the minute or a repeat does not count. Kept in memory only: a restart forgets it.
const textCooldowns = new Map();
// guildId:userId of everyone in a voice channel at the last voice tick: a member earns a minute when they are there at
// two ticks in a row.
let voiceSeen = new Set();
let voiceTicking = false;
let levelUpListener = null;

// The listener every level-up is handed to, after its coins and its notice: ({ guild, member, kind, level,
// previousLevel }) => Promise. src/events/ready.js sets it to the extensions' memberLevelUp hook; null removes it.
function setLevelUpListener(listener) {
  levelUpListener = typeof listener === 'function' ? listener : null;
}

function displayName(member, userId) {
  const name = String(member?.displayName || member?.user?.globalName || member?.user?.username || '').trim();
  const shown = name ? [...name].slice(0, MAX_NAME_LENGTH).join('') : `成員 ${userId}`;
  return escapeMarkdown(shown);
}

function noticeText({ kind, level, name, coins }) {
  const reward = coins > 0 ? `，獲得 **${coins}** 吉幣` : '';
  return `${NOTICE_ICONS[kind]} **${name}** 的${KIND_LABELS[kind]}等級升到 **Lv.${level}**${reward}！`;
}

// The 吉幣 a level-up pays, or 0 when it pays nothing: below level 3, already paid, or a server whose coin system is off.
async function payLevel({ guildId, userId, kind, level }, { grant = grantRewardOnce, logger = defaultLogger } = {}) {
  const amount = levelReward(level);
  if (amount <= 0) return 0;
  try {
    const result = await grant(guildId, userId, REWARD_SOURCE, `${kind}:${level}`, `level_${kind}`, amount, { kind, level });
    return result?.alreadyGranted ? 0 : amount;
  } catch (error) {
    if (error?.code !== 'COIN_DISABLED') {
      logger.warn(`[MEMBER_LEVEL] code=LEVEL_REWARD_FAILED kind=${kind} level=${level} ` +
        `reason=${String(error?.code || error?.name || 'unknown').replace(/[^A-Za-z0-9_]/gu, '').slice(0, 40)}`);
    }
    return 0;
  }
}

// Where the notice of a server goes: its notice channel, the channel the member was in (`origin`), or nowhere.
async function noticeChannel(guild, settings, origin) {
  if (settings.notify === 'off') return null;
  if (settings.notify === 'channel') {
    return guild?.channels?.cache?.get(settings.channelId) ||
      await guild?.channels?.fetch?.(settings.channelId).catch(() => null) || null;
  }
  return origin || null;
}

async function sendNotice(channel, content, { logger = defaultLogger } = {}) {
  if (!channel?.isTextBased?.() || typeof channel.send !== 'function') return false;
  const botMember = channel.guild?.members?.me;
  const permissions = botMember ? channel.permissionsFor?.(botMember) : null;
  if (permissions && !permissions.has(SEND_PERMISSIONS)) return false;
  try {
    await channel.send({ content, allowedMentions: NO_MENTIONS });
    return true;
  } catch (error) {
    logger.warn(`[MEMBER_LEVEL] code=LEVEL_NOTICE_NOT_SENT reason=${String(error?.code || 'unknown').slice(0, 40)}`);
    return false;
  }
}

// Pays, announces and hands on each level-up of one member (from `from` to `to`, usually one level). None of the three
// may stop the others or throw.
async function finishLevelUps({ guild, member, userId, kind, from, to, origin }, options = {}) {
  const { store = getLevelStore(), logger = defaultLogger } = options;
  for (let level = from + 1; level <= to; level += 1) {
    const coins = await payLevel({ guildId: guild.id, userId, kind, level }, options);
    try {
      const channel = await noticeChannel(guild, store.getSettings(guild.id), origin);
      if (channel) await sendNotice(channel, noticeText({ kind, level, name: displayName(member, userId), coins }), options);
    } catch (error) {
      logger.warn(`[MEMBER_LEVEL] code=LEVEL_NOTICE_FAILED reason=${String(error?.code || error?.name || 'unknown').slice(0, 40)}`);
    }
    if (levelUpListener && member) {
      try {
        await levelUpListener({ guild, member, kind, level, previousLevel: level - 1 });
      } catch (error) {
        logger.warn(`[MEMBER_LEVEL] code=LEVEL_LISTENER_FAILED reason=${String(error?.code || error?.name || 'unknown').slice(0, 40)}`);
      }
    }
  }
}

// Counts a server message for its author's text level. Resolves to { counted, level } (level: the text level after
// it), or { counted: false } for a message that does not count. Never throws for a message it cannot use.
async function recordTextMessage(message, options = {}) {
  const { store = getLevelStore(), random = Math.random, now = Date.now() } = options;
  const guild = message?.guild;
  const userId = message?.author?.id;
  if (!guild || !message.guildId || !userId || message.author.bot || message.webhookId || message.system) {
    return { counted: false };
  }
  if (!store.getSettings(message.guildId).enabled) return { counted: false };
  const hasMedia = Boolean(message.attachments?.size || message.stickers?.size);
  if (!isCountableMessage({ content: message.content, hasMedia })) return { counted: false };
  const cooldownKey = `${message.guildId}:${userId}`;
  const key = textKey(message.content);
  const last = textCooldowns.get(cooldownKey);
  if (last && (now - last.at < TEXT_COOLDOWN_MS || (key && key === last.key))) return { counted: false };
  textCooldowns.delete(cooldownKey);
  textCooldowns.set(cooldownKey, { at: now, key });
  if (textCooldowns.size > MAX_TEXT_COOLDOWNS) textCooldowns.delete(textCooldowns.keys().next().value);

  const change = store.addPoints(message.guildId, userId, 'text', textPoints(random));
  if (!change) return { counted: false };
  const from = levelFor(change.before);
  const to = levelFor(change.after);
  if (to > from) {
    await finishLevelUps({
      guild, member: message.member, userId, kind: 'text', from, to, origin: message.channel,
    }, { ...options, store });
  }
  return { counted: true, level: to };
}

// One voice tick (every minute, src/events/ready.js): everyone in a voice or stage channel of a server whose levels
// are on, who was there at the last tick too, earns a minute. Bots never earn. Resolves to the number of members
// who earned.
async function tickVoiceLevels(client, options = {}) {
  if (voiceTicking) return 0;
  voiceTicking = true;
  const { store = getLevelStore() } = options;
  const seen = new Set();
  const earned = [];
  try {
    for (const guildId of store.enabledGuildIds()) {
      const guild = client?.guilds?.cache?.get(guildId);
      if (!guild?.voiceStates?.cache) continue;
      for (const state of guild.voiceStates.cache.values()) {
        const member = state.member || guild.members?.cache?.get(state.id) || null;
        if (!state.channelId || !member || member.user?.bot) continue;
        const key = `${guildId}:${state.id}`;
        seen.add(key);
        if (voiceSeen.has(key)) earned.push({ guild, member, userId: state.id, channel: state.channel || null });
      }
    }
    voiceSeen = seen;
    for (const { guild, member, userId, channel } of earned) {
      const change = store.addPoints(guild.id, userId, 'voice', VOICE_POINTS);
      if (!change) continue;
      const from = levelFor(change.before);
      const to = levelFor(change.after);
      if (to > from) await finishLevelUps({ guild, member, userId, kind: 'voice', from, to, origin: channel }, { ...options, store });
    }
    return earned.length;
  } finally {
    voiceTicking = false;
  }
}

function resetLevelStateForTests() {
  textCooldowns.clear();
  voiceSeen = new Set();
  voiceTicking = false;
  levelUpListener = null;
}

module.exports = {
  NO_MENTIONS,
  REWARD_SOURCE,
  displayName,
  noticeText,
  payLevel,
  recordTextMessage,
  resetLevelStateForTests,
  setLevelUpListener,
  tickVoiceLevels,
};

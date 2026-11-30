'use strict';

// A reply that does not fit in one message continues in a thread under its first part, so a long answer does not
// flood the channel. Discord holds a message to 2000 characters, in a thread as well, so "no limit" there means no
// limit on how many messages: the reply goes on message by message, and the model may write a long answer in a
// thread 小吉 started (see isLongReplyThread; provider.js raises its output limit and drops the "about 400
// characters" advice for it).
//
// A thread is opened only where it can be: a text or announcement channel of a server (not a thread already, not a
// direct message) in which 小吉 may create public threads and write in them. Anywhere else, or when Discord refuses,
// the reply goes on in the channel as it always did. Nothing here loads a system or a service.

const { ChannelType, PermissionFlagsBits, ThreadAutoArchiveDuration } = require('discord.js');

const LONG_REPLY_THREAD_NAME = '小吉的長回覆';
const THREAD_REASON = '小吉的回覆比較長，在討論串裡接著說';
const REQUIRED_PERMISSIONS = Object.freeze([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.SendMessagesInThreads,
]);

function canOpenLongReplyThread(message) {
  const channel = message?.channel;
  if (!message?.guild || !channel || channel.isThread?.()) return false;
  if (![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return false;
  const permissions = channel.permissionsFor?.(message.guild.members?.me);
  return Boolean(permissions && REQUIRED_PERMISSIONS.every((flag) => permissions.has(flag)));
}

// The thread under 小吉's first message, or null when it cannot be had (the caller then goes on in the channel).
async function openLongReplyThread(message, firstMessage) {
  if (!canOpenLongReplyThread(message) || typeof firstMessage?.startThread !== 'function' || firstMessage.thread) return null;
  try {
    return await firstMessage.startThread({
      name: LONG_REPLY_THREAD_NAME,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
      reason: THREAD_REASON,
    });
  } catch {
    return null;
  }
}

// A request that plainly asks for a long text: a length of a thousand characters or more ("2500 字"), or words like
// 長文 and 不要省略. Without it the answer follows the short-answer advice of the base prompt and hardly ever passes
// a message, so no thread would ever open. The request alone decides; the reply is still one model call.
const LONG_WORDS = /長文|長篇|不要省略|不要精簡|完整版|完整的?(?:攻略|教學|文章|說明|介紹|報告|故事)/u;
const LENGTH_IN_CHARACTERS = /(\d{1,2}(?:,\d{3})|\d{4,5})\s*(?:個)?字/gu;
const LONG_LENGTH = 1000;

function wantsLongAnswer(text) {
  const request = String(text || '').slice(0, 4000);
  if (LONG_WORDS.test(request)) return true;
  return [...request.matchAll(LENGTH_IN_CHARACTERS)].some((match) => Number(match[1].replace(/,/gu, '')) >= LONG_LENGTH);
}

// A thread 小吉 started for a long reply: the member may go on there, and 小吉 answers at length.
function isLongReplyThread(channel, botId) {
  return Boolean(channel?.isThread?.() && botId && channel.ownerId === botId
    && String(channel.name || '').startsWith(LONG_REPLY_THREAD_NAME));
}

module.exports = {
  LONG_REPLY_THREAD_NAME,
  canOpenLongReplyThread,
  isLongReplyThread,
  openLongReplyThread,
  wantsLongAnswer,
};

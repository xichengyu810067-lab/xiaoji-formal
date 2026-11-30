'use strict';

// Sends a farm or kitchen card, and when its picture is a GIF that plays an action, swaps in the PNG of the GIF's last
// frame once it has played, so the message does not keep a moving picture. A swap is only for the message it was made
// for and only while nothing newer has been put there: every card sent to a message marks the older swaps of that
// message as outdated, so a button pressed during the animation is never painted over.

const logger = require('../../../utils/logger');
const { replyEphemeral } = require('../../../utils/moderation');

// Discord needs a moment to show a GIF the client has to fetch (about a second), so the swap waits that much longer than
// the GIF plays.
const SWAP_MARGIN_MS = 1000;
const MAX_TRACKED_MESSAGES = 500;

const latest = new Map(); // message id -> the number of the card sent last
const pending = new Map(); // swap number -> { timer, run }
let sequence = 0;

function claim(messageId) {
  sequence += 1;
  latest.set(messageId, sequence);
  if (latest.size > MAX_TRACKED_MESSAGES) latest.delete(latest.keys().next().value);
  return sequence;
}

function scheduleSwap(interaction, messageId, number, payload, delayMs) {
  const run = async () => {
    pending.delete(number);
    if (latest.get(messageId) !== number) return;
    try {
      await interaction.editReply({ ...payload, attachments: [] });
    } catch (error) {
      logger.warn(`[FARM_CARD] swap failed: ${String(error?.code || 'unknown').slice(0, 40)}`);
    }
  };
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  pending.set(number, { timer, run });
}

// The id of the message a command replied with (the only way to tell a later button press on it from this card), or
// null when Discord does not give it.
async function repliedMessageId(interaction) {
  try {
    return (await interaction.fetchReply())?.id ?? null;
  } catch {
    return null;
  }
}

// card: { payload, swap } where swap is null, or { payload, delayMs } for after the GIF has played. mode 'update' answers
// a button or select by changing its message; 'reply' answers a command (an ephemeral reply, or the edit of a deferred one).
async function deliver(interaction, card, mode) {
  if (mode === 'update') {
    await interaction.update({ ...card.payload, attachments: [] });
  } else if (interaction.deferred && !interaction.replied) {
    await interaction.editReply(card.payload);
  } else {
    await replyEphemeral(interaction, card.payload);
  }
  const messageId = mode === 'update' ? interaction.message?.id ?? null : card.swap ? await repliedMessageId(interaction) : null;
  if (!messageId) return;
  const number = claim(messageId);
  if (card.swap) scheduleSwap(interaction, messageId, number, card.swap.payload, card.swap.delayMs + SWAP_MARGIN_MS);
}

// For tests: runs every swap that is waiting now, in order, and waits for them.
async function flushSwaps() {
  const waiting = [...pending.entries()].sort(([a], [b]) => a - b);
  for (const [, entry] of waiting) clearTimeout(entry.timer);
  for (const [, entry] of waiting) await entry.run();
}

function pendingSwapCount() {
  return pending.size;
}

module.exports = { deliver, flushSwaps, pendingSwapCount };

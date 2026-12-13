// Reads of the chain tables that code outside the chains makes. The tables belong to this directory, so the
// statements are written here: the reaction fence proves the move a ✅ reaction is for
// (src/systems/safety/chainReactionFence.js), and the feature platform finds the round to open the fence on when a
// chain is switched on (featurePlatformService.js). Each statement is written out for each chain, so the boundary
// check sees the table names. Every read runs inside the caller's transaction, and this file loads nothing.

const CHAIN_READS = Object.freeze({
  number_chain: Object.freeze({
    entryByMessage: 'SELECT id, session_id, guild_id, channel_id, message_id, user_id FROM number_chain_entries WHERE message_id = ?',
    sessionById: 'SELECT id, guild_id, channel_id, status, revision, created_at FROM number_chain_sessions WHERE id = ?',
    activeInChannel: "SELECT id, channel_id, created_at FROM number_chain_sessions WHERE guild_id = ? AND channel_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
  }),
  word_chain: Object.freeze({
    entryByMessage: 'SELECT id, session_id, guild_id, channel_id, message_id, user_id FROM text_chain_entries WHERE message_id = ?',
    sessionById: 'SELECT id, guild_id, channel_id, status, revision, created_at FROM text_chain_sessions WHERE id = ?',
    activeInChannel: "SELECT id, channel_id, created_at FROM text_chain_sessions WHERE guild_id = ? AND channel_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
  }),
});

// Any key but the word chain reads the number chain, as both callers did before the reads moved here; each of them
// only passes one of the two chains.
function readsOf(featureKey) {
  return featureKey === 'word_chain' ? CHAIN_READS.word_chain : CHAIN_READS.number_chain;
}

// The move posted as this message, or no row.
function readChainEntryByMessageWithApi(api, featureKey, messageId) {
  return api.get(readsOf(featureKey).entryByMessage, [messageId]);
}

// The round with this id, or no row.
function readChainSessionWithApi(api, featureKey, sessionId) {
  return api.get(readsOf(featureKey).sessionById, [sessionId]);
}

// The newest active round in the channel, or no row.
function readActiveChainSessionInChannelWithApi(api, featureKey, guildId, channelId) {
  return api.get(readsOf(featureKey).activeInChannel, [guildId, channelId]);
}

module.exports = {
  readActiveChainSessionInChannelWithApi,
  readChainEntryByMessageWithApi,
  readChainSessionWithApi,
};

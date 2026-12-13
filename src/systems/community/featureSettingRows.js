// The feature settings row ports, kept apart from featurePlatformService.js so that the reaction fence
// (src/systems/safety/chainReactionFence.js) can read the row without loading the platform, which loads the fence.
// featurePlatformService.js exports them under the same names, and the two files own the feature_* tables together.
// This file loads nothing.
//
// Transaction-scoped ports for features that keep state of their own in their settings row (the chains keep the
// reaction authority in config_json) or that schedule work from it (the daily events). They run on the caller's
// api, so the read and the write commit or roll back together with the caller's own rows.

// The stored row as it is, config_json not parsed (a chain reads it with its own parser), or nothing.
function getGuildFeatureSettingRowWithApi(api, guildId, featureKey) {
  return api.get('SELECT * FROM feature_guild_settings WHERE guild_id = ? AND feature_key = ?', [guildId, featureKey]);
}

// Inserts the row or, when it exists, replaces enabled, channel_id, config_json and updated_at; created_at is only
// written by the insert, so an existing row keeps its own.
function upsertGuildFeatureSettingWithApi(api, { guildId, featureKey, enabled, channelId, configJson, createdAt, updatedAt }) {
  api.run(
    `INSERT INTO feature_guild_settings
      (guild_id, feature_key, enabled, channel_id, config_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id, feature_key) DO UPDATE SET
       enabled = excluded.enabled,
       channel_id = excluded.channel_id,
       config_json = excluded.config_json,
       updated_at = excluded.updated_at`,
    [guildId, featureKey, enabled ? 1 : 0, channelId, configJson, createdAt, updatedAt]
  );
}

// The guilds where the feature is enabled with a channel, by guild id; guildId narrows it to one guild.
function listEnabledFeatureChannelsWithApi(api, featureKey, { guildId = null } = {}) {
  return api.all(
    `SELECT guild_id, channel_id, updated_at FROM feature_guild_settings
     WHERE feature_key = ? AND enabled = 1 AND channel_id IS NOT NULL${guildId ? ' AND guild_id = ?' : ''}
     ORDER BY guild_id`,
    guildId ? [featureKey, guildId] : [featureKey]
  );
}

module.exports = {
  getGuildFeatureSettingRowWithApi,
  listEnabledFeatureChannelsWithApi,
  upsertGuildFeatureSettingWithApi,
};

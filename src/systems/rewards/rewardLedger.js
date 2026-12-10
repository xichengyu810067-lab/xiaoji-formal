// The reward ledger: pays a reward at most once and keeps its receipt (reward_grants for the legacy grants,
// reward_grants_v2 for the rest). It was split out of the feature platform in 1.3.7 without changes; the economy,
// work, the solo games, the reward coordinator and the community features load it.
const crypto = require('node:crypto');
const { withCoinDatabase, withCoinTransaction } = require('../economy/storage/coinDatabase');
const { getWalletPlayerWithApi, mutateWalletWithApi } = require('../economy/coinWalletService');
const { ensureGuildEconomyRowWithApi, readGuildEconomyEnabledWithApi } = require('../economy/coinService');
const { featureRewardReason } = require('../economy/transactionReasons');
const { FeaturePlatformError, parseJson, requireText, serializeJson } = require('./featurePlatformError');

const MAX_REWARD_AMOUNT = 9_000_000_000;
const MAX_COIN_VALUE = Number.MAX_SAFE_INTEGER;

function mapGrant(row) {
  if (!row) {
    return null;
  }

  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    sourceType: row.source_type,
    sourceId: row.source_id,
    rewardKind: row.reward_kind,
    amount: Number(row.amount),
    debtOffset: Number(row.debt_offset || 0),
    netAmount: Number(row.net_amount || 0),
    metadata: parseJson(row.metadata, 'reward_grants.metadata'),
    transactionId: row.transaction_id == null ? null : Number(row.transaction_id),
    createdAt: row.created_at,
  };
}

function makeRewardKey({ kind, canonicalSourceId, rewardKind, userId }) {
  const values = [kind, canonicalSourceId, rewardKind, userId];
  return `reward:v1:${crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex')}`;
}

function mapRewardReceiptV2(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    rewardKey: row.reward_key,
    operationId: row.operation_id,
    kind: row.kind,
    canonicalSourceId: row.canonical_source_id,
    rewardKind: row.reward_kind,
    userId: row.user_id,
    sourceGuildId: row.source_guild_id,
    amount: Number(row.amount),
    transactionId: row.transaction_id == null ? null : Number(row.transaction_id),
    legacyGrantId: row.legacy_grant_id == null ? null : Number(row.legacy_grant_id),
    createdAt: row.created_at,
  };
}

function grantRewardOnceV2WithApi(api, input) {
  const kind = requireText(input.kind, 'kind', 80);
  if (!['game', 'work-settlement', 'owner-campaign', 'feature'].includes(kind)) {
    throw new FeaturePlatformError('INVALID_REWARD_KIND', 'Unsupported reward kind.');
  }
  const canonicalSourceId = requireText(input.canonicalSourceId, 'canonicalSourceId', 200);
  const rewardKind = requireText(input.rewardKind, 'rewardKind', 80);
  const userId = requireText(input.userId, 'userId', 80);
  const sourceGuildId = input.sourceGuildId == null ? null : requireText(input.sourceGuildId, 'sourceGuildId', 80);
  const amount = Number(input.amount);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_REWARD_AMOUNT) {
    throw new FeaturePlatformError('INVALID_REWARD_AMOUNT', `amount must be an integer from 1 to ${MAX_REWARD_AMOUNT}.`);
  }
  const rewardKey = makeRewardKey({ kind, canonicalSourceId, rewardKind, userId });
  const operationId = input.operationId == null ? rewardKey : requireText(input.operationId, 'operationId', 200);
  const payloadHash = crypto.createHash('sha256')
    .update(JSON.stringify([kind, canonicalSourceId, rewardKind, userId, amount])).digest('hex');
  const metadataJson = serializeJson(input.metadata || {}, 'metadata');
  const byOperation = api.get('SELECT * FROM reward_grants_v2 WHERE operation_id = ?', [operationId]);
  if (byOperation && byOperation.reward_key !== rewardKey) {
    throw new FeaturePlatformError('OPERATION_CONFLICT', 'Operation ID belongs to another reward.');
  }
  const existing = api.get('SELECT * FROM reward_grants_v2 WHERE reward_key = ?', [rewardKey]);
  if (existing) {
    if (existing.payload_hash !== payloadHash) {
      throw new FeaturePlatformError('REWARD_KEY_CONFLICT', 'Reward key has a different amount or recipient.');
    }
    const player = getWalletPlayerWithApi(api, sourceGuildId || existing.source_guild_id || '__global__', userId);
    return {
      alreadyGranted: true,
      receipt: mapRewardReceiptV2(existing),
      balance: player.balance,
      totalEarned: player.totalEarned,
      grossAmount: Number(existing.amount),
      netAmount: Number(existing.net_amount),
      debtOffset: Number(existing.debt_offset),
    };
  }
  const transactionGuildId = sourceGuildId || '__global__';
  if (sourceGuildId && kind !== 'work-settlement') {
    const timestamp = new Date().toISOString();
    ensureGuildEconomyRowWithApi(api, sourceGuildId, timestamp);
    if (Number(readGuildEconomyEnabledWithApi(api, sourceGuildId)) !== 1) {
      throw new FeaturePlatformError('COIN_DISABLED', 'The source guild coin system is disabled.');
    }
  }
  const current = getWalletPlayerWithApi(api, transactionGuildId, userId);
  if (!Number.isSafeInteger(current.totalEarned + amount)) {
    throw new FeaturePlatformError('REWARD_TOTAL_EARNED_LIMIT', 'The reward would exceed the supported total earned limit.');
  }
  const timestamp = new Date().toISOString();
  const mutation = mutateWalletWithApi(api, {
    guildId: transactionGuildId,
    userId,
    type: 'system_reward',
    balanceDelta: amount,
    totalEarnedDelta: amount,
    operatorId: input.actorUserId || null,
    reason: `${kind}:${rewardKind}`,
    metadata: { rewardKey, canonicalSourceId, ...input.metadata },
    createdAt: timestamp,
  });
  api.run(
    `INSERT INTO reward_grants_v2
      (reward_key, operation_id, kind, canonical_source_id, reward_kind, user_id,
       source_guild_id, amount, payload_hash, metadata_json, debt_offset, net_amount,
       transaction_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [rewardKey, operationId, kind, canonicalSourceId, rewardKind, userId,
      sourceGuildId, amount, payloadHash, metadataJson, mutation.debtOffset,
      mutation.netAmount, mutation.transactionId, timestamp]
  );
  const receipt = mapRewardReceiptV2(api.get('SELECT * FROM reward_grants_v2 WHERE reward_key = ?', [rewardKey]));
  return {
    alreadyGranted: false,
    receipt,
    balance: mutation.after.balance,
    totalEarned: mutation.after.totalEarned,
    grossAmount: amount,
    netAmount: mutation.netAmount,
    debtOffset: mutation.debtOffset,
  };
}

async function grantRewardOnceV2(input) {
  return withCoinTransaction((api) => grantRewardOnceV2WithApi(api, input));
}

async function getRewardReceiptV2({ rewardKey = null, operationId = null } = {}) {
  if (!rewardKey && !operationId) throw new FeaturePlatformError('INVALID_ARGUMENT', 'rewardKey or operationId is required.');
  return withCoinDatabase((api) => mapRewardReceiptV2(api.get(
    rewardKey ? 'SELECT * FROM reward_grants_v2 WHERE reward_key = ?' : 'SELECT * FROM reward_grants_v2 WHERE operation_id = ?',
    [rewardKey || operationId]
  )));
}

// Reward ledger transaction ports for other systems. Each one runs on
// the api of the caller's withCoinDatabase or withCoinTransaction and never opens, commits
// or rolls back a transaction. Read ports return stored rows unchanged (snake_case
// columns; null when there is no row) so each caller keeps its own rules. The SQL text was
// moved here unchanged from coinCampaignService and soloSessionService.

function getRewardReceiptByKeyWithApi(api, rewardKey) {
  return api.get('SELECT * FROM reward_grants_v2 WHERE reward_key = ?', [rewardKey]);
}

// Only the debt split of one receipt: { debt_offset, net_amount } or null.
function getRewardReceiptDebtSplitByKeyWithApi(api, rewardKey) {
  return api.get('SELECT debt_offset, net_amount FROM reward_grants_v2 WHERE reward_key = ?', [rewardKey]);
}

// Records the receipt of an owner-campaign payment that was made before the ledger knew
// about it (an imported history record); nothing is paid. The statement fixes the kind to
// 'owner-campaign' and the reward kind to 'campaign', and the reward key is also the
// operation id. The caller supplies every value, including the time.
function importOwnerCampaignReceiptWithApi(api, receipt) {
  api.run(`INSERT INTO reward_grants_v2
        (reward_key, operation_id, kind, canonical_source_id, reward_kind, user_id,
         source_guild_id, amount, payload_hash, metadata_json, debt_offset, net_amount,
         transaction_id, created_at)
        VALUES (?, ?, 'owner-campaign', ?, 'campaign', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [receipt.rewardKey, receipt.rewardKey, receipt.canonicalSourceId, receipt.userId, receipt.sourceGuildId,
    receipt.amount, receipt.payloadHash, receipt.metadataJson, receipt.debtOffset, receipt.netAmount,
    receipt.transactionId, receipt.createdAt]);
}

// Owner-campaign receipts, found by campaign and recipient.
function getOwnerCampaignReceiptWithApi(api, campaignId, userId) {
  return api.get(`SELECT * FROM reward_grants_v2 WHERE kind = 'owner-campaign'
        AND canonical_source_id = ? AND reward_kind = 'campaign' AND user_id = ?`,
  [campaignId, userId]);
}

// Only the payment link of the receipt: { transaction_id, metadata_json } or null.
function getOwnerCampaignReceiptTransactionWithApi(api, campaignId, userId) {
  return api.get(`SELECT transaction_id, metadata_json FROM reward_grants_v2
      WHERE kind = 'owner-campaign' AND canonical_source_id = ?
        AND reward_kind = 'campaign' AND user_id = ?`, [campaignId, userId]);
}

// Answers only whether the receipt exists (true or false).
function hasOwnerCampaignReceiptWithApi(api, campaignId, userId) {
  return Boolean(api.get(`SELECT 1 FROM reward_grants_v2 WHERE kind = 'owner-campaign'
        AND canonical_source_id = ? AND reward_kind = 'campaign' AND user_id = ?`,
  [campaignId, userId]));
}

// Every receipt of one campaign as [{ user_id, amount }]. Campaign preview and apply used
// this same statement with different line breaks; both now share this one text.
function listOwnerCampaignReceiptAmountsWithApi(api, campaignId) {
  return api.all(`SELECT user_id, amount FROM reward_grants_v2
      WHERE kind = 'owner-campaign' AND canonical_source_id = ? AND reward_kind = 'campaign'`,
  [campaignId]);
}

// Legacy (v1) reward grants of one user, oldest first.
function listLegacyRewardGrantsByUserWithApi(api, userId) {
  return api.all('SELECT * FROM reward_grants WHERE user_id = ? ORDER BY id', [userId]);
}

async function grantRewardOnce(guildId, userId, sourceType, sourceId, rewardKind, amount, metadata = {}) {
  const normalizedGuildId = requireText(guildId, 'guildId', 80);
  const normalizedUserId = requireText(userId, 'userId', 80);
  const normalizedSourceType = requireText(sourceType, 'sourceType', 80);
  const normalizedSourceId = requireText(sourceId, 'sourceId', 160);
  const normalizedRewardKind = requireText(rewardKind, 'rewardKind', 80);

  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_REWARD_AMOUNT) {
    throw new FeaturePlatformError('INVALID_REWARD_AMOUNT', `amount must be an integer from 1 to ${MAX_REWARD_AMOUNT}.`);
  }

  const metadataJson = serializeJson(metadata, 'metadata');

  return withCoinTransaction((api) => {
    const timestamp = new Date().toISOString();
    const existingGrant = api.get(
      `SELECT * FROM reward_grants
       WHERE guild_id = ? AND user_id = ? AND source_type = ? AND source_id = ? AND reward_kind = ?`,
      [normalizedGuildId, normalizedUserId, normalizedSourceType, normalizedSourceId, normalizedRewardKind]
    );

    if (existingGrant) {
      const player = getWalletPlayerWithApi(api, normalizedGuildId, normalizedUserId);
      return {
        alreadyGranted: true,
        grant: mapGrant(existingGrant),
        balance: player == null ? null : player.balance,
        totalEarned: player == null ? null : player.totalEarned,
      };
    }

    ensureGuildEconomyRowWithApi(api, normalizedGuildId, timestamp);

    if (Number(readGuildEconomyEnabledWithApi(api, normalizedGuildId)) !== 1) {
      throw new FeaturePlatformError('COIN_DISABLED', 'The guild coin system is disabled.');
    }

    const currentPlayer = getWalletPlayerWithApi(api, normalizedGuildId, normalizedUserId);
    if (!Number.isSafeInteger(currentPlayer.balance + amount) || currentPlayer.balance + amount > MAX_COIN_VALUE) {
      throw new FeaturePlatformError('REWARD_BALANCE_LIMIT', 'The reward would exceed the supported coin balance limit.');
    }
    if (!Number.isSafeInteger(currentPlayer.totalEarned + amount) || currentPlayer.totalEarned + amount > MAX_COIN_VALUE) {
      throw new FeaturePlatformError('REWARD_TOTAL_EARNED_LIMIT', 'The reward would exceed the supported total earned limit.');
    }

    api.run(
      `INSERT INTO reward_grants
        (guild_id, user_id, source_type, source_id, reward_kind, amount, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id, user_id, source_type, source_id, reward_kind) DO NOTHING`,
      [
        normalizedGuildId,
        normalizedUserId,
        normalizedSourceType,
        normalizedSourceId,
        normalizedRewardKind,
        amount,
        metadataJson,
        timestamp,
      ]
    );

    const inserted = Number(api.get('SELECT changes() AS count')?.count || 0) === 1;
    const grant = api.get(
      `SELECT * FROM reward_grants
       WHERE guild_id = ? AND user_id = ? AND source_type = ? AND source_id = ? AND reward_kind = ?`,
      [normalizedGuildId, normalizedUserId, normalizedSourceType, normalizedSourceId, normalizedRewardKind]
    );

    if (!inserted) {
      const player = getWalletPlayerWithApi(api, normalizedGuildId, normalizedUserId);
      return {
        alreadyGranted: true,
        grant: mapGrant(grant),
        balance: player == null ? null : player.balance,
        totalEarned: player == null ? null : player.totalEarned,
      };
    }

    const mutation = mutateWalletWithApi(api, {
      guildId: normalizedGuildId,
      userId: normalizedUserId,
      type: 'system_reward',
      balanceDelta: amount,
      totalEarnedDelta: amount,
      operatorId: null,
      reason: featureRewardReason(normalizedRewardKind),
      metadata: {
        rewardGrantId: Number(grant.id),
        sourceType: normalizedSourceType,
        sourceId: normalizedSourceId,
        rewardKind: normalizedRewardKind,
        metadata,
      },
      createdAt: timestamp,
    });
    const transactionId = mutation.transactionId;
    api.run('UPDATE reward_grants SET transaction_id = ? WHERE id = ?', [transactionId, grant.id]);

    return {
      alreadyGranted: false,
      grant: mapGrant({ ...grant, transaction_id: transactionId }),
      balance: mutation.after.balance,
      totalEarned: mutation.after.totalEarned,
    };
  });
}

module.exports = {
  grantRewardOnce,
  grantRewardOnceV2,
  grantRewardOnceV2WithApi,
  getRewardReceiptV2,
  getRewardReceiptByKeyWithApi,
  getRewardReceiptDebtSplitByKeyWithApi,
  importOwnerCampaignReceiptWithApi,
  getOwnerCampaignReceiptWithApi,
  getOwnerCampaignReceiptTransactionWithApi,
  hasOwnerCampaignReceiptWithApi,
  listOwnerCampaignReceiptAmountsWithApi,
  listLegacyRewardGrantsByUserWithApi,
  makeRewardKey,
};

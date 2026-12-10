const { createRewardCoordinator } = require('./rewardCoordinator');
const { grantRewardOnceV2, getRewardReceiptV2, grantRewardOnceV2WithApi } = require('../systems/rewards/rewardLedger');

function createRuntimeRewardCoordinator() {
  return createRewardCoordinator({ grantRewardOnceV2, getRewardReceiptV2, grantRewardOnceV2WithApi });
}

module.exports = { createRuntimeRewardCoordinator };

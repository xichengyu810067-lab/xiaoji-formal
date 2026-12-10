// The error class and the input checks that the feature platform (src/systems/community/featurePlatformService.js) and the
// reward ledger (rewardLedger.js) share. The ledger was split out of the feature platform in 1.3.7 and still throws
// FeaturePlatformError, so callers see the same error name, codes and messages as before the split.

class FeaturePlatformError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'FeaturePlatformError';
    this.code = code;
    this.details = details;
  }
}

function requireText(value, fieldName, maxLength = 200) {
  const normalized = String(value || '').trim();

  if (!normalized || normalized.length > maxLength) {
    throw new FeaturePlatformError('INVALID_ARGUMENT', `${fieldName} is required and must be at most ${maxLength} characters.`);
  }

  return normalized;
}

function serializeJson(value, fieldName) {
  try {
    return JSON.stringify(value ?? {});
  } catch (error) {
    throw new FeaturePlatformError('INVALID_JSON', `${fieldName} must be JSON serializable.`, error);
  }
}

function parseJson(value, fieldName) {
  try {
    return JSON.parse(value || '{}');
  } catch (error) {
    throw new FeaturePlatformError('CORRUPT_DATA', `${fieldName} contains invalid JSON.`, error);
  }
}

module.exports = {
  FeaturePlatformError,
  parseJson,
  requireText,
  serializeJson,
};

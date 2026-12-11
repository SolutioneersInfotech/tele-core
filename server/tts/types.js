class TtsProviderError extends Error {
  constructor(status, code, message, { retryable = false, partialAudioDelivered = false, provider } = {}) {
    super(message);
    this.name = 'TtsProviderError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.partialAudioDelivered = partialAudioDelivered;
    this.provider = provider || null;
  }
}

const DEFAULT_LANGUAGE_CODE = 'en-IN';
const DEFAULT_CODEC = 'mp3';

module.exports = {
  TtsProviderError,
  DEFAULT_LANGUAGE_CODE,
  DEFAULT_CODEC,
};

const { TtsProviderError, DEFAULT_LANGUAGE_CODE, DEFAULT_CODEC } = require('./types');

function createMockTtsProvider(options = {}) {
  const name = options.name || 'mock';
  const usage = { totalRequests: 0, totalCharacters: 0, totalBytes: 0, failures: 0 };
  let failCount = options.failCount || 0;

  async function synthesize(request) {
    if (options.alwaysFail || failCount > 0) {
      if (failCount > 0) failCount -= 1;
      usage.failures += 1;
      throw new TtsProviderError(
        options.failStatus || 503,
        options.failCode || 'mock_tts_failure',
        options.failMessage || `Simulated failure from ${name}`,
        { retryable: options.retryable !== false, provider: name },
      );
    }

    const text = String(request.text || '');
    const languageCode = request.languageCode || DEFAULT_LANGUAGE_CODE;
    const voiceId = request.voiceId || `${name}-voice`;
    const payload = Buffer.from(`MOCK_AUDIO:${name}:${languageCode}:${voiceId}:${text}`, 'utf8');

    usage.totalRequests += 1;
    usage.totalCharacters += text.length;
    usage.totalBytes += payload.length;

    return {
      audioBuffer: payload,
      contentType: 'audio/mpeg',
      codec: request.audioFormat || DEFAULT_CODEC,
      sampleRateHz: 24000,
      characterCount: text.length,
      provider: name,
      voiceId,
      modelTier: request.modelTier || 'mock-v1',
      cached: false,
      latencyMs: options.simulatedLatencyMs || 1,
    };
  }

  async function* synthesizeStream(request) {
    const text = String(request.text || '');
    const chunk1 = Buffer.from(`CHUNK1:${name}:${text.slice(0, 8)}`, 'utf8');
    yield { chunk: chunk1, sequence: 0, isFinal: false, codec: DEFAULT_CODEC, contentType: 'audio/mpeg' };

    if (options.failAfterPartialAudio) {
      usage.failures += 1;
      throw new TtsProviderError(503, 'partial_stream_interrupted', 'Simulated mid-stream failure', {
        retryable: true,
        partialAudioDelivered: true,
        provider: name,
      });
    }

    const chunk2 = Buffer.from(`CHUNK2:${name}:${text.slice(8)}`, 'utf8');
    usage.totalRequests += 1;
    usage.totalCharacters += text.length;
    usage.totalBytes += chunk1.length + chunk2.length;
    yield { chunk: chunk2, sequence: 1, isFinal: true, codec: DEFAULT_CODEC, contentType: 'audio/mpeg' };
  }

  async function listVoices() {
    return [
      {
        id: `${name}-voice`,
        name: `Mock ${name} Voice`,
        languageCodes: ['en-IN', 'hi-IN'],
        gender: 'FEMALE',
        modelTier: 'mock-v1',
        supportsSsml: true,
        supportsStreaming: true,
        provider: name,
      },
    ];
  }

  function getCapabilities() {
    return {
      provider: name,
      supportedLanguages: ['en-IN', 'hi-IN', 'hinglish'],
      supportedCodecs: ['mp3', 'wav'],
      modelTiers: ['mock-v1'],
      supportsSsml: true,
      supportsStreaming: true,
    };
  }

  function getUsage() {
    return { ...usage };
  }

  return {
    name,
    synthesize,
    synthesizeStream,
    listVoices,
    getCapabilities,
    getUsage,
  };
}

module.exports = {
  createMockTtsProvider,
};

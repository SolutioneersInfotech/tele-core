const { TtsProviderError, DEFAULT_CODEC } = require('./types');

function createElevenLabsTtsProvider(options = {}) {
  const name = 'elevenlabs';
  const fetchImpl = options.fetchImpl || fetch;
  const usage = { totalRequests: 0, totalCharacters: 0, totalBytes: 0, failures: 0 };

  function isEnabled() {
    if (options.enabled !== undefined) return Boolean(options.enabled);
    return process.env.ELEVENLABS_ENABLED === 'true';
  }

  async function synthesize(request) {
    const start = Date.now();
    if (!isEnabled()) {
      throw new TtsProviderError(400, 'elevenlabs_disabled', 'ElevenLabs TTS is disabled (set ELEVENLABS_ENABLED=true to enable).', {
        retryable: false,
        provider: name,
      });
    }

    const apiKey = options.apiKey || process.env.ELEVENLABS_API_KEY;
    const voiceId = request.voiceId || options.voiceId || process.env.ELEVENLABS_VOICE_ID;
    if (!apiKey || !voiceId) {
      throw new TtsProviderError(503, 'elevenlabs_unconfigured', 'ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are required.', {
        retryable: false,
        provider: name,
      });
    }

    const text = String(request.text || '');
    const characterCount = text.length;

    try {
      const response = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: request.modelTier || 'eleven_multilingual_v2',
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
          },
        }),
      });

      if (!response.ok) {
        throw new TtsProviderError(
          response.status >= 500 ? 502 : response.status,
          'elevenlabs_http_error',
          `ElevenLabs TTS failed with HTTP ${response.status}`,
          { retryable: response.status >= 500 || response.status === 429, provider: name },
        );
      }

      const audioBuffer = Buffer.from(await response.arrayBuffer());
      usage.totalRequests += 1;
      usage.totalCharacters += characterCount;
      usage.totalBytes += audioBuffer.length;

      return {
        audioBuffer,
        contentType: 'audio/mpeg',
        codec: DEFAULT_CODEC,
        sampleRateHz: 44100,
        characterCount,
        provider: name,
        voiceId,
        modelTier: request.modelTier || 'eleven_multilingual_v2',
        cached: false,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      usage.failures += 1;
      if (err instanceof TtsProviderError) throw err;
      throw new TtsProviderError(503, 'elevenlabs_network_error', err?.message || 'ElevenLabs TTS failed', {
        retryable: true,
        provider: name,
      });
    }
  }

  async function listVoices() {
    const voiceId = options.voiceId || process.env.ELEVENLABS_VOICE_ID;
    if (!isEnabled() || !voiceId) return [];
    return [
      {
        id: voiceId,
        name: 'Configured ElevenLabs Voice',
        languageCodes: ['en-US', 'en-IN', 'hi-IN'],
        gender: 'UNKNOWN',
        modelTier: 'eleven_multilingual_v2',
        supportsSsml: false,
        supportsStreaming: false,
        provider: name,
      },
    ];
  }

  function getCapabilities() {
    return {
      provider: name,
      enabled: isEnabled(),
      supportedLanguages: ['en-US', 'en-IN', 'hi-IN'],
      supportedCodecs: ['mp3'],
      modelTiers: ['eleven_multilingual_v2'],
      supportsSsml: false,
      supportsStreaming: false,
    };
  }

  function getUsage() {
    return { ...usage };
  }

  return {
    name,
    synthesize,
    listVoices,
    getCapabilities,
    getUsage,
  };
}

module.exports = {
  createElevenLabsTtsProvider,
};

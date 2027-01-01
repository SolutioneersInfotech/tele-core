const { TtsProviderError, DEFAULT_LANGUAGE_CODE, DEFAULT_CODEC } = require('./types');

const GOOGLE_VOICES = {
  'en-IN': {
    wavenet: { name: 'en-IN-Wavenet-C', ssmlGender: 'FEMALE', supportsSsml: true, supportsStreaming: false },
    neural2: { name: 'en-IN-Neural2-A', ssmlGender: 'FEMALE', supportsSsml: true, supportsStreaming: false },
    'chirp3-hd': { name: 'en-IN-Chirp3-HD-Aoede', ssmlGender: 'FEMALE', supportsSsml: false, supportsStreaming: true },
  },
  'hi-IN': {
    wavenet: { name: 'hi-IN-Wavenet-A', ssmlGender: 'FEMALE', supportsSsml: true, supportsStreaming: false },
    neural2: { name: 'hi-IN-Neural2-A', ssmlGender: 'FEMALE', supportsSsml: true, supportsStreaming: false },
    'chirp3-hd': { name: 'hi-IN-Chirp3-HD-Aoede', ssmlGender: 'FEMALE', supportsSsml: false, supportsStreaming: true },
  },
  'en-US': {
    wavenet: { name: 'en-US-Wavenet-F', ssmlGender: 'FEMALE', supportsSsml: true, supportsStreaming: false },
    neural2: { name: 'en-US-Neural2-F', ssmlGender: 'FEMALE', supportsSsml: true, supportsStreaming: false },
    'chirp3-hd': { name: 'en-US-Chirp3-HD-Aoede', ssmlGender: 'FEMALE', supportsSsml: false, supportsStreaming: true },
  },
};

function stripSsml(input) {
  return String(input || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function wrapWithSSML(text) {
  const sentences = String(text || '')
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => `${s}. <break time="500ms"/>`)
    .join(' ');
  return `<speak><prosody rate="medium">${sentences || String(text || '')}</prosody></speak>`;
}

function createGoogleTtsProvider(options = {}) {
  const name = 'google';
  const defaultLanguage = options.defaultLanguage || process.env.TTS_DEFAULT_LANGUAGE || DEFAULT_LANGUAGE_CODE;
  const defaultTier = options.defaultTier || process.env.GOOGLE_TTS_MODEL_TIER || 'wavenet';
  let client = options.client || null;
  const usage = { totalRequests: 0, totalCharacters: 0, totalBytes: 0, failures: 0 };

  function getClient() {
    if (client) return client;
    const raw = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
    if (!raw) {
      throw new TtsProviderError(503, 'google_tts_unconfigured', 'GOOGLE_APPLICATION_CREDENTIALS_JSON is not configured.', {
        provider: name,
      });
    }
    const textToSpeech = require('@google-cloud/text-to-speech');
    const credentials = JSON.parse(raw);
    client = new textToSpeech.TextToSpeechClient({ credentials });
    return client;
  }

  function resolveVoice(languageCode, modelTier, voiceId) {
    const langVoices = GOOGLE_VOICES[languageCode] || GOOGLE_VOICES[DEFAULT_LANGUAGE_CODE];
    const tierConfig = langVoices[modelTier] || langVoices.wavenet;
    const resolvedTier = langVoices[modelTier] ? modelTier : 'wavenet';
    return {
      voiceName: voiceId || tierConfig.name,
      ssmlGender: tierConfig.ssmlGender,
      modelTier: resolvedTier,
      supportsSsml: resolvedTier !== 'chirp3-hd',
      supportsStreaming: resolvedTier === 'chirp3-hd',
    };
  }

  async function synthesize(request) {
    const start = Date.now();
    const languageCode = request.languageCode || defaultLanguage;
    const tier = request.modelTier || defaultTier;
    const codec = request.audioFormat || DEFAULT_CODEC;
    const resolved = resolveVoice(languageCode, tier, request.voiceId);
    const plainText = stripSsml(request.text);
    const characterCount = plainText.length;

    const input = resolved.supportsSsml
      ? { ssml: request.ssml || wrapWithSSML(plainText) }
      : { text: plainText };

    const audioEncoding = codec === 'wav' || codec === 'linear16' ? 'LINEAR16' : 'MP3';

    try {
      const [response] = await getClient().synthesizeSpeech({
        input,
        voice: {
          languageCode,
          name: resolved.voiceName,
          ssmlGender: resolved.ssmlGender,
        },
        audioConfig: {
          audioEncoding,
          ...(audioEncoding==='LINEAR16' && request.sampleRateHertz===8000 ? {sampleRateHertz:8000} : {}),
          speakingRate: request.speakingRate ?? 0.95,
          pitch: request.pitch ?? 0.0,
        },
      });

      const audioBuffer = Buffer.isBuffer(response.audioContent)
        ? response.audioContent
        : Buffer.from(response.audioContent || '');

      usage.totalRequests += 1;
      usage.totalCharacters += characterCount;
      usage.totalBytes += audioBuffer.length;

      return {
        audioBuffer,
        contentType: audioEncoding === 'LINEAR16' ? 'audio/wav' : 'audio/mpeg',
        codec,
        sampleRateHz: audioEncoding === 'LINEAR16' && request.sampleRateHertz===8000 ? 8000 : 24000,
        characterCount,
        provider: name,
        voiceId: resolved.voiceName,
        modelTier: resolved.modelTier,
        cached: false,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      usage.failures += 1;
      if (err instanceof TtsProviderError) throw err;
      const status = typeof err?.code === 'number' && err.code >= 400 ? 502 : 503;
      throw new TtsProviderError(status, 'google_tts_failed', err?.message || 'Google TTS synthesis failed', {
        retryable: true,
        provider: name,
      });
    }
  }

  async function* synthesizeStream(request) {
    const tier = request.modelTier || defaultTier;
    if (tier !== 'chirp3-hd') {
      const full = await synthesize(request);
      yield { chunk: full.audioBuffer, sequence: 0, isFinal: true, codec: full.codec, contentType: full.contentType };
      return;
    }

    const full = await synthesize(request);
    const chunkSize = 4096;
    let seq = 0;
    for (let offset = 0; offset < full.audioBuffer.length; offset += chunkSize) {
      const isFinal = offset + chunkSize >= full.audioBuffer.length;
      yield {
        chunk: full.audioBuffer.subarray(offset, offset + chunkSize),
        sequence: seq++,
        isFinal,
        codec: full.codec,
        contentType: full.contentType,
      };
    }
  }

  async function listVoices(filter = {}) {
    const results = [];
    for (const [lang, tiers] of Object.entries(GOOGLE_VOICES)) {
      if (filter.languageCode && filter.languageCode !== lang) continue;
      for (const [tier, info] of Object.entries(tiers)) {
        if (filter.modelTier && filter.modelTier !== tier) continue;
        results.push({
          id: info.name,
          name: info.name,
          languageCodes: [lang],
          gender: info.ssmlGender,
          modelTier: tier,
          supportsSsml: info.supportsSsml,
          supportsStreaming: info.supportsStreaming,
          provider: name,
        });
      }
    }
    return results;
  }

  function getCapabilities() {
    return {
      provider: name,
      supportedLanguages: Object.keys(GOOGLE_VOICES),
      supportedCodecs: ['mp3', 'wav', 'linear16'],
      modelTiers: ['wavenet', 'neural2', 'chirp3-hd'],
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
  createGoogleTtsProvider,
  GOOGLE_VOICES,
  stripSsml,
  wrapWithSSML,
};

const WebSocket = require('ws');
const { TtsProviderError, DEFAULT_LANGUAGE_CODE, DEFAULT_CODEC } = require('./types');

const SARVAM_SPEAKERS = [
  { id: 'anushka', name: 'Anushka', gender: 'FEMALE', languages: ['en-IN', 'hi-IN'] },
  { id: 'manisha', name: 'Manisha', gender: 'FEMALE', languages: ['en-IN', 'hi-IN'] },
  { id: 'vidya', name: 'Vidya', gender: 'FEMALE', languages: ['en-IN', 'hi-IN'] },
  { id: 'arya', name: 'Arya', gender: 'FEMALE', languages: ['en-IN', 'hi-IN'] },
  { id: 'abhilash', name: 'Abhilash', gender: 'MALE', languages: ['en-IN', 'hi-IN'] },
  { id: 'karun', name: 'Karun', gender: 'MALE', languages: ['en-IN', 'hi-IN'] },
  { id: 'hitesh', name: 'Hitesh', gender: 'MALE', languages: ['en-IN', 'hi-IN'] },
];

const LANGUAGE_ALIASES = {
  'en-IN': 'en-IN',
  'hi-IN': 'hi-IN',
  hinglish: 'hi-IN',
  'hi-Latn': 'hi-IN',
};

function createSarvamTtsProvider(options = {}) {
  const name = 'sarvam';
  const restUrl = options.restUrl || process.env.SARVAM_TTS_REST_URL || 'https://api.sarvam.ai/text-to-speech';
  const wsUrl = options.wsUrl || process.env.SARVAM_TTS_WS_URL || 'wss://api.sarvam.ai/text-to-speech/ws';
  const model = options.model || process.env.SARVAM_TTS_MODEL || 'bulbul:v4-flash';
  const defaultSpeaker = options.defaultSpeaker || process.env.SARVAM_DEFAULT_SPEAKER || 'anushka';
  const fetchImpl = options.fetchImpl || fetch;
  const usage = { totalRequests: 0, totalCharacters: 0, totalBytes: 0, failures: 0 };

  function getApiKey() {
    const key = options.apiKey || process.env.SARVAM_API_KEY;
    if (!key) {
      throw new TtsProviderError(503, 'sarvam_tts_unconfigured', 'SARVAM_API_KEY is not configured.', {
        provider: name,
      });
    }
    return key;
  }

  function resolveLanguage(lang) {
    return LANGUAGE_ALIASES[lang] || lang || DEFAULT_LANGUAGE_CODE;
  }

  async function synthesize(request) {
    const start = Date.now();
    const apiKey = getApiKey();
    const targetLanguageCode = resolveLanguage(request.languageCode || DEFAULT_LANGUAGE_CODE);
    const speaker = request.voiceId || defaultSpeaker;
    const codec = request.audioFormat || DEFAULT_CODEC;
    const text = String(request.text || '').trim();
    const characterCount = text.length;

    try {
      const response = await fetchImpl(restUrl, {
        method: 'POST',
        headers: {
          'api-subscription-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          inputs: [text],
          target_language_code: targetLanguageCode,
          speaker,
          model,
          speech_sample_rate: 22050,
          enable_preprocessing: true,
          output_audio_codec: codec === 'wav' ? 'wav' : 'mp3',
        }),
      });

      if (!response.ok) {
        const retryable = response.status >= 500 || response.status === 429;
        throw new TtsProviderError(
          response.status >= 500 ? 502 : response.status,
          'sarvam_tts_http_error',
          `Sarvam TTS failed with HTTP ${response.status}`,
          { retryable, provider: name },
        );
      }

      const data = await response.json();
      const base64Audio = Array.isArray(data.audios) ? data.audios[0] : data.audio;
      if (!base64Audio || typeof base64Audio !== 'string') {
        throw new TtsProviderError(502, 'sarvam_tts_invalid_response', 'Sarvam TTS response missing audio payload', {
          retryable: true,
          provider: name,
        });
      }

      const audioBuffer = Buffer.from(base64Audio, 'base64');
      usage.totalRequests += 1;
      usage.totalCharacters += characterCount;
      usage.totalBytes += audioBuffer.length;

      return {
        audioBuffer,
        contentType: codec === 'wav' ? 'audio/wav' : 'audio/mpeg',
        codec,
        sampleRateHz: 22050,
        characterCount,
        provider: name,
        voiceId: speaker,
        modelTier: model,
        cached: false,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      usage.failures += 1;
      if (err instanceof TtsProviderError) throw err;
      throw new TtsProviderError(503, 'sarvam_tts_network_error', err?.message || 'Sarvam TTS request failed', {
        retryable: true,
        provider: name,
      });
    }
  }

  async function* synthesizeStream(request) {
    const apiKey = getApiKey();
    const targetLanguageCode = resolveLanguage(request.languageCode || DEFAULT_LANGUAGE_CODE);
    const speaker = request.voiceId || defaultSpeaker;
    const codec = request.audioFormat || DEFAULT_CODEC;
    const text = String(request.text || '').trim();
    const fullWsUrl = `${wsUrl}?model=${encodeURIComponent(model)}&send_completion_event=true`;

    const ws = new WebSocket(fullWsUrl, {
      headers: {
        'api-subscription-key': apiKey,
      },
    });

    const queue = [];
    let done = false;
    let streamErr = null;
    let notify = null;
    let partialAudioDelivered = false;

    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'config',
          data: {
            target_language_code: targetLanguageCode,
            speaker,
            output_audio_codec: codec === 'wav' ? 'wav' : 'mp3',
            speech_sample_rate: '22050',
          },
        }),
      );
      ws.send(JSON.stringify({ type: 'text', data: { text } }));
      ws.send(JSON.stringify({ type: 'flush' }));
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'audio' && msg.data?.audio) {
          queue.push(Buffer.from(msg.data.audio, 'base64'));
          wake();
        } else if (msg.type === 'event' && msg.data?.event_type === 'final') {
          done = true;
          ws.close();
          wake();
        } else if (msg.type === 'error') {
          streamErr = new TtsProviderError(502, 'sarvam_ws_error', msg.data?.message || 'Sarvam WS error', {
            retryable: !partialAudioDelivered,
            partialAudioDelivered,
            provider: name,
          });
          done = true;
          ws.close();
          wake();
        }
      } catch {
        // ignore non-JSON frames
      }
    });

    ws.on('error', (err) => {
      streamErr = new TtsProviderError(503, 'sarvam_ws_network_error', err.message, {
        retryable: !partialAudioDelivered,
        partialAudioDelivered,
        provider: name,
      });
      done = true;
      wake();
    });

    ws.on('close', () => {
      done = true;
      wake();
    });

    let seq = 0;
    while (!done || queue.length > 0) {
      if (queue.length > 0) {
        const chunk = queue.shift();
        partialAudioDelivered = true;
        yield {
          chunk,
          sequence: seq++,
          isFinal: false,
          codec,
          contentType: codec === 'wav' ? 'audio/wav' : 'audio/mpeg',
        };
      } else if (!done) {
        await new Promise((resolve) => {
          notify = resolve;
        });
      }
    }

    if (streamErr) {
      usage.failures += 1;
      throw streamErr;
    }

    usage.totalRequests += 1;
    usage.totalCharacters += text.length;
  }

  async function listVoices(filter = {}) {
    return SARVAM_SPEAKERS.filter((s) => !filter.languageCode || s.languages.includes(resolveLanguage(filter.languageCode))).map(
      (s) => ({
        id: s.id,
        name: s.name,
        languageCodes: s.languages,
        gender: s.gender,
        modelTier: model,
        supportsSsml: false,
        supportsStreaming: true,
        provider: name,
      }),
    );
  }

  function getCapabilities() {
    return {
      provider: name,
      supportedLanguages: ['en-IN', 'hi-IN', 'hinglish'],
      supportedCodecs: ['mp3', 'wav'],
      modelTiers: [model],
      supportsSsml: false,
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
  createSarvamTtsProvider,
  SARVAM_SPEAKERS,
};

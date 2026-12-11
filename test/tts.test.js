const test = require('node:test');
const assert = require('node:assert/strict');

const { createGoogleTtsProvider } = require('../server/tts/googleProvider');
const { createSarvamTtsProvider } = require('../server/tts/sarvamProvider');
const { createElevenLabsTtsProvider } = require('../server/tts/elevenlabsProvider');
const { createMockTtsProvider } = require('../server/tts/mockProvider');
const { createTtsService } = require('../server/tts/ttsService');
const { createTtsCache } = require('../server/tts/cache');
const { TtsProviderError } = require('../server/tts/types');

test('GoogleTtsProvider supports WaveNet, Neural2, and Chirp 3 HD with model-specific SSML handling', async () => {
  const capturedRequests = [];
  const fakeClient = {
    synthesizeSpeech: async (req) => {
      capturedRequests.push(req);
      return [{ audioContent: Buffer.from(`google-${req.voice.name}`) }];
    },
  };

  const google = createGoogleTtsProvider({ client: fakeClient });

  const wavenetRes = await google.synthesize({ text: 'Hello <break time="200ms"/> candidate.', modelTier: 'wavenet' });
  assert.equal(wavenetRes.provider, 'google');
  assert.equal(wavenetRes.voiceId, 'en-IN-Wavenet-C');
  assert.equal(wavenetRes.modelTier, 'wavenet');
  assert.ok(capturedRequests[0].input.ssml, 'WaveNet should send SSML input');

  const neuralRes = await google.synthesize({ text: 'Welcome to interview.', modelTier: 'neural2' });
  assert.equal(neuralRes.voiceId, 'en-IN-Neural2-A');
  assert.equal(neuralRes.modelTier, 'neural2');
  assert.ok(capturedRequests[1].input.ssml, 'Neural2 should send SSML input');

  const chirpRes = await google.synthesize({ text: '<b>Hello</b> candidate.', modelTier: 'chirp3-hd' });
  assert.equal(chirpRes.voiceId, 'en-IN-Chirp3-HD-Aoede');
  assert.equal(chirpRes.modelTier, 'chirp3-hd');
  assert.equal(capturedRequests[2].input.ssml, undefined, 'Chirp 3 HD must not send SSML');
  assert.equal(capturedRequests[2].input.text, 'Hello candidate.');

  const voices = await google.listVoices({ languageCode: 'en-IN' });
  assert.equal(voices.length, 3);
});

test('SarvamTtsProvider supports en-IN, hi-IN, Hinglish, and configurable speaker IDs', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return {
      ok: true,
      status: 200,
      json: async () => ({ audios: [Buffer.from('sarvam-audio-bytes').toString('base64')] }),
    };
  };

  const sarvam = createSarvamTtsProvider({
    apiKey: 'test-sarvam-key',
    fetchImpl: fakeFetch,
  });

  const res = await sarvam.synthesize({
    text: 'Namaste, interview shuru karein?',
    languageCode: 'hinglish',
    voiceId: 'abhilash',
  });

  assert.equal(res.provider, 'sarvam');
  assert.equal(res.voiceId, 'abhilash');
  assert.equal(res.modelTier, 'bulbul:v4-flash');
  assert.equal(calls[0].body.target_language_code, 'hi-IN');
  assert.equal(calls[0].body.speaker, 'abhilash');
  assert.equal(calls[0].headers['api-subscription-key'], 'test-sarvam-key');
});

test('ElevenLabsTtsProvider is disabled by default and does not require credentials at startup', async () => {
  delete process.env.ELEVENLABS_ENABLED;
  delete process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_VOICE_ID;

  const eleven = createElevenLabsTtsProvider();
  assert.equal(eleven.getCapabilities().enabled, false);
  await assert.rejects(() => eleven.synthesize({ text: 'Hello' }), (err) => err.code === 'elevenlabs_disabled');

  const enabledEleven = createElevenLabsTtsProvider({
    enabled: true,
    apiKey: 'el-key',
    voiceId: 'el-voice',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from('el-audio'),
    }),
  });
  const ok = await enabledEleven.synthesize({ text: 'Hi' });
  assert.equal(ok.provider, 'elevenlabs');
});

test('TtsService supports per-agent provider selection, fallback, bounded retries, quotas, and tenant-safe caching', async () => {
  const google = createMockTtsProvider({ name: 'google', failCount: 2, alwaysFail: true });
  const sarvam = createMockTtsProvider({ name: 'sarvam' });
  const cache = createTtsCache({ maxEntries: 2, ttlMs: 60000 });

  const service = createTtsService({
    providers: { google, sarvam },
    defaultProvider: 'google',
    fallbackProviders: ['sarvam'],
    maxRetries: 1,
    appCharLimits: { hireastra: 50 },
    cache,
  });

  // Fallback from failing google -> sarvam
  const res1 = await service.synthesize({
    text: 'Welcome to HireAstra',
    appId: 'hireastra',
    orgId: 'org_1',
    cacheable: true,
  });
  assert.equal(res1.provider, 'sarvam');
  assert.equal(res1.cached, false);

  // Same app + org hits cache
  const res1Cached = await service.synthesize({
    text: 'Welcome to HireAstra',
    appId: 'hireastra',
    orgId: 'org_1',
    cacheable: true,
  });
  assert.equal(res1Cached.cached, true);

  // Different org does NOT hit org_1 cache (tenant-safe cache key)
  const resOrg2 = await service.synthesize({
    text: 'Welcome to HireAstra',
    appId: 'hireastra',
    orgId: 'org_2',
    cacheable: true,
  });
  assert.equal(resOrg2.cached, false);

  // Quota exceeded for hireastra (20 + 20 = 40 used, + 20 = 60 > 50)
  await assert.rejects(
    () =>
      service.synthesize({
        text: 'This exceeds the 50 char budget',
        appId: 'hireastra',
        orgId: 'org_3',
      }),
    (err) => err instanceof TtsProviderError && err.code === 'tts_quota_exceeded' && err.status === 429,
  );
});

test('TtsService never retries or falls back after partial audio delivery in streaming', async () => {
  const partialFailProvider = createMockTtsProvider({
    name: 'google',
    failAfterPartialAudio: true,
  });
  const backupProvider = createMockTtsProvider({ name: 'sarvam' });

  const service = createTtsService({
    providers: { google: partialFailProvider, sarvam: backupProvider },
    defaultProvider: 'google',
    fallbackProviders: ['sarvam'],
  });

  const chunks = [];
  await assert.rejects(
    async () => {
      for await (const chunk of service.synthesizeStream({ text: 'Hello streaming candidate', appId: 'hireastra' })) {
        chunks.push(chunk);
      }
    },
    (err) => err instanceof TtsProviderError && err.code === 'tts_partial_stream_aborted' && err.partialAudioDelivered === true,
  );

  assert.equal(chunks.length, 1, 'Should have emitted first chunk before aborting');
  assert.equal(backupProvider.getUsage().totalRequests, 0, 'Must NOT fall back to backup provider after partial audio');
});

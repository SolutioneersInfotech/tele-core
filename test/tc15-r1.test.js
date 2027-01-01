const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { generateKeyPair, exportJWK, SignJWT } = require('jose');
const { createTeleCoreServer } = require('../index');
const { createAuthService } = require('../server/auth/authService');
const { createMemorySessionStore } = require('../server/sessions/sessionStore');
const { createMemorySaasStore } = require('../server/services/saasStore');
const { createMemoryInboundStore } = require('../server/services/inboundService');
const { createMemoryOnboardingStore } = require('../server/services/onboardingService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');
const { runLiveTelephonyAcceptance, redactForLog } = require('../scripts/live-telephony-acceptance');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

async function makeToken(privateKey, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    jti: crypto.randomUUID(),
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org-r1',
    client_id: 'tele-core-web',
    roles: ['admin'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'tc15r1-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-r1-admin')
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(privateKey);
}

async function api(baseUrl, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test('TC-15-R1 #1: Default wiring resolves shared vault & inboundService, detects STT/TTS creds accurately, and Exotel guide has no nonexistent inbound URL', async () => {
  const prevGoogleJson = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
  const prevGoogleFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const prevSarvam = process.env.SARVAM_API_KEY;
  process.env.NODE_ENV = 'test';
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc15-r1-test-secret-must-be-32-bytes-long!!';
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
  process.env.GOOGLE_APPLICATION_CREDENTIALS = '/tmp/unused-by-sttlogic.json';
  delete process.env.SARVAM_API_KEY;

  const kp = await generateKeyPair('RS256');
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc15r1-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  const inboundStore = createMemoryInboundStore();
  const savedVault = {
    resolve: async () => ({ provider: 'twilio', masked: '••••0006', from: '+15005550006' }),
    describe: (c) => (c ? { configured: true, provider: c.provider, masked: c.masked } : { configured: false }),
  };

  // Production-style construction: do NOT pass prebuilt inboundService or readinessService
  const created = createTeleCoreServer({
    authService,
    sessionStore: createMemorySessionStore(),
    saasStore: createMemorySaasStore(),
    inboundStore,
    onboardingStore: createMemoryOnboardingStore(),
    vault: savedVault,
    ttsService: createTtsService({
      defaultProvider: 'google',
      providers: {
        google: { ...createMockTtsProvider({ name: 'google' }), isConfigured: () => Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON) },
      },
      fallbackOrder: [],
    }),
  });
  await new Promise((resolve) => created.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${created.server.address().port}`;

  try {
    const token = await makeToken(kp.privateKey);

    // Register an inbound number through the public route (using app.js's resolved inboundService)
    const numRes = await api(baseUrl, '/api/v1/inbound/numbers', {
      method: 'POST',
      token,
      body: { phoneNumber: '+15551112222', provider: 'twilio' },
    });
    assert.equal(numRes.status, 201);

    // Onboarding recognizes saved provider from shared vault
    const onb = await api(baseUrl, '/api/v1/onboarding', { token });
    assert.equal(onb.status, 200);
    assert.equal(onb.json.checklist.find((c) => c.id === 'telephony').done, true);

    // Readiness Center recognizes both saved provider AND configured inbound number, and reports STT/TTS configuration_required when GOOGLE_APPLICATION_CREDENTIALS_JSON is unset
    const r1 = await api(baseUrl, '/api/v1/readiness/center', { token });
    assert.equal(r1.status, 200);
    const byId = Object.fromEntries(r1.json.items.map((i) => [i.id, i]));
    assert.equal(byId.telephony_accounts.state, 'verification_pending');
    assert.match(byId.telephony_accounts.explanation, /twilio/i);
    assert.equal(byId.inbound_routing.state, 'verification_pending');
    assert.match(byId.inbound_routing.explanation, /1 inbound number/);
    assert.equal(byId.speech_recognition.state, 'configuration_required');
    assert.equal(byId.text_to_speech.state, 'configuration_required');

    // Setting valid GOOGLE_APPLICATION_CREDENTIALS_JSON transitions STT & TTS to verification_pending (never "ready" without live test)
    process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON = JSON.stringify({ client_email: 'sa@test.iam.gserviceaccount.com' });
    const r2 = await api(baseUrl, '/api/v1/readiness/center', { token });
    const byId2 = Object.fromEntries(r2.json.items.map((i) => [i.id, i]));
    assert.equal(byId2.speech_recognition.state, 'verification_pending');
    assert.equal(byId2.text_to_speech.state, 'verification_pending');

    // Exotel provider guide must NOT advertise nonexistent /api/inbound/exotel/voice
    const guide = await api(baseUrl, '/api/v1/telephony/providers-guide', { token });
    assert.equal(guide.status, 200);
    const exotel = guide.json.providers.find((p) => p.id === 'exotel');
    assert.equal(exotel.supportedFeatures.inboundCalls, false);
    assert.doesNotMatch(JSON.stringify(exotel.callbackUrls), /\/api\/inbound\/exotel\/voice/);
    assert.match(JSON.stringify(exotel.callbackUrls), /\/api\/carriers\/exotel\//);
  } finally {
    await new Promise((resolve) => created.server.close(resolve));
    if (prevGoogleJson === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON = prevGoogleJson;
    if (prevGoogleFile === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevGoogleFile;
    if (prevSarvam === undefined) delete process.env.SARVAM_API_KEY;
    else process.env.SARVAM_API_KEY = prevSarvam;
  }
});

test('TC-15-R1 #2: Live telephony acceptance runner — dry-run, readiness gate, carrier failure, full 2-way success, and timeout without retry', async () => {
  const mkRes = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  });

  // A. Dry-run causes ZERO outbound calls
  let callsMade = 0;
  const dry = await runLiveTelephonyAcceptance({
    baseUrl: 'https://mock.test',
    confirm: '',
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/ready')) return mkRes(200, { ready: true });
      callsMade += 1;
      return mkRes(500, {});
    },
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.outcome, 'dry_check');
  assert.equal(dry.dialed, false);
  assert.equal(callsMade, 0);

  // B. Failed readiness blocks live initiation
  let postDialCalled = false;
  const badReady = await runLiveTelephonyAcceptance({
    baseUrl: 'https://mock.test',
    confirm: 'YES',
    token: 'tok',
    agentId: 'ag1',
    contactId: 'ct1',
    fetchImpl: async (url) => {
      if (url.endsWith('/api/v1/ready')) return mkRes(503, { ready: false });
      postDialCalled = true;
      return mkRes(200, {});
    },
  });
  assert.equal(badReady.ok, false);
  assert.equal(badReady.outcome, 'failed');
  assert.equal(postDialCalled, false);

  // C. Successful HTTP initiation followed by failed carrier status -> ok: false, outcome: 'failed'
  const carrierFail = await runLiveTelephonyAcceptance({
    baseUrl: 'https://mock.test',
    confirm: 'YES',
    token: 'tok',
    agentId: 'ag1',
    contactId: 'ct1',
    pollIntervalMs: 1,
    timeoutMs: 100,
    sleep: async () => {},
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/api/v1/ready')) return mkRes(200, { ready: true });
      if (url.endsWith('/api/v1/me')) return mkRes(200, { userId: 'u1' });
      if (url.endsWith('/api/v1/agents/ag1')) return mkRes(200, { agentId: 'ag1' });
      if (url.endsWith('/api/v1/contacts/ct1')) return mkRes(200, { contactId: 'ct1', phone: '+919876543210', consentStatus: 'granted', optedOut: false });
      if (url.endsWith('/api/v1/telephony/status') && opts?.method === 'POST') return mkRes(200, { configured: true, provider: 'twilio' });
      if (url.endsWith('/api/v1/calls/test') && opts?.method === 'POST') return mkRes(201, { voiceSessionId: 'vs_fail', callStatus: 'initiated' });
      if (url.endsWith('/api/v1/sessions/vs_fail')) return mkRes(200, { voiceSessionId: 'vs_fail', status: 'ended', callStatus: 'failed', durationSeconds: 0 });
      if (url.endsWith('/transcript')) return mkRes(200, { turns: [] });
      if (url.endsWith('/intelligence')) return mkRes(404, {});
      return mkRes(404, {});
    },
  });
  assert.equal(carrierFail.ok, false);
  assert.equal(carrierFail.outcome, 'failed');
  assert.equal(carrierFail.dialAttempts, 1);

  // D. Successful 2-way conversation with transcript, duration, intelligence & carrier cost
  let pollCount = 0;
  const success = await runLiveTelephonyAcceptance({
    baseUrl: 'https://mock.test',
    confirm: 'YES',
    token: 'tok',
    agentId: 'ag1',
    contactId: 'ct1',
    pollIntervalMs: 1,
    timeoutMs: 100,
    sleep: async () => {},
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/api/v1/ready')) return mkRes(200, { ready: true });
      if (url.endsWith('/api/v1/me')) return mkRes(200, { userId: 'u1' });
      if (url.endsWith('/api/v1/agents/ag1')) return mkRes(200, { agentId: 'ag1' });
      if (url.endsWith('/api/v1/contacts/ct1')) return mkRes(200, { contactId: 'ct1', phone: '+919876543210', consentStatus: 'granted', optedOut: false });
      if (url.endsWith('/api/v1/telephony/status') && opts?.method === 'POST') return mkRes(200, { configured: true, provider: 'twilio' });
      if (url.endsWith('/api/v1/calls/test') && opts?.method === 'POST') return mkRes(201, { voiceSessionId: 'vs_ok', callStatus: 'initiated' });
      if (url.endsWith('/api/v1/sessions/vs_ok')) {
        pollCount += 1;
        if (pollCount === 1) return mkRes(200, { voiceSessionId: 'vs_ok', status: 'active', callStatus: 'ringing', durationSeconds: 0 });
        return mkRes(200, { voiceSessionId: 'vs_ok', status: 'ended', callStatus: 'completed', durationSeconds: 45, carrierCost: { amount: 0.02, currency: 'USD' } });
      }
      if (url.endsWith('/transcript')) return mkRes(200, { turns: [{ role: 'assistant', text: 'Hello!' }, { role: 'user', text: 'Hi, interested.' }] });
      if (url.endsWith('/intelligence')) return mkRes(200, { summary: 'Customer interested', disposition: 'interested' });
      return mkRes(404, {});
    },
  });
  assert.equal(success.ok, true);
  assert.equal(success.outcome, 'completed');
  assert.deepEqual(success.lifecycleEvents, ['initiated', 'ringing', 'completed']);
  assert.equal(success.connectedDurationSeconds, 45);
  assert.equal(success.twoWayConversationVerified, true);
  assert.equal(success.intelligenceAvailable, true);
  assert.equal(success.carrierCost.amount, 0.02);

  // E. Timeout returns inconclusive with ZERO automatic retry (dialAttempts === 1)
  let dialCalls = 0;
  const timedOut = await runLiveTelephonyAcceptance({
    baseUrl: 'https://mock.test',
    confirm: 'YES',
    token: 'tok',
    agentId: 'ag1',
    contactId: 'ct1',
    pollIntervalMs: 1,
    timeoutMs: 0,
    sleep: async () => {},
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/api/v1/ready')) return mkRes(200, { ready: true });
      if (url.endsWith('/api/v1/me')) return mkRes(200, { userId: 'u1' });
      if (url.endsWith('/api/v1/agents/ag1')) return mkRes(200, { agentId: 'ag1' });
      if (url.endsWith('/api/v1/contacts/ct1')) return mkRes(200, { contactId: 'ct1', phone: '+919876543210', consentStatus: 'granted', optedOut: false });
      if (url.endsWith('/api/v1/telephony/status') && opts?.method === 'POST') return mkRes(200, { configured: true, provider: 'twilio' });
      if (url.endsWith('/api/v1/calls/test') && opts?.method === 'POST') {
        dialCalls += 1;
        return mkRes(201, { voiceSessionId: 'vs_hang', callStatus: 'ringing' });
      }
      if (url.endsWith('/api/v1/sessions/vs_hang')) return mkRes(200, { voiceSessionId: 'vs_hang', status: 'active', callStatus: 'ringing', durationSeconds: 0 });
      return mkRes(404, {});
    },
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.outcome, 'inconclusive');
  assert.equal(dialCalls, 1);

  // F. PII & credential redaction
  const redacted = redactForLog({ token: 'secret', phone: '+919876543210', email: 'a@b.com' });
  assert.equal(redacted.token, '[REDACTED]');
  assert.equal(redacted.phone, '••••3210');
  assert.equal(redacted.email, '[REDACTED_EMAIL]');
});

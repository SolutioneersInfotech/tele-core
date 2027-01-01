const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { generateKeyPair, exportJWK, SignJWT } = require('jose');
const { createTeleCoreServer } = require('../index');
const { createAuthService } = require('../server/auth/authService');
const { createMemorySessionStore } = require('../server/sessions/sessionStore');
const { createMemorySaasStore } = require('../server/services/saasStore');
const { createMemoryCampaignStore } = require('../server/services/campaignStore');
const { createMemoryIntelligenceStore } = require('../server/services/callIntelligence');
const { createMemoryRbacStore } = require('../server/services/rbacService');
const { createMemoryBetaFeedbackStore } = require('../server/services/betaFeedbackService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let betaFeedbackStore;

async function signUserToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    jti: crypto.randomUUID(),
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org-beta-1',
    client_id: 'tele-core-web',
    roles: ['admin'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'tc15-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-admin-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(privateKey);
}

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json };
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc15-test-secret-must-be-32-bytes-long!!';
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc15-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  betaFeedbackStore = createMemoryBetaFeedbackStore();

  const created = createTeleCoreServer({
    authService,
    sessionStore: createMemorySessionStore(),
    saasStore: createMemorySaasStore(),
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    rbacStore: createMemoryRbacStore(),
    betaFeedbackStore,
    ttsService: createTtsService({
      defaultProvider: 'google',
      providers: { google: createMockTtsProvider({ name: 'google' }) },
      fallbackOrder: [],
    }),
  });
  server = created.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => {
  betaFeedbackStore.clear();
});

test('TC-15A: Beta admin (disabled by default), invite codes, feedback privacy consent, and product funnel analytics', async () => {
  const adminToken = await signUserToken({ sub: 'usr-admin-1', roles: ['admin'] });
  const userToken = await signUserToken({ sub: 'usr-member-2', roles: ['member'] });

  // 1. Beta enrollment is non-restrictive by default
  const cfg = await api('/api/v1/beta/config', { token: userToken });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.enrollmentRequired, false);

  // Non-admin blocked from updating beta config
  const deniedCfg = await api('/api/v1/beta/config', { method: 'PUT', token: userToken, body: { maxUsers: 50 } });
  assert.equal(deniedCfg.status, 403);

  // Admin creates & user redeems invite code
  const inv = await api('/api/v1/beta/invites', { method: 'POST', token: adminToken, body: { code: 'BETA2027', maxUses: 1 } });
  assert.equal(inv.status, 201);
  const red = await api('/api/v1/beta/invites/redeem', { method: 'POST', token: userToken, body: { code: 'BETA2027' } });
  assert.equal(red.status, 200);
  const red2 = await api('/api/v1/beta/invites/redeem', { method: 'POST', token: userToken, body: { code: 'BETA2027' } });
  assert.equal(red2.status, 409);

  // 2. Feedback strips voiceSessionId unless consentToShareContext === true
  const fbNoConsent = await api('/api/v1/feedback', {
    method: 'POST',
    token: userToken,
    body: {
      category: 'incorrect_transcript',
      title: 'Hindi word misheard',
      voiceSessionId: 'vs-private-1',
      consentToShareContext: false,
    },
  });
  assert.equal(fbNoConsent.status, 201);
  assert.equal(fbNoConsent.json.voiceSessionId, null);

  const fbWithConsent = await api('/api/v1/feedback', {
    method: 'POST',
    token: userToken,
    body: {
      category: 'conversation_quality',
      title: 'Great natural tone',
      rating: 5,
      voiceSessionId: 'vs-shared-2',
      consentToShareContext: true,
    },
  });
  assert.equal(fbWithConsent.status, 201);
  assert.equal(fbWithConsent.json.voiceSessionId, 'vs-shared-2');

  // Admin triages feedback status & priority
  const triaged = await api(`/api/v1/feedback/${fbNoConsent.json.feedbackId}`, {
    method: 'PUT',
    token: adminToken,
    body: { status: 'in_review', priority: 'high', adminNotes: 'Investigating STT lang code.' },
  });
  assert.equal(triaged.status, 200);
  assert.equal(triaged.json.status, 'in_review');

  // 3. Privacy-conscious product funnel analytics
  await api('/api/v1/product-analytics/events', { method: 'POST', token: userToken, body: { eventType: 'onboarding_completed' } });
  await api('/api/v1/product-analytics/events', { method: 'POST', token: userToken, body: { eventType: 'first_agent_created' } });
  await api('/api/v1/product-analytics/events', { method: 'POST', token: userToken, body: { eventType: 'setup_failed', stage: 'telephony_connect' } });

  const summary = await api('/api/v1/product-analytics/summary', { token: adminToken });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.funnel.onboardingCompleted, 1);
  assert.equal(summary.json.funnel.firstAgentCreated, 1);
  assert.equal(summary.json.failedSetupStages.telephony_connect, 1);
});

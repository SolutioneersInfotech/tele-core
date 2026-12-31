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
const { createMemoryInboundStore, PROVIDER_CAPABILITIES } = require('../server/services/inboundService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let inboundStore;
let saasStore;
let sessionStore;

async function signUserToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    jti: crypto.randomUUID(),
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org-alpha',
    client_id: 'tele-core-web',
    roles: ['admin'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'tc07-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-alpha-1')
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
  return { status: res.status, json, text };
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc07-test-secret-must-be-32-bytes-long!!';
  process.env.TWILIO_WEBHOOK_VERIFY = 'false';

  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc07-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  sessionStore = createMemorySessionStore();
  saasStore = createMemorySaasStore();
  inboundStore = createMemoryInboundStore();

  const created = createTeleCoreServer({
    authService,
    sessionStore,
    saasStore,
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    inboundStore,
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
  inboundStore.clear();
  saasStore.clear();
  sessionStore.clear();
});

test('Inbound number management, capability matrix, cross-tenant protection, and routing loop prevention', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const tokenBeta = await signUserToken({ org_id: 'org-beta', sub: 'usr-beta-1' });

  const caps = await api('/api/v1/inbound/capabilities', { token: tokenAlpha });
  assert.equal(caps.status, 200);
  assert.equal(caps.json.providers.twilio.dtmfIvr, true);
  assert.equal(caps.json.providers.exotel.dtmfIvr, false);

  // Reject routing loop (transfer destination equals own inbound number)
  const loopRes = await api('/api/v1/inbound/numbers', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      phoneNumber: '+15551112222',
      provider: 'twilio',
      transferRules: {
        enabled: true,
        approvedDestinations: [{ label: 'Self Loop', phone: '+15551112222' }],
      },
    },
  });
  assert.equal(loopRes.status, 400);
  assert.equal(loopRes.json.code, 'routing_loop_forbidden');

  // Create valid inbound number
  const created = await api('/api/v1/inbound/numbers', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      phoneNumber: '+15551112222',
      label: 'Main Support Line',
      provider: 'twilio',
      timezone: 'UTC',
      businessHours: [{ days: [0, 1, 2, 3, 4, 5, 6], startTime: '08:00', endTime: '20:00' }],
      ivr: {
        enabled: true,
        welcomeGreeting: 'Press 1 for Sales or 2 for Human Support.',
        options: [
          { digit: '1', label: 'Sales', action: 'department', department: 'sales', speechKeywords: ['sales'] },
          { digit: '2', label: 'Human Support', action: 'transfer', transferDestinationId: 'dst_sup' },
        ],
      },
      transferRules: {
        enabled: true,
        allowCustomerRequest: true,
        fallbackAction: 'callback_request',
        approvedDestinations: [{ destinationId: 'dst_sup', label: 'Support Desk', phone: '+15559998888', supervisor: true }],
      },
    },
  });
  assert.equal(created.status, 201);

  // Cross-tenant duplicate assignment must be blocked (409)
  const hijack = await api('/api/v1/inbound/numbers', {
    method: 'POST',
    token: tokenBeta,
    body: { phoneNumber: '+15551112222', provider: 'twilio' },
  });
  assert.equal(hijack.status, 409);

  // Deterministic inbound simulator: after-hours -> zero paid requests
  const afterHours = await api('/api/v1/inbound/simulate', {
    method: 'POST',
    token: tokenAlpha,
    body: { numberId: created.json.numberId, simulatedAt: '2026-06-01T22:30:00Z' },
  });
  assert.equal(afterHours.status, 200);
  assert.equal(afterHours.json.paidRequests, 0);
  assert.match(afterHours.json.outcome, /after_hours/);

  // Deterministic inbound simulator: business hours + IVR + human handoff request
  const sim = await api('/api/v1/inbound/simulate', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      numberId: created.json.numberId,
      fromNumber: '+919876543210',
      simulatedAt: '2026-06-01T12:00:00Z',
      ivrDigit: '1',
      callerUtterance: 'Please transfer me to a human supervisor.',
    },
  });
  assert.equal(sim.status, 200);
  assert.equal(sim.json.outcome, 'transferred');
  assert.ok(sim.json.voiceSessionId);

  const inboundCalls = await api('/api/v1/inbound/calls', { token: tokenAlpha });
  assert.equal(inboundCalls.status, 200);
  assert.equal(inboundCalls.json.total, 1);
});

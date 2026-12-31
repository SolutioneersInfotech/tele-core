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
let intelligenceStore;

function signPlivoRequest(url, bodyObj, token, nonce) {
  const params = Object.keys(bodyObj).sort().map((k) => k + bodyObj[k]).join('');
  const sig = crypto.createHmac('sha256', token).update(`${url}.${params}.${nonce}`).digest('base64');
  return { 'X-Plivo-Signature-V3': sig, 'X-Plivo-Signature-V3-Nonce': nonce };
}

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
  intelligenceStore = createMemoryIntelligenceStore();

  const seenNonces = new Set();
  const memoryVault = {
    resolve: async () => null,
    claim: async (scopeId, nonce) => {
      const k = `${scopeId}:${nonce}`;
      if (seenNonces.has(k)) return false;
      seenNonces.add(k);
      return true;
    },
  };

  const created = createTeleCoreServer({
    authService,
    sessionStore,
    saasStore,
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore,
    inboundStore,
    vault: memoryVault,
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
  intelligenceStore.clear();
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

test('TC-09-R1 #1: IVR option agentId rejects cross-tenant agents on POST and PUT', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const tokenBeta = await signUserToken({ org_id: 'org-beta', sub: 'usr-beta-1' });

  const betaAgent = await api('/api/v1/agents', {
    method: 'POST',
    token: tokenBeta,
    body: { name: 'Beta Secret Agent', systemPrompt: 'Confidential beta prompt', greeting: 'Hi from Beta' },
  });
  assert.equal(betaAgent.status, 201);

  // POST with Beta's agentId in IVR options must fail with 403
  const createCross = await api('/api/v1/inbound/numbers', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      phoneNumber: '+15552223333',
      provider: 'twilio',
      ivr: {
        enabled: true,
        options: [{ digit: '1', label: 'Hijack', action: 'agent', agentId: betaAgent.json.agentId }],
      },
    },
  });
  assert.equal(createCross.status, 403);

  // Create valid number then attempt PUT with Beta's agentId
  const validNum = await api('/api/v1/inbound/numbers', {
    method: 'POST',
    token: tokenAlpha,
    body: { phoneNumber: '+15552223333', provider: 'twilio' },
  });
  assert.equal(validNum.status, 201);

  const updateCross = await api(`/api/v1/inbound/numbers/${validNum.json.numberId}`, {
    method: 'PUT',
    token: tokenAlpha,
    body: {
      ivr: {
        enabled: true,
        options: [{ digit: '1', label: 'Hijack', action: 'agent', agentId: betaAgent.json.agentId }],
      },
    },
  });
  assert.equal(updateCross.status, 403);
});

test('TC-09-R1 #2 & #3: Plivo inbound requires V3 signature + nonce replay protection and executes IVR', async () => {
  const prevPlivoToken = process.env.PLIVO_AUTH_TOKEN;
  const prevPlivoVerify = process.env.PLIVO_WEBHOOK_VERIFY;
  process.env.PLIVO_AUTH_TOKEN = 'test-plivo-secret-token-12345';
  process.env.PLIVO_WEBHOOK_VERIFY = 'true';

  try {
    const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
    const created = await api('/api/v1/inbound/numbers', {
      method: 'POST',
      token: tokenAlpha,
      body: {
        phoneNumber: '+15554445555',
        label: 'Plivo Line',
        provider: 'plivo',
        timezone: 'UTC',
        businessHours: [{ days: [0, 1, 2, 3, 4, 5, 6], startTime: '00:00', endTime: '23:59' }],
        ivr: {
          enabled: true,
          welcomeGreeting: 'Press 1 for Sales or 2 for Support.',
          options: [
            { digit: '1', label: 'Sales', action: 'department', department: 'sales' },
            { digit: '2', label: 'Support', action: 'transfer', transferDestinationId: 'dst_p1' },
          ],
        },
        transferRules: {
          enabled: true,
          allowCustomerRequest: true,
          fallbackAction: 'return_to_ai',
          approvedDestinations: [{ destinationId: 'dst_p1', label: 'Support Desk', phone: '+15559990001' }],
        },
      },
    });
    assert.equal(created.status, 201);

    // Unauthenticated Plivo voice request must be rejected (403)
    const unauthed = await fetch(`${baseUrl}/api/inbound/plivo/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: '+15554445555', From: '+15550001111', CallUUID: 'plivo-uuid-1' }),
    });
    assert.equal(unauthed.status, 403);

    // Valid V3 signed Plivo voice request succeeds
    const voicePath = '/api/inbound/plivo/voice';
    const voiceBody = { To: '+15554445555', From: '+15550001111', CallUUID: 'plivo-uuid-1' };
    const nonce1 = `nonce-${crypto.randomUUID()}`;
    const sigHeaders1 = signPlivoRequest(`${baseUrl}${voicePath}`, voiceBody, process.env.PLIVO_AUTH_TOKEN, nonce1);
    const authedVoice = await fetch(`${baseUrl}${voicePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...sigHeaders1 },
      body: new URLSearchParams(voiceBody),
    });
    assert.equal(authedVoice.status, 200);
    const voiceXml = await authedVoice.text();
    assert.match(voiceXml, /<GetInput/);
    assert.match(voiceXml, /\/api\/inbound\/plivo\/ivr\?sessionId=/);

    // Replaying the same nonce must be rejected (403)
    const replayVoice = await fetch(`${baseUrl}${voicePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...sigHeaders1 },
      body: new URLSearchParams(voiceBody),
    });
    assert.equal(replayVoice.status, 403);

    // Extract sessionId and invoke signed /api/inbound/plivo/ivr with digit 2 -> <Dial> transfer
    const matchSid = voiceXml.match(/sessionId=([^&"]+)/);
    assert.ok(matchSid, 'Expected sessionId in Plivo GetInput action URL');
    const sessionId = decodeURIComponent(matchSid[1]);

    const ivrPath = `/api/inbound/plivo/ivr?sessionId=${encodeURIComponent(sessionId)}&mode=ivr`;
    const ivrBody = { Digits: '2' };
    const nonce2 = `nonce-${crypto.randomUUID()}`;
    const sigHeaders2 = signPlivoRequest(`${baseUrl}${ivrPath}`, ivrBody, process.env.PLIVO_AUTH_TOKEN, nonce2);
    const ivrRes = await fetch(`${baseUrl}${ivrPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...sigHeaders2 },
      body: new URLSearchParams(ivrBody),
    });
    assert.equal(ivrRes.status, 200);
    const ivrXml = await ivrRes.text();
    assert.match(ivrXml, /<Dial/);
    assert.match(ivrXml, /\+15559990001/);
  } finally {
    if (prevPlivoToken === undefined) delete process.env.PLIVO_AUTH_TOKEN;
    else process.env.PLIVO_AUTH_TOKEN = prevPlivoToken;
    if (prevPlivoVerify === undefined) delete process.env.PLIVO_WEBHOOK_VERIFY;
    else process.env.PLIVO_WEBHOOK_VERIFY = prevPlivoVerify;
  }
});

test('TC-09-R1 #4 & #5: Live Twilio handoff triggers bounded <Dial> and transfer-status honors fallbackAction', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const created = await api('/api/v1/inbound/numbers', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      phoneNumber: '+15556667777',
      label: 'Twilio Handoff Line',
      provider: 'twilio',
      timezone: 'UTC',
      businessHours: [{ days: [0, 1, 2, 3, 4, 5, 6], startTime: '00:00', endTime: '23:59' }],
      transferRules: {
        enabled: true,
        allowCustomerRequest: true,
        fallbackAction: 'callback_request',
        approvedDestinations: [{ destinationId: 'dst_t1', label: 'Escalation Desk', phone: '+15559990002' }],
      },
    },
  });
  assert.equal(created.status, 201);

  const { session } = await sessionStore.createSession({
    appId: 'tele-core',
    orgId: 'org-alpha',
    ownerUserId: 'usr-alpha-1',
    direction: 'inbound',
    inboundNumberId: created.json.numberId,
    toNumber: '+15556667777',
    fromNumber: '+15550009999',
    carrier: 'twilio',
    consentGranted: true,
    callStatus: 'in-progress',
    status: 'active',
    metadata: { callerPhone: '+15550009999', transferAttempts: 0 },
  });

  // 1. Caller asks for human -> live Twilio webhook returns <Dial> to approved destination
  const handoffRes = await fetch(`${baseUrl}/api/handle-user-response?sessionId=${encodeURIComponent(session.voiceSessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ SpeechResult: 'Please transfer me to a human representative' }),
  });
  assert.equal(handoffRes.status, 200);
  const handoffXml = await handoffRes.text();
  assert.match(handoffXml, /<Dial/);
  assert.match(handoffXml, /\+15559990002/);
  assert.match(handoffXml, /\/api\/inbound\/twilio\/transfer-status/);

  // 2. Transfer fails (no-answer) with fallbackAction=callback_request -> persists callback lead and announces it
  const failRes = await fetch(`${baseUrl}/api/inbound/twilio/transfer-status?sessionId=${encodeURIComponent(session.voiceSessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ DialCallStatus: 'no-answer', DialCallDuration: '0' }),
  });
  assert.equal(failRes.status, 200);
  const failXml = await failRes.text();
  assert.match(failXml, /logged a callback request/i);

  const leads = await intelligenceStore.listLeads({ appId: 'tele-core', orgId: 'org-alpha', flow: 'user', userId: 'usr-alpha-1', isAdmin: true });
  assert.equal(leads.items.length, 1);
  assert.equal(leads.items[0].disposition, 'callback_requested');

  // 3. Update fallbackAction to return_to_ai -> transfer failure gathers speech back into AI
  await api(`/api/v1/inbound/numbers/${created.json.numberId}`, {
    method: 'PUT',
    token: tokenAlpha,
    body: { transferRules: { fallbackAction: 'return_to_ai' } },
  });
  const returnAiRes = await fetch(`${baseUrl}/api/inbound/twilio/transfer-status?sessionId=${encodeURIComponent(session.voiceSessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ DialCallStatus: 'busy', DialCallDuration: '0' }),
  });
  assert.equal(returnAiRes.status, 200);
  const returnAiXml = await returnAiRes.text();
  assert.match(returnAiXml, /<Gather/);
  assert.match(returnAiXml, /\/api\/handle-user-response/);
});

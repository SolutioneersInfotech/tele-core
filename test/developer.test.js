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
const { createMemoryApiKeyStore, createApiKeyService } = require('../server/services/apiKeyService');
const { createMemoryWebhookStore, createWebhookService, signWebhookPayload } = require('../server/services/webhookService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let apiKeyStore;
let webhookStore;
let webhookService;
let deliveredRequests = [];
let webhookResponseStatus = 200;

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
    .setProtectedHeader({ alg: 'RS256', kid: 'tc06-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-alpha-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(privateKey);
}

async function api(path, { method = 'GET', token, apiKey, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(apiKey ? { 'X-API-Key': apiKey } : {}),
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
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc06-test-secret-must-be-32-bytes-long!!';

  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc06-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  apiKeyStore = createMemoryApiKeyStore();
  const apiKeyService = createApiKeyService({ store: apiKeyStore });
  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] }, apiKeyService });

  webhookStore = createMemoryWebhookStore();
  webhookService = createWebhookService({
    store: webhookStore,
    allowLocalhostInTest: true,
    fetchImpl: async (url, init) => {
      deliveredRequests.push({ url, headers: init.headers, body: init.body });
      return new Response(webhookResponseStatus === 200 ? 'ok' : 'upstream error', { status: webhookResponseStatus });
    },
  });

  const created = createTeleCoreServer({
    authService,
    sessionStore: createMemorySessionStore(),
    saasStore: createMemorySaasStore(),
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    apiKeyService,
    webhookService,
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
  webhookService?.stop();
  if (server) await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => {
  deliveredRequests = [];
  webhookResponseStatus = 200;
  apiKeyStore.clear();
  webhookStore.clear();
});

test('Developer API keys: one-time secret, scope checks, rate limit, rotation, revocation, and self-management block', async () => {
  const token = await signUserToken();
  const created = await api('/api/v1/api-keys', {
    method: 'POST',
    token,
    body: { name: 'CRM Sync Key', scopes: ['telecore:calls.read'], rateLimitPerMinute: 10, expiresInDays: 30 },
  });
  assert.equal(created.status, 201);
  assert.match(created.json.secret, /^tc_live_/);
  const rawSecret = created.json.secret;
  const keyId = created.json.apiKey.keyId;

  // Listing keys must never return the plaintext secret or hash
  const list = await api('/api/v1/api-keys', { token });
  assert.equal(list.status, 200);
  assert.equal(list.json.items[0].secret, undefined);
  assert.equal(list.json.items[0].keyHash, undefined);

  // Read endpoint succeeds with X-API-Key
  const readOk = await api('/api/v1/agents', { apiKey: rawSecret });
  assert.equal(readOk.status, 200);

  // Write endpoint denied because key only has telecore:calls.read
  const writeDenied = await api('/api/v1/agents', {
    method: 'POST',
    apiKey: rawSecret,
    body: { name: 'Blocked', systemPrompt: 'Hi' },
  });
  assert.equal(writeDenied.status, 403);
  assert.equal(writeDenied.json.code, 'insufficient_scope');

  // API key cannot manage other API keys
  const keyMgmtDenied = await api('/api/v1/api-keys', { apiKey: rawSecret });
  assert.equal(keyMgmtDenied.status, 403);

  // Rotate key -> old secret fails, new secret works
  const rotated = await api(`/api/v1/api-keys/${keyId}/rotate`, { method: 'POST', token });
  assert.equal(rotated.status, 201);
  const oldKeyUse = await api('/api/v1/agents', { apiKey: rawSecret });
  assert.equal(oldKeyUse.status, 401);
  assert.equal(oldKeyUse.json.code, 'api_key_revoked');

  const newKeyUse = await api('/api/v1/agents', { apiKey: rotated.json.secret });
  assert.equal(newKeyUse.status, 200);

  // Rate limit enforcement (10/min)
  for (let i = 0; i < 9; i++) {
    const r = await api('/api/v1/agents', { apiKey: rotated.json.secret });
    assert.equal(r.status, 200);
  }
  const limited = await api('/api/v1/agents', { apiKey: rotated.json.secret });
  assert.equal(limited.status, 429);
  assert.equal(limited.json.code, 'rate_limit_exceeded');
});

test('Non-admin API key preserves user privilege, blocks scope escalation, and atomic webhook claim prevents duplicates', async () => {
  const nonAdminToken = await signUserToken({
    sub: 'usr-member-1',
    roles: ['member'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  // Cannot escalate to a scope the issuing user does not hold
  const escalated = await api('/api/v1/api-keys', {
    method: 'POST',
    token: nonAdminToken,
    body: { name: 'Escalated', scopes: ['telecore:messages.write'] },
  });
  assert.equal(escalated.status, 403);
  assert.equal(escalated.json.code, 'scope_escalation_forbidden');

  // Create key as non-admin member -> must NOT have admin privilege over another user's private agent
  const adminToken = await signUserToken({ sub: 'usr-admin-1', roles: ['admin'] });
  const adminAgent = await api('/api/v1/agents', {
    method: 'POST',
    token: adminToken,
    body: { name: 'Admin Private Agent', systemPrompt: 'Private.' },
  });
  assert.equal(adminAgent.status, 201);

  const memberKey = await api('/api/v1/api-keys', {
    method: 'POST',
    token: nonAdminToken,
    body: { name: 'Member Key', scopes: ['telecore:calls.read'] },
  });
  assert.equal(memberKey.status, 201);

  const memberReadAdminAgent = await api(`/api/v1/agents/${adminAgent.json.agentId}`, {
    apiKey: memberKey.json.secret,
  });
  assert.equal(memberReadAdminAgent.status, 403);

  // Atomic webhook delivery claim prevents concurrent double-delivery
  const wh = await api('/api/v1/webhooks', {
    method: 'POST',
    token: adminToken,
    body: { name: 'Atomic Hook', url: 'http://127.0.0.1:9999/atomic', events: ['call.completed'] },
  });
  assert.equal(wh.status, 201);
  await webhookService.enqueueEvent('call.completed', { appId: 'tele-core', orgId: 'org-alpha', voiceSessionId: 'vs_1' });
  const c1 = await webhookStore.claimNextDelivery('worker-1', 30000);
  const c2 = await webhookStore.claimNextDelivery('worker-2', 30000);
  assert.ok(c1);
  assert.equal(c2, null, 'Second worker must not claim an already-leased delivery');
});

test('Webhooks: SSRF protection, HMAC-SHA256 signing, secret rotation, dead-letter & replay, and tenant isolation', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const tokenBeta = await signUserToken({ org_id: 'org-beta', sub: 'usr-beta-1' });

  // SSRF blocks private IP, metadata IP, HTTP, and .internal hostnames
  for (const badUrl of [
    'http://example.com/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/hook',
    'https://service.solutioneers.internal/hook',
  ]) {
    const res = await api('/api/v1/webhooks', {
      method: 'POST',
      token: tokenAlpha,
      body: { name: 'Bad Hook', url: badUrl, events: ['call.completed'] },
    });
    assert.equal(res.status, 400, `Expected 400 for ${badUrl}`);
  }

  // Create valid webhook (test harness permits localhost for mock delivery)
  const created = await api('/api/v1/webhooks', {
    method: 'POST',
    token: tokenAlpha,
    body: { name: 'CRM Hook', url: 'http://127.0.0.1:9999/hook', events: ['call.completed', 'lead.qualified'] },
  });
  assert.equal(created.status, 201);
  assert.match(created.json.signingSecret, /^whsec_/);
  const webhookId = created.json.webhook.webhookId;
  const secret1 = created.json.signingSecret;

  // Cross-tenant webhook access blocked
  const cross = await api(`/api/v1/webhooks/${webhookId}/deliveries`, { token: tokenBeta });
  assert.equal(cross.status, 403);

  // Synthetic test delivery verifies HMAC signature
  const testDlv = await api(`/api/v1/webhooks/${webhookId}/test`, {
    method: 'POST',
    token: tokenAlpha,
    body: { eventType: 'call.completed' },
  });
  assert.equal(testDlv.status, 200);
  assert.equal(testDlv.json.status, 'delivered');
  assert.equal(deliveredRequests.length, 1);

  const req0 = deliveredRequests[0];
  const ts = req0.headers['X-TeleCore-Timestamp'];
  const sigHeader = req0.headers['X-TeleCore-Signature'];
  const expectedSig = signWebhookPayload(secret1, ts, req0.body);
  assert.ok(sigHeader.includes(`v1=${expectedSig}`), 'HMAC-SHA256 signature must match');

  // Secret rotation includes both v1 (new) and v1_prev (old) during grace window
  const rot = await api(`/api/v1/webhooks/${webhookId}/rotate-secret`, { method: 'POST', token: tokenAlpha });
  assert.equal(rot.status, 200);
  const secret2 = rot.json.signingSecret;

  // Simulate delivery failure -> dead_letter -> manual replay succeeds
  webhookResponseStatus = 500;
  const failDlv = await api(`/api/v1/webhooks/${webhookId}/test`, { method: 'POST', token: tokenAlpha });
  assert.equal(failDlv.json.status, 'dead_letter');

  webhookResponseStatus = 200;
  const replayed = await api(`/api/v1/webhooks/deliveries/${failDlv.json.deliveryId}/replay`, {
    method: 'POST',
    token: tokenAlpha,
  });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.json.status, 'delivered');

  const lastReq = deliveredRequests[deliveredRequests.length - 1];
  const lastTs = lastReq.headers['X-TeleCore-Timestamp'];
  assert.ok(lastReq.headers['X-TeleCore-Signature'].includes(`v1=${signWebhookPayload(secret2, lastTs, lastReq.body)}`));
  assert.ok(lastReq.headers['X-TeleCore-Signature'].includes(`v1_prev=${signWebhookPayload(secret1, lastTs, lastReq.body)}`));
});

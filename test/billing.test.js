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
const { createMemoryInboundStore } = require('../server/services/inboundService');
const { createMemoryRecordingStore } = require('../server/services/recordingService');
const { createMemoryRecordingStorage } = require('../server/services/recordingStorage');
const { createMemoryBillingStore, createBillingService } = require('../server/services/billingService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let billingStore;
let billingService;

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
    .setProtectedHeader({ alg: 'RS256', kid: 'tc09-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-alpha-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(privateKey);
}

async function api(path, { method = 'GET', token, body, rawBody, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body || rawBody ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: rawBody ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, text };
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc09-test-secret-must-be-32-bytes-long!!';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_whsec_test_123456';
  process.env.RAZORPAY_KEY_SECRET = 'rzp_keysec_test_123456';

  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc09-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  billingStore = createMemoryBillingStore();
  billingService = createBillingService({ store: billingStore });

  const created = createTeleCoreServer({
    authService,
    sessionStore: createMemorySessionStore(),
    saasStore: createMemorySaasStore(),
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    inboundStore: createMemoryInboundStore(),
    recordingStore: createMemoryRecordingStore(),
    recordingStorage: createMemoryRecordingStorage(),
    billingStore,
    billingService,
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
  billingStore.clear();
});

test('Draft plans, BYOK vs managed ledger idempotency, Razorpay test checkout verification, and raw-body signed webhooks', async () => {
  const token = await signUserToken();

  // 1. Default free_sandbox plan preserves full access for test tenants
  const summary0 = await api('/api/v1/billing/summary', { token });
  assert.equal(summary0.status, 200);
  assert.equal(summary0.json.subscription.planId, 'free_sandbox');
  assert.equal(summary0.json.plan.isDraftTestPricing, true);

  // 2. Idempotent usage ledger: duplicate idempotencyKey is ignored; BYOK never double-charges carrier costs
  const u1 = await billingService.recordUsage({
    appId: 'tele-core',
    orgId: 'org-alpha',
    idempotencyKey: 'call:vs_1:minutes',
    metric: 'outbound_minutes',
    quantity: 3,
    commercialModel: 'byok',
    estimatedProviderMinor: 450,
    unitBillableMinor: 200,
  });
  const u2 = await billingService.recordUsage({
    appId: 'tele-core',
    orgId: 'org-alpha',
    idempotencyKey: 'call:vs_1:minutes',
    metric: 'outbound_minutes',
    quantity: 3,
    commercialModel: 'byok',
    estimatedProviderMinor: 450,
    unitBillableMinor: 200,
  });
  assert.equal(u1.duplicate, false);
  assert.equal(u2.duplicate, true);
  assert.equal(u1.entry.billableMinor, 0, 'BYOK must never double-charge customer-managed carrier usage');
  assert.equal(u1.entry.estimatedProviderMinor, 450);

  // 3. Test-mode checkout & HMAC payment verification generates integer-minor-unit invoice
  const checkout = await api('/api/v1/billing/checkout', {
    method: 'POST',
    token,
    body: { planId: 'starter', billingCycle: 'monthly' },
  });
  assert.equal(checkout.status, 200);
  assert.equal(checkout.json.isDraftTestPricing, true);
  const orderId = checkout.json.orderId;
  const paymentId = 'pay_test_999';
  const validSig = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  const badVerify = await api('/api/v1/billing/checkout/verify', {
    method: 'POST',
    token,
    body: { orderId, paymentId, signature: 'wrong_sig', planId: 'starter', billingCycle: 'monthly' },
  });
  assert.equal(badVerify.status, 400);

  const okVerify = await api('/api/v1/billing/checkout/verify', {
    method: 'POST',
    token,
    body: { orderId, paymentId, signature: validSig },
  });
  assert.equal(okVerify.status, 200);
  assert.equal(okVerify.json.verified, true);
  assert.equal(okVerify.json.invoice.status, 'paid');
  assert.equal(okVerify.json.invoice.totalMinor, checkout.json.amountMinor);
  assert.equal(Number.isInteger(okVerify.json.invoice.totalMinor), true);

  // Replaying verification for the same consumed checkout must be rejected (409)
  const replayVerify = await api('/api/v1/billing/checkout/verify', {
    method: 'POST',
    token,
    body: { orderId, paymentId, signature: validSig },
  });
  assert.equal(replayVerify.status, 409);

  // 4. Raw-body Razorpay webhook signature verification & duplicate event protection
  const rawPayload = JSON.stringify({ id: 'evt_rzp_1', event: 'payment.captured', payload: { payment: { entity: { id: paymentId } } } });
  const whSig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawPayload).digest('hex');

  const badWh = await api('/api/billing/razorpay/webhook', {
    method: 'POST',
    rawBody: rawPayload,
    headers: { 'x-razorpay-signature': 'tampered', 'x-razorpay-event-id': 'evt_rzp_1' },
  });
  assert.equal(badWh.status, 403);

  const okWh1 = await api('/api/billing/razorpay/webhook', {
    method: 'POST',
    rawBody: rawPayload,
    headers: { 'x-razorpay-signature': whSig, 'x-razorpay-event-id': 'evt_rzp_1' },
  });
  assert.equal(okWh1.status, 200);
  assert.equal(okWh1.json.duplicate, false);

  const okWh2 = await api('/api/billing/razorpay/webhook', {
    method: 'POST',
    rawBody: rawPayload,
    headers: { 'x-razorpay-signature': whSig, 'x-razorpay-event-id': 'evt_rzp_1' },
  });
  assert.equal(okWh2.status, 200);
  assert.equal(okWh2.json.duplicate, true);
});

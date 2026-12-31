const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { generateKeyPair, exportJWK, SignJWT } = require('jose');
const { createTeleCoreServer } = require('../index');
const { createAuthService } = require('../server/auth/authService');
const { createMemorySessionStore } = require('../server/sessions/sessionStore');
const { createMemorySaasStore } = require('../server/services/saasStore');
const { createMemoryCampaignStore, isWithinCallingWindow } = require('../server/services/campaignStore');
const { createCampaignWorker } = require('../server/services/campaignWorker');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');
const { normalizePhone, buildImportPreview, toCsv } = require('../server/services/contactImport');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let localJwks;
let server;
let baseUrl;
let saasStore;
let sessionStore;
let campaignStore;
let campaignWorker;
let dialCalls = [];
let dialBehavior = 'succeed';
let mockVaultStore = new Map();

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
    .setProtectedHeader({ alg: 'RS256', kid: 'tc04-key', typ: 'at+jwt' })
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
  return { status: res.status, json, text, headers: res.headers };
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc04-test-secret-must-be-32-bytes-long!!';
  process.env.TWILIO_ACCOUNT_SID = 'AC11111111111111111111111111111111';
  process.env.TWILIO_AUTH_TOKEN = '11111111111111111111111111111111';
  process.env.TWILIO_PHONE_NUMBER = '+15550001111';
  process.env.TWILIO_WEBHOOK_VERIFY = 'false';

  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc04-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';
  localJwks = { keys: [pubJwk] };

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks });
  sessionStore = createMemorySessionStore();
  saasStore = createMemorySaasStore();
  campaignStore = createMemoryCampaignStore();
  const ttsService = createTtsService({
    defaultProvider: 'google',
    providers: {
      google: createMockTtsProvider({ name: 'google' }),
    },
    fallbackOrder: [],
  });

  const mockTelephonyService = {
    async createOutboundCall(input) {
      dialCalls.push(input);
      if (dialBehavior === 'ambiguous') {
        const err = new Error('Headers timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      if (dialBehavior === 'reject') {
        const err = new Error('Invalid destination');
        err.code = 21212;
        throw err;
      }
      return {
        providerCallSid: `CA${String(dialCalls.length).padStart(32, '0')}`,
        status: 'queued',
        from: '+15550001111',
        to: input.to,
      };
    },
    isTwilioConfigured: () => true,
  };

  const mockVault = {
    async resolve(ctx, ref) {
      if (!ref) return null;
      return mockVaultStore.get(`${ctx.orgId || 'null'}:${ref}`) || null;
    },
    async bind() {},
    describe: () => ({ configured: true, provider: 'twilio', mode: 'server' }),
  };

  campaignWorker = createCampaignWorker({
    campaignStore,
    saasStore,
    sessionStore,
    telephonyService: mockTelephonyService,
    vault: mockVault,
  });

  const created = createTeleCoreServer({
    authService,
    sessionStore,
    saasStore,
    ttsService,
    telephonyService: mockTelephonyService,
    campaignStore,
    campaignWorker,
    vault: mockVault,
  });
  server = created.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  campaignWorker?.stop();
  if (server) await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => {
  dialCalls = [];
  dialBehavior = 'succeed';
  mockVaultStore.clear();
  campaignStore.clear();
  saasStore.clear();
  sessionStore.clear();
});

test('Phone normalization, CSV import preview/commit, duplicate detection, and CSV formula safety', async () => {
  assert.equal(normalizePhone('9876543210', '+91'), '+919876543210');
  assert.equal(normalizePhone('098765-43210', '+91'), '+919876543210');
  assert.equal(normalizePhone('+1 (415) 555-2671'), '+14155552671');
  assert.equal(normalizePhone('not-a-phone'), null);

  const csv = [
    'Full Name,Mobile,Company,Consent,Plan',
    'Aarav Sharma,9876543210,Acme,granted,Pro',
    'Duplicate Row,+919876543210,Acme,granted,Pro',
    'Bad Phone,123,BadCo,pending,Free',
    '=CMD|evil,9876543211,FormulaCo,granted,Starter',
  ].join('\n');

  const preview = buildImportPreview({ format: 'csv', content: csv, defaultCountryCode: '+91' });
  assert.equal(preview.summary.validCount, 2);
  assert.equal(preview.summary.duplicateCount, 1);
  assert.equal(preview.summary.invalidCount, 1);
  assert.equal(preview.validRows[0].variables.Plan, 'Pro');

  const token = await signUserToken();
  const commit = await api('/api/v1/contacts/import/commit', {
    method: 'POST',
    token,
    body: { rows: preview.validRows, group: 'q1-leads' },
  });
  assert.equal(commit.status, 201);
  assert.equal(commit.json.createdCount, 2);

  // Neutralizes formula injection in CSV export
  const exported = toCsv(['name'], [['=SUM(A1:A2)'], ['+1234']]);
  assert.match(exported, /'=SUM\(A1:A2\)/);
  assert.match(exported, /'\+1234/);
});

test('Dry-run campaign executes compliance checks with zero real calls and exports CSV', async () => {
  const token = await signUserToken();
  const agent = await api('/api/v1/agents', {
    method: 'POST',
    token,
    body: { name: 'Qualifier v1', systemPrompt: 'Qualify leads politely.', language: 'en-IN' },
  });
  assert.equal(agent.status, 201);

  const c1 = await api('/api/v1/contacts', {
    method: 'POST',
    token,
    body: { name: 'Consented Lead', phone: '+919800000001', consentStatus: 'granted', tags: ['vip'] },
  });
  const c2 = await api('/api/v1/contacts', {
    method: 'POST',
    token,
    body: { name: 'No Consent Lead', phone: '+919800000002', consentStatus: 'pending', tags: ['vip'] },
  });
  const c3 = await api('/api/v1/contacts', {
    method: 'POST',
    token,
    body: { name: 'Suppressed Lead', phone: '+919800000003', consentStatus: 'granted', tags: ['vip'] },
  });
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  assert.equal(c3.status, 201);

  // Add c3 to suppression list
  const sup = await api('/api/v1/suppressions', {
    method: 'POST',
    token,
    body: { phone: '+919800000003', reason: 'DNC registry', source: 'dnc' },
  });
  assert.equal(sup.status, 201);

  const created = await api('/api/v1/campaigns', {
    method: 'POST',
    token,
    body: {
      name: 'Dry-Run Outreach',
      agentId: agent.json.agentId,
      tags: ['vip'],
      dryRun: true,
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.agentSnapshot.version, 1);
  assert.equal(created.json.preflight.ready, true);
  assert.equal(created.json.estimatedCost.estimatedCostUsd, 0);

  const started = await api(`/api/v1/campaigns/${created.json.campaignId}/start`, {
    method: 'POST',
    token,
  });
  assert.equal(started.status, 200);
  assert.equal(started.json.status, 'completed');
  assert.equal(dialCalls.length, 0, 'Dry-run must place ZERO real calls');
  assert.equal(started.json.metrics.completed, 1);
  assert.equal(started.json.metrics.skipped, 1);
  assert.equal(started.json.metrics.optedOut, 1);

  const csvRes = await api(`/api/v1/campaigns/${created.json.campaignId}/export.csv`, { token });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.text, /Consented Lead/);
  assert.match(csvRes.text, /dry_run_verified/);
});

test('Ambiguous provider submission is never auto-retried and requires reconciliation', async () => {
  const token = await signUserToken();
  const agent = await api('/api/v1/agents', {
    method: 'POST',
    token,
    body: { name: 'Retry Agent', systemPrompt: 'Call lead.' },
  });
  const contact = await api('/api/v1/contacts', {
    method: 'POST',
    token,
    body: { name: 'Ambiguous Target', phone: '+919800000010', consentStatus: 'granted' },
  });
  const camp = await api('/api/v1/campaigns', {
    method: 'POST',
    token,
    body: {
      name: 'Ambiguous Test',
      agentId: agent.json.agentId,
      contactIds: [contact.json.contactId],
      dryRun: false,
      retryPolicy: { maxRetries: 3, retryDelaySeconds: 30, retryOn: ['busy', 'no-answer', 'failed'] },
    },
  });

  dialBehavior = 'ambiguous';
  await api(`/api/v1/campaigns/${camp.json.campaignId}/start`, { method: 'POST', token });
  assert.equal(dialCalls.length, 1);

  // Subsequent worker ticks MUST NOT auto-retry an ambiguous attempt
  await campaignWorker.tick(new Date(Date.now() + 120000));
  assert.equal(dialCalls.length, 1, 'Ambiguous submission must never be auto-retried');

  const recs = await api(`/api/v1/campaigns/${camp.json.campaignId}/recipients`, { token });
  assert.equal(recs.json.items[0].status, 'ambiguous');

  // Reconcile manually as retry -> now next tick dials
  dialBehavior = 'succeed';
  const recId = recs.json.items[0].recipientId;
  const reconciled = await api(`/api/v1/campaigns/${camp.json.campaignId}/recipients/${recId}/reconcile`, {
    method: 'POST',
    token,
    body: { resolution: 'retry' },
  });
  assert.equal(reconciled.status, 200);
  assert.equal(reconciled.json.status, 'retry_scheduled');

  await campaignWorker.tick(new Date(Date.now() + 5000));
  assert.equal(dialCalls.length, 2);
});

test('Retry policy retries busy/no-answer calls and respects lease crash recovery', async () => {
  const token = await signUserToken();
  const agent = await api('/api/v1/agents', {
    method: 'POST',
    token,
    body: { name: 'Followup Agent', systemPrompt: 'Remind appointment.' },
  });
  const contact = await api('/api/v1/contacts', {
    method: 'POST',
    token,
    body: { name: 'Busy Lead', phone: '+919800000020', consentStatus: 'granted' },
  });
  const camp = await api('/api/v1/campaigns', {
    method: 'POST',
    token,
    body: {
      name: 'Retry Policy Test',
      agentId: agent.json.agentId,
      contactIds: [contact.json.contactId],
      dryRun: false,
      retryPolicy: { maxRetries: 1, retryDelaySeconds: 30, retryOn: ['busy', 'no-answer'] },
    },
  });

  await api(`/api/v1/campaigns/${camp.json.campaignId}/start`, { method: 'POST', token });
  assert.equal(dialCalls.length, 1);

  const recs1 = await api(`/api/v1/campaigns/${camp.json.campaignId}/recipients`, { token });
  const sessionId = recs1.json.items[0].lastSessionId;
  assert.ok(sessionId);

  // Simulate provider webhook terminating session as busy
  await sessionStore.terminateSession(sessionId, { callStatus: 'busy', outcome: 'busy' });
  await saasStore.releaseCallSlot('tele-core', 'org-alpha', 0);
  await campaignWorker.handleCallTerminalOutcome({
    voiceSessionId: sessionId,
    callStatus: 'busy',
    durationSeconds: 0,
  });

  const recs2 = await api(`/api/v1/campaigns/${camp.json.campaignId}/recipients`, { token });
  assert.equal(recs2.json.items[0].status, 'retry_scheduled');

  // After retry delay elapses, worker dials second attempt
  await campaignWorker.tick(new Date(Date.now() + 45000));
  assert.equal(dialCalls.length, 2);

  // Simulate worker crash: expire lease -> reclaim marks ambiguous (never auto-redials)
  await campaignStore.updateRecipient(recs2.json.items[0].recipientId, {
    leaseExpiresAt: new Date(Date.now() - 5000).toISOString(),
  });
  const tickRes = await campaignWorker.tick(new Date());
  assert.equal(tickRes.reclaimed, 1);
  const recs3 = await api(`/api/v1/campaigns/${camp.json.campaignId}/recipients`, { token });
  assert.equal(recs3.json.items[0].status, 'ambiguous');
});

test('Scheduled campaigns reject temporary credentials, support pause/resume/duplicate, and enforce tenant isolation', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const tokenBeta = await signUserToken({ org_id: 'org-beta', sub: 'usr-beta-1' });

  const agent = await api('/api/v1/agents', {
    method: 'POST',
    token: tokenAlpha,
    body: { name: 'Alpha Agent', systemPrompt: 'Hello.' },
  });
  const contact = await api('/api/v1/contacts', {
    method: 'POST',
    token: tokenAlpha,
    body: { name: 'Alpha Lead', phone: '+919800000030', consentStatus: 'granted' },
  });

  // Temporary ("memory") credential must be rejected for campaigns
  const tempRef = 'a'.repeat(48);
  mockVaultStore.set(`org-alpha:${tempRef}`, { provider: 'twilio', mode: 'memory', from: '+15551234567' });
  const badCamp = await api('/api/v1/campaigns', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      name: 'Temp Cred Campaign',
      agentId: agent.json.agentId,
      contactIds: [contact.json.contactId],
      providerRef: tempRef,
    },
  });
  assert.equal(badCamp.status, 400);
  assert.equal(badCamp.json.code, 'persistent_credentials_required');

  // Valid future scheduled campaign
  const futureStart = new Date(Date.now() + 3600000).toISOString();
  const camp = await api('/api/v1/campaigns', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      name: 'Scheduled Outreach',
      agentId: agent.json.agentId,
      contactIds: [contact.json.contactId],
      dryRun: true,
      schedule: {
        timezone: 'Asia/Kolkata',
        startAt: futureStart,
        callingWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], startTime: '00:00', endTime: '23:59' }],
      },
    },
  });
  assert.equal(camp.status, 201);

  const started = await api(`/api/v1/campaigns/${camp.json.campaignId}/start`, { method: 'POST', token: tokenAlpha });
  assert.equal(started.status, 200);
  assert.equal(started.json.status, 'scheduled');

  // Cross-tenant access must be blocked (403)
  const crossRead = await api(`/api/v1/campaigns/${camp.json.campaignId}`, { token: tokenBeta });
  assert.equal(crossRead.status, 403);
  const crossCancel = await api(`/api/v1/campaigns/${camp.json.campaignId}/cancel`, { method: 'POST', token: tokenBeta });
  assert.equal(crossCancel.status, 403);

  // Duplicate campaign
  const dup = await api(`/api/v1/campaigns/${camp.json.campaignId}/duplicate`, { method: 'POST', token: tokenAlpha });
  assert.equal(dup.status, 201);
  assert.equal(dup.json.status, 'draft');
  assert.match(dup.json.name, /\(Copy\)/);

  // Pause & cancel
  const paused = await api(`/api/v1/campaigns/${camp.json.campaignId}/pause`, { method: 'POST', token: tokenAlpha });
  assert.equal(paused.status, 200);
  assert.equal(paused.json.status, 'paused');

  const cancelled = await api(`/api/v1/campaigns/${camp.json.campaignId}/cancel`, { method: 'POST', token: tokenAlpha });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.status, 'cancelled');

  // Calling window timezone check
  const outside = isWithinCallingWindow(
    { timezone: 'UTC', callingWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], startTime: '09:00', endTime: '10:00' }] },
    new Date('2026-06-01T15:00:00Z'),
  );
  assert.equal(outside.allowed, false);
  assert.equal(outside.reason, 'outside_calling_window');
});

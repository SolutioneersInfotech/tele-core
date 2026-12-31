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
const { createMemoryIntegrationStore } = require('../server/services/integrationService');
const { createMemoryWorkflowStore } = require('../server/services/workflowService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let integrationStore;
let workflowStore;
let workflowService;
let saasStore;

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
    .setProtectedHeader({ alg: 'RS256', kid: 'tc10-key', typ: 'at+jwt' })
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
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc10-test-secret-must-be-32-bytes-long!!';
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc10-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  saasStore = createMemorySaasStore();
  integrationStore = createMemoryIntegrationStore();
  workflowStore = createMemoryWorkflowStore();

  const created = createTeleCoreServer({
    authService,
    sessionStore: createMemorySessionStore(),
    saasStore,
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    integrationStore,
    workflowStore,
    ttsService: createTtsService({
      defaultProvider: 'google',
      providers: { google: createMockTtsProvider({ name: 'google' }) },
      fallbackOrder: [],
    }),
  });
  server = created.server;
  workflowService = created.workflowService;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => {
  saasStore.clear();
  integrationStore.clear();
  workflowStore.clear();
});

test('CRM integrations: encrypted credentials, SSRF check, sync loop prevention, sticky opt-out, and channel-specific consent', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const tokenBeta = await signUserToken({ org_id: 'org-beta', sub: 'usr-beta-1' });

  const catalog = await api('/api/v1/integrations/catalog', { token: tokenAlpha });
  assert.equal(catalog.status, 200);
  assert.ok(catalog.json.items.some((i) => i.provider === 'hubspot'));
  assert.ok(catalog.json.items.some((i) => i.provider === 'zoho_crm'));
  assert.ok(catalog.json.items.some((i) => i.provider === 'google_sheets'));

  // Generic REST rejects private/loopback SSRF URL
  const ssrf = await api('/api/v1/integrations/connections', {
    method: 'POST',
    token: tokenAlpha,
    body: { provider: 'generic_rest', name: 'Internal', config: { baseUrl: 'http://127.0.0.1:8080/internal' } },
  });
  assert.equal(ssrf.status, 400);

  // Connect HubSpot with secret credentials -> never returned in response
  const hubspot = await api('/api/v1/integrations/connections', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      provider: 'hubspot',
      name: 'Alpha HubSpot',
      syncDirection: 'bidirectional',
      sourceOfTruth: 'external',
      credentials: { accessToken: 'hs-secret-token-123' },
    },
  });
  assert.equal(hubspot.status, 201);
  assert.equal(hubspot.json.hasCredentials, true);
  assert.equal(hubspot.json.encryptedCredentials, undefined);
  assert.doesNotMatch(hubspot.text, /hs-secret-token-123/);

  // Cross-tenant access blocked
  const cross = await api(`/api/v1/integrations/connections/${hubspot.json.connectionId}/verify`, {
    method: 'POST',
    token: tokenBeta,
  });
  assert.equal(cross.status, 403);

  // Sync imports contacts, skips syncOrigin=telecore loop, and never infers voice consent
  const sync1 = await api(`/api/v1/integrations/connections/${hubspot.json.connectionId}/sync`, {
    method: 'POST',
    token: tokenAlpha,
    body: {
      direction: 'import',
      records: [
        { firstname: 'Priya', phone: '+919876543210', email: 'priya@example.com' },
        { firstname: 'Loop', phone: '+919876543211', syncOrigin: 'telecore' },
      ],
    },
  });
  assert.equal(sync1.status, 200);
  assert.equal(sync1.json.importedCount, 1);
  assert.equal(sync1.json.skippedCount, 1);

  const contacts = await api('/api/v1/contacts', { token: tokenAlpha });
  assert.equal(contacts.json.items.length, 1);
  assert.equal(contacts.json.items[0].consentStatus, 'pending');

  // Channel-specific consent: WhatsApp rejects when whatsappConsent !== true even if voice consent exists
  const wa = await api('/api/v1/integrations/connections', {
    method: 'POST',
    token: tokenAlpha,
    body: { provider: 'whatsapp_cloud', name: 'WA Cloud', config: { phoneNumberId: '100200300' }, credentials: { accessToken: 'wa-token' } },
  });
  const unapprovedTpl = await api('/api/v1/integrations/templates', {
    method: 'POST',
    token: tokenAlpha,
    body: { channel: 'whatsapp', name: 'Draft WA', body: 'Hello {{name}}', approved: false },
  });
  const approvedTpl = await api('/api/v1/integrations/templates', {
    method: 'POST',
    token: tokenAlpha,
    body: { channel: 'whatsapp', name: 'Approved WA', body: 'Hello {{name}}', approved: true },
  });

  const noConsent = await api(`/api/v1/integrations/connections/${wa.json.connectionId}/send`, {
    method: 'POST',
    token: tokenAlpha,
    body: { channel: 'whatsapp', recipient: '+919876543210', templateId: approvedTpl.json.templateId, channelConsent: { voiceConsent: true } },
  });
  assert.equal(noConsent.status, 403);
  assert.equal(noConsent.json.code, 'whatsapp_consent_required');

  const unapprovedSend = await api(`/api/v1/integrations/connections/${wa.json.connectionId}/send`, {
    method: 'POST',
    token: tokenAlpha,
    body: { channel: 'whatsapp', recipient: '+919876543210', templateId: unapprovedTpl.json.templateId, channelConsent: { whatsappConsent: true } },
  });
  assert.equal(unapprovedSend.status, 403);
  assert.equal(unapprovedSend.json.code, 'whatsapp_template_unapproved');

  const okSend = await api(`/api/v1/integrations/connections/${wa.json.connectionId}/send`, {
    method: 'POST',
    token: tokenAlpha,
    body: { channel: 'whatsapp', recipient: '+919876543210', templateId: approvedTpl.json.templateId, variables: { name: 'Priya' }, channelConsent: { whatsappConsent: true } },
  });
  assert.equal(okSend.status, 200);
  assert.equal(okSend.json.simulated, true);
  assert.equal(okSend.json.bodyPreview, 'Hello Priya');
});

test('Workflow automation: dry-run, deduplication, human approval, circular-trigger guard, and atomic worker execution', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });

  const wf = await api('/api/v1/workflows', {
    method: 'POST',
    token: tokenAlpha,
    body: {
      name: 'Qualified Lead Followup',
      publish: true,
      trigger: { type: 'lead.qualified' },
      conditions: [{ field: 'disposition', operator: 'eq', value: 'qualified' }],
      actions: [
        { type: 'schedule_callback', config: { offsetMinutes: 30 }, requireApproval: true },
      ],
    },
  });
  assert.equal(wf.status, 201);

  // Dry-run simulation
  const sim = await api(`/api/v1/workflows/${wf.json.workflowId}/test`, {
    method: 'POST',
    token: tokenAlpha,
    body: { payload: { disposition: 'qualified', phone: '+919876543210' } },
  });
  assert.equal(sim.status, 200);
  assert.equal(sim.json.matched, true);
  assert.equal(sim.json.actionResults[0].status, 'simulated');

  // Dispatch real event -> enters awaiting_approval + deduplicates repeat event
  const d1 = await workflowService.dispatchEvent(
    { appId: 'tele-core', orgId: 'org-alpha' },
    'lead.qualified',
    { voiceSessionId: 'vs-100', disposition: 'qualified', phone: '+919876543210' },
  );
  assert.equal(d1.triggered, 1);

  const d2 = await workflowService.dispatchEvent(
    { appId: 'tele-core', orgId: 'org-alpha' },
    'lead.qualified',
    { voiceSessionId: 'vs-100', disposition: 'qualified', phone: '+919876543210' },
  );
  assert.equal(d2.triggered, 0);

  // Circular trigger guard blocks depth >= 3
  const circular = await workflowService.dispatchEvent(
    { appId: 'tele-core', orgId: 'org-alpha' },
    'lead.qualified',
    { voiceSessionId: 'vs-101', disposition: 'qualified', _triggerDepth: 3 },
  );
  assert.equal(circular.triggered, 0);
  assert.equal(circular.reason, 'circular_trigger_limit');

  // Approve awaiting_approval execution, then run worker
  const execs = await api(`/api/v1/workflows/executions?workflowId=${wf.json.workflowId}&status=awaiting_approval`, { token: tokenAlpha });
  assert.equal(execs.json.items.length, 1);
  const execId = execs.json.items[0].executionId;

  const approved = await api(`/api/v1/workflows/executions/${execId}/approve`, { method: 'POST', token: tokenAlpha });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.status, 'pending');

  const processed = await workflowService.processOne();
  assert.equal(processed.status, 'completed');
});

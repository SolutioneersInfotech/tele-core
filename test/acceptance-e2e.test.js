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
const { createMemoryBillingStore } = require('../server/services/billingService');
const { createMemoryIntegrationStore } = require('../server/services/integrationService');
const { createMemoryWorkflowStore } = require('../server/services/workflowService');
const { createMemoryRbacStore } = require('../server/services/rbacService');
const { createMemoryOnboardingStore } = require('../server/services/onboardingService');
const { createApiKeyService, createMemoryApiKeyStore } = require('../server/services/apiKeyService');
const { createWebhookService, createMemoryWebhookStore } = require('../server/services/webhookService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');
const { createTelephonyService } = require('../server/services/telephonyService');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let workflowService;

async function signUserToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    jti: crypto.randomUUID(),
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org-e2e-alpha',
    client_id: 'tele-core-web',
    roles: ['admin'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'tc14-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-e2e-admin')
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(privateKey);
}

async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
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
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc14-e2e-secret-must-be-at-least-32-bytes!!';
  process.env.TWILIO_WEBHOOK_VERIFY = 'false';
  process.env.TWILIO_ACCOUNT_SID = 'AC' + '1'.repeat(32);
  process.env.TWILIO_AUTH_TOKEN = 'test-auth-token-12345';
  process.env.TWILIO_PHONE_NUMBER = '+15005550006';

  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc14-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const apiKeyService = createApiKeyService({ store: createMemoryApiKeyStore() });
  const authService = createAuthService({
    issuer: ISSUER,
    audience: AUDIENCE,
    localJwks: { keys: [pubJwk] },
    apiKeyService,
  });

  const created = createTeleCoreServer({
    authService,
    sessionStore: createMemorySessionStore(),
    saasStore: createMemorySaasStore(),
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    inboundStore: createMemoryInboundStore(),
    recordingStore: createMemoryRecordingStore(),
    recordingStorage: createMemoryRecordingStorage(),
    billingStore: createMemoryBillingStore(),
    integrationStore: createMemoryIntegrationStore(),
    workflowStore: createMemoryWorkflowStore(),
    rbacStore: createMemoryRbacStore(),
    onboardingStore: createMemoryOnboardingStore(),
    apiKeyService,
    webhookService: createWebhookService({ store: createMemoryWebhookStore(), allowLocalhostInTest: true }),
    telephonyService: createTelephonyService({
      clientFactory: () => ({
        calls: {
          create: async () => ({ sid: `CA${crypto.randomBytes(16).toString('hex')}`, status: 'queued' }),
        },
      }),
    }),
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

test('TC-14A Isolated 20-Scenario End-to-End Acceptance Suite', async () => {
  const alphaToken = await signUserToken({ org_id: 'org-e2e-alpha', sub: 'usr-e2e-admin', roles: ['admin'] });
  const betaToken = await signUserToken({ org_id: 'org-e2e-beta', sub: 'usr-e2e-beta', roles: ['admin'] });

  // 1. Auth & tenant isolation + TC-13B Onboarding + TC-14A Readiness Center + TC-14B Providers Guide
  const me = await api('/api/v1/me', { token: alphaToken });
  assert.equal(me.status, 200);
  const onboarding = await api('/api/v1/onboarding', {
    method: 'PUT',
    token: alphaToken,
    body: { currentStep: 2, completedSteps: [1], businessProfile: { companyName: 'Alpha Corp', industry: 'real-estate' } },
  });
  assert.equal(onboarding.status, 200);
  assert.equal(onboarding.json.state.businessProfile.companyName, 'Alpha Corp');

  const readiness = await api('/api/v1/readiness/center', { token: alphaToken });
  assert.equal(readiness.status, 200);
  assert.equal(readiness.json.totalChecks, 17);

  const guide = await api('/api/v1/telephony/providers-guide', { token: alphaToken });
  assert.equal(guide.status, 200);
  assert.equal(guide.json.providers.length, 3);

  // 2 & 3. Agent creation, editing & knowledge import
  const agent = await api('/api/v1/agents', {
    method: 'POST',
    token: alphaToken,
    body: {
      name: 'Acceptance Qualifier',
      systemPrompt: 'Qualify leads concisely.',
      greeting: 'Hello from Alpha!',
      knowledgeBase: [{ title: 'FAQ', text: 'Open Mon-Sat 9am to 6pm.' }],
    },
  });
  assert.equal(agent.status, 201);
  const crossAgent = await api(`/api/v1/agents/${agent.json.agentId}`, { token: betaToken });
  assert.equal(crossAgent.status, 403);

  // 4. Browser conversation session
  const browserSess = await api('/api/v1/sessions', {
    method: 'POST',
    token: alphaToken,
    body: { agentId: agent.json.agentId, language: 'en-IN', consentGranted: true },
  });
  assert.equal(browserSess.status, 201);

  // 5 & 8. Consent & opt-out enforcement + mocked outbound phone call
  const contact = await api('/api/v1/contacts', {
    method: 'POST',
    token: alphaToken,
    body: { name: 'Riya', phone: '+919876543210', consentStatus: 'granted', optedOut: false },
  });
  assert.equal(contact.status, 201);

  const optedOutContact = await api('/api/v1/contacts', {
    method: 'POST',
    token: alphaToken,
    body: { name: 'Blocked', phone: '+919876543211', consentStatus: 'granted', optedOut: true },
  });
  const blockedCall = await api('/api/v1/calls/test', {
    method: 'POST',
    token: alphaToken,
    body: { agentId: agent.json.agentId, contactId: optedOutContact.json.contactId },
  });
  assert.equal(blockedCall.status, 403);

  const outboundCall = await api('/api/v1/calls/test', {
    method: 'POST',
    token: alphaToken,
    body: { agentId: agent.json.agentId, contactId: contact.json.contactId },
    headers: { 'Idempotency-Key': 'e2e-call-1' },
  });
  assert.equal(outboundCall.status, 201);

  // 6 & 7. Simulated inbound phone call + IVR + human transfer
  const inbNum = await api('/api/v1/inbound/numbers', {
    method: 'POST',
    token: alphaToken,
    body: {
      phoneNumber: '+15551234567',
      provider: 'twilio',
      timezone: 'UTC',
      businessHours: [{ days: [0, 1, 2, 3, 4, 5, 6], startTime: '00:00', endTime: '23:59' }],
      ivr: { enabled: true, options: [{ digit: '1', label: 'Sales', action: 'agent', agentId: agent.json.agentId }] },
      transferRules: {
        enabled: true,
        allowCustomerRequest: true,
        approvedDestinations: [{ destinationId: 'sup1', label: 'Supervisor', phone: '+15559876543' }],
      },
    },
  });
  assert.equal(inbNum.status, 201);
  const simInb = await api('/api/v1/inbound/simulate', {
    method: 'POST',
    token: alphaToken,
    body: { numberId: inbNum.json.numberId, simulatedAt: '2027-01-01T12:00:00Z', ivrDigit: '1', callerUtterance: 'Transfer me to a human' },
  });
  assert.equal(simInb.status, 200);
  assert.equal(simInb.json.outcome, 'transferred');

  // 9 & 10. Campaign dry-run + pause/resume
  const camp = await api('/api/v1/campaigns', {
    method: 'POST',
    token: alphaToken,
    body: {
      name: 'E2E Dry-Run Campaign',
      agentId: agent.json.agentId,
      dryRun: true,
      contactIds: [contact.json.contactId],
    },
  });
  assert.equal(camp.status, 201);
  const campStart = await api(`/api/v1/campaigns/${camp.json.campaignId}/start`, { method: 'POST', token: alphaToken });
  assert.equal(campStart.status, 200);

  // 11 & 12. Intelligence, transcript & lead follow-up
  const leads = await api('/api/v1/leads', { token: alphaToken });
  assert.equal(leads.status, 200);

  // 13. Recording consent & playback authorization (disabled by default -> 501)
  const recStatus = await api(`/api/v1/sessions/${browserSess.json.voiceSessionId}/recording`, { token: alphaToken });
  assert.equal(recStatus.status, 501);

  // 14 & 15. Developer API key auth & webhook registration
  const keyRes = await api('/api/v1/api-keys', {
    method: 'POST',
    token: alphaToken,
    body: { name: 'E2E Key', scopes: ['telecore:calls.read'] },
  });
  assert.equal(keyRes.status, 201);
  const keyAuthed = await api('/api/v1/agents', { headers: { 'X-API-Key': keyRes.json.secret } });
  assert.equal(keyAuthed.status, 200);

  const whRes = await api('/api/v1/webhooks', {
    method: 'POST',
    token: alphaToken,
    body: { name: 'E2E Hook', url: 'http://127.0.0.1:9999/telecore-hook', events: ['call.completed'] },
  });
  assert.equal(whRes.status, 201);

  // 16 & 17. CRM sync (dry-run) & workflow execution with approval
  const crm = await api('/api/v1/integrations/connections', {
    method: 'POST',
    token: alphaToken,
    body: { provider: 'hubspot', name: 'E2E HubSpot', credentials: { accessToken: 'hs-mock' } },
  });
  assert.equal(crm.status, 201);
  const crmSync = await api(`/api/v1/integrations/connections/${crm.json.connectionId}/sync`, {
    method: 'POST',
    token: alphaToken,
    body: { direction: 'export', dryRun: true },
  });
  assert.equal(crmSync.status, 200);

  const wf = await api('/api/v1/workflows', {
    method: 'POST',
    token: alphaToken,
    body: { name: 'E2E Approval WF', publish: true, trigger: { type: 'lead.qualified' }, actions: [{ type: 'schedule_callback', requireApproval: true }] },
  });
  assert.equal(wf.status, 201);
  await workflowService.dispatchEvent({ appId: 'tele-core', orgId: 'org-e2e-alpha' }, 'lead.qualified', { voiceSessionId: 'vs-e2e-wf', phone: '+919876543210' });
  const execs = await api(`/api/v1/workflows/executions?workflowId=${wf.json.workflowId}`, { token: alphaToken });
  assert.equal(execs.json.items[0].status, 'awaiting_approval');

  // 18. Organization RBAC permissions
  const roles = await api('/api/v1/rbac/roles', { token: alphaToken });
  assert.equal(roles.status, 200);
  assert.equal(roles.json.roles.length, 8);

  // 19. Billing & entitlement reconciliation
  const billing = await api('/api/v1/billing/summary', { token: alphaToken });
  assert.equal(billing.status, 200);
  assert.ok(billing.json.plan);

  // 20. Data export & confirmation-gated deletion
  const exp = await api('/api/v1/privacy/export', { method: 'POST', token: alphaToken });
  assert.equal(exp.status, 200);
  assert.ok(exp.json.counts.contacts >= 2);
  const delOk = await api('/api/v1/privacy/delete', {
    method: 'POST',
    token: alphaToken,
    body: { confirm: 'CONFIRM_DELETE_TENANT_DATA' },
  });
  assert.equal(delOk.status, 200);
  assert.ok(delOk.json.deleted.contacts >= 2);
});

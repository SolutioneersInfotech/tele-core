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
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let saasStore;
let sessionStore;
let campaignStore;
let intelligenceStore;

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
    .setProtectedHeader({ alg: 'RS256', kid: 'tc05-key', typ: 'at+jwt' })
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
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc05-test-secret-must-be-32-bytes-long!!';

  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc05-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  sessionStore = createMemorySessionStore();
  saasStore = createMemorySaasStore();
  campaignStore = createMemoryCampaignStore();
  intelligenceStore = createMemoryIntelligenceStore();
  const ttsService = createTtsService({
    defaultProvider: 'google',
    providers: { google: createMockTtsProvider({ name: 'google' }) },
    fallbackOrder: [],
  });

  const created = createTeleCoreServer({
    authService,
    sessionStore,
    saasStore,
    campaignStore,
    intelligenceStore,
    ttsService,
  });
  server = created.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => {
  intelligenceStore.clear();
  campaignStore.clear();
  saasStore.clear();
  sessionStore.clear();
});

test('Post-call intelligence reuses TC-02 rolling analysis, upserts lead, and never infers consent', async () => {
  const token = await signUserToken();
  const agent = await api('/api/v1/agents', {
    method: 'POST',
    token,
    body: {
      name: 'Sales Qualifier',
      systemPrompt: 'Qualify leads.',
      extractionSchema: [
        { key: 'budget', label: 'Budget', type: 'string' },
        { key: 'timeline', label: 'Timeline', type: 'string' },
      ],
    },
  });
  assert.equal(agent.status, 201);

  const contact = await api('/api/v1/contacts', {
    method: 'POST',
    token,
    body: { name: 'Meera Nair', phone: '+919811112222', company: 'Beta Corp', consentStatus: 'pending' },
  });
  assert.equal(contact.status, 201);

  const { session } = await sessionStore.createSession({
    appId: 'tele-core',
    orgId: 'org-alpha',
    ownerUserId: 'usr-alpha-1',
    createdByClientId: 'tele-core-web',
    direction: 'outbound',
    agentId: agent.json.agentId,
    contactId: contact.json.contactId,
    toNumber: '+919811112222',
    carrier: 'twilio',
    callStatus: 'completed',
    status: 'ended',
    durationSeconds: 120,
    consentGranted: true,
  });
  await sessionStore.updateSession(session.voiceSessionId, {
    carrierCost: { amount: 0.08, currency: 'USD' },
  });

  await saasStore.appendTurn({
    voiceSessionId: session.voiceSessionId,
    appId: 'tele-core',
    orgId: 'org-alpha',
    role: 'user',
    text: 'Sounds great, let us book a demo. Budget is 50k.',
  });
  await saasStore.appendTurn({
    voiceSessionId: session.voiceSessionId,
    appId: 'tele-core',
    orgId: 'org-alpha',
    role: 'assistant',
    text: 'Wonderful, I will schedule that for you.',
    intent: 'book_demo',
    entities: {
      budget: '50k',
      analysis: {
        sentiment: 'positive',
        summary: 'Caller wants to book a demo with 50k budget.',
      },
    },
  });

  const intelRes = await api(`/api/v1/sessions/${session.voiceSessionId}/intelligence`, { token });
  assert.equal(intelRes.status, 200);
  assert.equal(intelRes.json.source, 'reused_rolling_analysis');
  assert.equal(intelRes.json.disposition, 'qualified');
  assert.equal(intelRes.json.sentiment, 'positive');
  assert.equal(intelRes.json.extractedFields.budget, '50k');
  assert.equal(intelRes.json.extractedFields.timeline, null);

  // Consent on contact MUST NOT be inferred or upgraded from AI analysis
  const contactAfter = await api(`/api/v1/contacts`, { token });
  const meera = contactAfter.json.items.find((c) => c.contactId === contact.json.contactId);
  assert.equal(meera.consentStatus, 'pending');

  // Lead was upserted & notes work
  const leadsRes = await api('/api/v1/leads?qualificationStatus=qualified', { token });
  assert.equal(leadsRes.status, 200);
  assert.equal(leadsRes.json.total, 1);
  const leadId = leadsRes.json.items[0].leadId;

  const noteRes = await api(`/api/v1/leads/${leadId}/notes`, {
    method: 'POST',
    token,
    body: { text: 'Assigned to enterprise AE.' },
  });
  assert.equal(noteRes.status, 201);
  assert.equal(noteRes.json.lead.notes.length, 1);

  // Analytics keeps estimated USD and actual carrier costs separate
  const analyticsRes = await api('/api/v1/analytics', { token });
  assert.equal(analyticsRes.status, 200);
  assert.equal(analyticsRes.json.summary.callsAttempted, 1);
  assert.equal(analyticsRes.json.summary.qualifiedLeads, 1);
  assert.equal(analyticsRes.json.costs.estimated.currency, 'USD');
  assert.equal(analyticsRes.json.costs.actualByCurrency.USD, 0.08);
  assert.equal(analyticsRes.json.costs.hasActualCarrierCosts, true);

  // CSV export
  const csvRes = await api('/api/v1/sessions/export.csv', { token });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.text, /qualified/);
});

test('Manual do_not_call disposition immediately suppresses future calls and preserves tenant isolation', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const tokenBeta = await signUserToken({ org_id: 'org-beta', sub: 'usr-beta-1' });

  const contact = await api('/api/v1/contacts', {
    method: 'POST',
    token: tokenAlpha,
    body: { name: 'Opt Out User', phone: '+919822223333', consentStatus: 'granted' },
  });

  const { session } = await sessionStore.createSession({
    appId: 'tele-core',
    orgId: 'org-alpha',
    ownerUserId: 'usr-alpha-1',
    createdByClientId: 'tele-core-web',
    direction: 'outbound',
    contactId: contact.json.contactId,
    toNumber: '+919822223333',
    callStatus: 'completed',
    status: 'ended',
    durationSeconds: 30,
    consentGranted: true,
  });

  // Trigger intelligence & lead creation
  await api(`/api/v1/sessions/${session.voiceSessionId}/intelligence`, { token: tokenAlpha });

  // Cross-tenant intelligence access must be forbidden
  const cross = await api(`/api/v1/sessions/${session.voiceSessionId}/intelligence`, { token: tokenBeta });
  assert.equal(cross.status, 403);

  // Mark do_not_call manually -> must immediately suppress phone & revoke contact opt-out
  const updated = await api(`/api/v1/sessions/${session.voiceSessionId}/intelligence`, {
    method: 'PUT',
    token: tokenAlpha,
    body: { disposition: 'do_not_call' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.disposition, 'do_not_call');

  const suppressed = await campaignStore.isSuppressed('tele-core', 'org-alpha', '+919822223333');
  assert.equal(suppressed, true);

  const contactsAfter = await api('/api/v1/contacts', { token: tokenAlpha });
  const c = contactsAfter.json.items.find((x) => x.contactId === contact.json.contactId);
  assert.equal(c.optedOut, true);
});

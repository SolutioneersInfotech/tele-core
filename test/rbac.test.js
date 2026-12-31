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
const { createMemoryRbacStore, redactMetadata } = require('../server/services/rbacService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let rbacStore;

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
    .setProtectedHeader({ alg: 'RS256', kid: 'tc11-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-owner-1')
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
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc11-test-secret-must-be-32-bytes-long!!';
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc11-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  rbacStore = createMemoryRbacStore();

  const created = createTeleCoreServer({
    authService,
    sessionStore: createMemorySessionStore(),
    saasStore: createMemorySaasStore(),
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    rbacStore,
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
  rbacStore.clear();
});

test('TC-11: 8 RBAC roles, invitations, last-owner protection, ownership transfer, viewer restriction, and audit redaction', async () => {
  const ownerToken = await signUserToken({ sub: 'usr-owner-1', org_id: 'org-alpha', roles: ['admin'] });
  const viewerToken = await signUserToken({ sub: 'usr-viewer-2', org_id: 'org-alpha', roles: ['member'] });

  // 1. Verify all 8 roles exposed
  const rolesRes = await api('/api/v1/rbac/roles', { token: ownerToken });
  assert.equal(rolesRes.status, 200);
  assert.equal(rolesRes.json.roles.length, 8);

  // 2. Bootstrap owner & verify last-owner protection
  const membersRes = await api('/api/v1/org/members', { token: ownerToken });
  assert.equal(membersRes.status, 200);
  assert.equal(membersRes.json.items.length, 1);
  const ownerMemberId = membersRes.json.items[0].memberId;

  const suspendLastOwner = await api(`/api/v1/org/members/${ownerMemberId}`, {
    method: 'PUT',
    token: ownerToken,
    body: { status: 'suspended' },
  });
  assert.equal(suspendLastOwner.status, 409);
  assert.equal(suspendLastOwner.json.code, 'last_owner_protected');

  // 3. Invite viewer -> accept invitation -> verify viewer blocked from team:write
  const invRes = await api('/api/v1/org/invitations', {
    method: 'POST',
    token: ownerToken,
    body: { email: 'viewer@alpha.test', role: 'viewer' },
    headers: { 'X-Correlation-Id': 'corr-invite-1' },
  });
  assert.equal(invRes.status, 201);
  assert.ok(invRes.json.inviteToken);

  const acceptRes = await api('/api/v1/org/invitations/accept', {
    method: 'POST',
    token: viewerToken,
    body: { token: invRes.json.inviteToken },
  });
  assert.equal(acceptRes.status, 200);
  assert.equal(acceptRes.json.role, 'viewer');

  const viewerWriteDenied = await api('/api/v1/teams', {
    method: 'POST',
    token: viewerToken,
    body: { name: 'Unauthorized Team' },
  });
  assert.equal(viewerWriteDenied.status, 403);
  assert.equal(viewerWriteDenied.json.code, 'insufficient_org_permission');

  // Product route RBAC enforcement: viewer cannot create agents
  const viewerAgentDenied = await api('/api/v1/agents', {
    method: 'POST',
    token: viewerToken,
    body: { name: 'Blocked Agent', systemPrompt: 'Blocked' },
  });
  assert.equal(viewerAgentDenied.status, 403);
  assert.equal(viewerAgentDenied.json.code, 'insufficient_org_permission');

  // Self-transfer ownership must be rejected
  const selfTransfer = await api('/api/v1/org/transfer-ownership', {
    method: 'POST',
    token: ownerToken,
    body: { targetMemberId: ownerMemberId },
  });
  assert.equal(selfTransfer.status, 400);
  assert.equal(selfTransfer.json.code, 'cannot_transfer_to_self');

  // 4. Transfer ownership to second member -> previous owner becomes administrator
  const transferRes = await api('/api/v1/org/transfer-ownership', {
    method: 'POST',
    token: ownerToken,
    body: { targetMemberId: acceptRes.json.memberId },
  });
  assert.equal(transferRes.status, 200);
  assert.equal(transferRes.json.newOwner.role, 'owner');
  assert.equal(transferRes.json.previousOwner.role, 'administrator');

  // 5. Audit logs recorded with correlation ID & sensitive keys redacted
  const audits = await api('/api/v1/audit-logs', { token: ownerToken });
  assert.equal(audits.status, 200);
  assert.ok(audits.json.items.some((a) => a.action === 'member.invited' && a.correlationId === 'corr-invite-1'));
  assert.ok(audits.json.items.some((a) => a.action === 'org.ownership_transferred'));

  const redacted = redactMetadata({ apiKey: 'sk-123', nested: { authToken: 'secret' }, safe: 'ok' });
  assert.equal(redacted.apiKey, '[REDACTED]');
  assert.equal(redacted.nested.authToken, '[REDACTED]');
  assert.equal(redacted.safe, 'ok');
});

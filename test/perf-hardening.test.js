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
const { createMemoryWorkflowStore } = require('../server/services/workflowService');
const { createCircuitBreaker } = require('../server/services/observabilityService');
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let saasStore;
let sessionStore;
let workflowService;
let observabilityService;

async function signUserToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    jti: crypto.randomUUID(),
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org-perf',
    client_id: 'tele-core-web',
    roles: ['admin'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
    ...overrides,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'tc12-key', typ: 'at+jwt' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(overrides.sub || 'usr-perf-admin')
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
  return { status: res.status, json, headers: res.headers };
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc12-test-secret-must-be-32-bytes-long!!';
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc12-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  saasStore = createMemorySaasStore();
  sessionStore = createMemorySessionStore();

  const created = createTeleCoreServer({
    authService,
    sessionStore,
    saasStore,
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    rbacStore: createMemoryRbacStore(),
    workflowStore: createMemoryWorkflowStore(),
    ttsService: createTtsService({
      defaultProvider: 'google',
      providers: { google: createMockTtsProvider({ name: 'google' }) },
      fallbackOrder: [],
    }),
  });
  server = created.server;
  workflowService = created.workflowService;
  observabilityService = created.observabilityService;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test('TC-12 Hardening: security headers, correlation ID, admin-only health details, circuit breaker, and privacy export/delete', async () => {
  const adminToken = await signUserToken({ sub: 'usr-perf-admin', roles: ['admin'] });
  const nonAdminToken = await signUserToken({ sub: 'usr-regular', roles: ['member'] });

  // 1. Security headers + X-Correlation-Id
  const health = await api('/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.ok(health.headers.get('x-correlation-id'));

  // 2. Admin-only system health details
  const denied = await api('/api/v1/system/health-details', { token: nonAdminToken });
  assert.equal(denied.status, 403);
  const allowed = await api('/api/v1/system/health-details', { token: adminToken });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.status, 'ok');
  assert.ok(allowed.json.http.totalRequests >= 2);

  // 3. Circuit breaker trips after threshold and recovers after cooldown
  const cb = createCircuitBreaker({ name: 'mock-tts', failureThreshold: 2, cooldownMs: 25 });
  await assert.rejects(() => cb.execute(async () => { throw new Error('boom1'); }));
  await assert.rejects(() => cb.execute(async () => { throw new Error('boom2'); }));
  assert.equal(cb.status().state, 'open');
  await assert.rejects(() => cb.execute(async () => 'ok'), /circuit breaker/i);
  await new Promise((r) => setTimeout(r, 35));
  const recovered = await cb.execute(async () => 'recovered');
  assert.equal(recovered, 'recovered');
  assert.equal(cb.status().state, 'closed');

  // 4. Privacy data export & confirmation-gated deletion
  await api('/api/v1/contacts', {
    method: 'POST',
    token: adminToken,
    body: { name: 'Privacy User', phone: '+919876543210', consentStatus: 'granted' },
  });
  const exp = await api('/api/v1/privacy/export', { method: 'POST', token: adminToken });
  assert.equal(exp.status, 200);
  assert.equal(exp.json.counts.contacts, 1);

  const badDel = await api('/api/v1/privacy/delete', { method: 'POST', token: adminToken, body: { confirm: 'WRONG' } });
  assert.equal(badDel.status, 400);

  const okDel = await api('/api/v1/privacy/delete', {
    method: 'POST',
    token: adminToken,
    body: { confirm: 'CONFIRM_DELETE_TENANT_DATA' },
  });
  assert.equal(okDel.status, 200);
  assert.equal(okDel.json.deleted.contacts, 1);
});

test('TC-12 Isolated Performance Benchmarks: concurrent sessions, multi-worker queue claims, and 500-contact dataset', async () => {
  const adminToken = await signUserToken({ sub: 'usr-perf-admin', roles: ['admin'] });

  // 1. 25 concurrent simulated voice sessions
  const t0 = performance.now();
  const sessResults = await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      api('/api/v1/sessions', {
        method: 'POST',
        token: adminToken,
        body: { externalSessionId: `perf-sess-${i}`, language: 'en-IN', consentGranted: true },
      }),
    ),
  );
  const sessMs = Number((performance.now() - t0).toFixed(1));
  assert.ok(sessResults.every((r) => r.status === 201));

  // 2. Multi-worker atomic workflow claim (20 jobs claimed concurrently by 4 workers -> zero duplicate claims)
  const wf = await api('/api/v1/workflows', {
    method: 'POST',
    token: adminToken,
    body: { name: 'Perf WF', publish: true, trigger: { type: 'call.completed' }, actions: [{ type: 'add_contact_tags', config: { tag: 'done' } }] },
  });
  assert.equal(wf.status, 201);
  for (let i = 0; i < 20; i++) {
    await workflowService.dispatchEvent({ appId: 'tele-core', orgId: 'org-perf' }, 'call.completed', { voiceSessionId: `wf-job-${i}` });
  }
  const t1 = performance.now();
  const claimedIds = [];
  const workerLoop = async () => {
    while (true) {
      const done = await workflowService.processOne();
      if (!done) break;
      claimedIds.push(done.executionId);
    }
  };
  await Promise.all([workerLoop(), workerLoop(), workerLoop(), workerLoop()]);
  const queueMs = Number((performance.now() - t1).toFixed(1));
  assert.equal(claimedIds.length, 20);
  assert.equal(new Set(claimedIds).size, 20);

  // 3. Large contact dataset (500 contacts) + pagination
  const t2 = performance.now();
  const ctx = { flow: 'user', appId: 'tele-core', orgId: 'org-perf', userId: 'usr-perf-admin', isAdmin: true };
  for (let i = 0; i < 500; i++) {
    await saasStore.createContact(ctx, {
      name: `Contact ${i}`,
      phone: `+9190000${String(10000 + i)}`,
      consentStatus: 'granted',
    });
  }
  const importMs = Number((performance.now() - t2).toFixed(1));
  const pageRes = await api('/api/v1/contacts?limit=50&offset=0', { token: adminToken });
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.json.items.length, 50);

  // 4. Orphaned session reconciliation
  const rec = await observabilityService.reconcileOrphanedSessions(sessionStore, 0);
  assert.ok(typeof rec.reconciled === 'number');

  console.log(
    JSON.stringify({
      tc12_perf_results: {
        concurrent_25_sessions_ms: sessMs,
        multi_worker_20_jobs_ms: queueMs,
        duplicate_claims: claimedIds.length - new Set(claimedIds).size,
        contacts_500_insert_ms: importMs,
      },
    }),
  );
});

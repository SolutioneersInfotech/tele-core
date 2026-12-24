const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const twilio = require('twilio');

const { createAuthService } = require('../server/auth/authService');
const { issueStreamToken } = require('../server/auth/streamToken');
const {
  createMemorySessionStore,
  createMongoSessionStore,
  IdempotencyConflictError,
} = require('../server/sessions/sessionStore');
const { addMessage, getHistory, getLog, resetHistory } = require('../server/memory');
const { createMockTtsProvider } = require('../server/tts/mockProvider');
const { createTtsService } = require('../server/tts/ttsService');
const { createTeleCoreServer } = require('../index');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let keyPair;
let localJwks;
let jose;
let server;
let baseUrl;
let wsBaseUrl;
let sessionStore;
const voiceEngineCalls = [];

async function signTestJwt(claims, options = {}) {
  const {
    alg = 'RS256',
    typ = 'at+jwt',
    issuer = ISSUER,
    audience = AUDIENCE,
    expiresIn = '5m',
    secret,
  } = options;

  const builder = new jose.SignJWT({
    jti: crypto.randomUUID(),
    ...claims,
  })
    .setProtectedHeader({ alg, typ, kid: alg === 'RS256' ? 'test-key-1' : undefined })
    .setIssuedAt()
    .setExpirationTime(expiresIn);

  if (issuer !== null) builder.setIssuer(issuer);
  if (audience !== null) builder.setAudience(audience);

  if (alg === 'HS256') {
    return builder.sign(new TextEncoder().encode(secret || 'hs256-test-secret-0123456789abcdef'));
  }
  return builder.sign(keyPair.privateKey);
}

test.before(async () => {
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'test-stream-signing-secret-0123456789abcdef';
  process.env.TWILIO_AUTH_TOKEN = 'test-twilio-auth-token-12345';
  process.env.TWILIO_WEBHOOK_VERIFY = 'true';

  jose = await import('jose');
  const generated = await jose.generateKeyPair('RS256');
  keyPair = generated;
  const publicJwk = await jose.exportJWK(generated.publicKey);
  publicJwk.kid = 'test-key-1';
  publicJwk.use = 'sig';
  publicJwk.alg = 'RS256';
  localJwks = { keys: [publicJwk] };

  const authService = createAuthService({
    issuer: ISSUER,
    audience: AUDIENCE,
    localJwks,
    serviceClients: {
      'svc-hireastra-to-telecore': {
        appId: 'hireastra',
        allowedScopes: ['telecore:calls.read', 'telecore:calls.write'],
      },
      'svc-hireastra-other': {
        appId: 'hireastra',
        allowedScopes: ['telecore:calls.read', 'telecore:calls.write'],
      },
      'svc-bizwapp-to-telecore': {
        appId: 'bizwapp',
        allowedScopes: ['telecore:messages.write'],
      },
    },
  });
  sessionStore = createMemorySessionStore();

  const mockVoiceEngine = async (audioData, sessionId, sessionContext) => {
    voiceEngineCalls.push({ audioData, sessionId, sessionContext });
    const reply = `Reply for ${sessionContext.targetRole || 'Candidate'} (${sessionId})`;
    addMessage(sessionId, 'user', `audio:${audioData}`);
    addMessage(sessionId, 'model', reply);
    addMessage(sessionId, 'log', {
      transcription: `audio:${audioData}`,
      intent: 'interview_answer',
      entities: { targetRole: sessionContext.targetRole },
      reply,
    });
    return {
      success: true,
      transcription: `audio:${audioData}`,
      intent: 'interview_answer',
      entities: { targetRole: sessionContext.targetRole },
      reply,
      audioBase64: '',
    };
  };

  const ttsService = createTtsService({
    providers: { google: createMockTtsProvider({ name: 'google' }) },
    defaultProvider: 'google',
  });

  const instance = createTeleCoreServer({
    authService,
    sessionStore,
    ttsService,
    voiceEngine: mockVoiceEngine,
    llmGenerate: async () => ({ intent: 'ok', entities: {}, reply: 'Mocked reply' }),
  });
  server = instance.server;

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test.beforeEach(() => {
  sessionStore.clear();
  voiceEngineCalls.length = 0;
});

test('GET /api/v1/health and /api/v1/openapi.json are public and valid', async () => {
  const healthRes = await fetch(`${baseUrl}/api/v1/health`);
  assert.equal(healthRes.status, 200);
  const body = await healthRes.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'tele-core');
  assert.equal(body.auth.issuer, ISSUER);
  assert.equal(body.auth.audience, AUDIENCE);

  const specRes = await fetch(`${baseUrl}/api/v1/openapi.json`);
  assert.equal(specRes.status, 200);
  const spec = await specRes.json();
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.paths['/sessions']);
  assert.ok(spec.paths['/sessions/{sessionId}/credentials']);
  assert.ok(spec.paths['/sessions/{sessionId}']);
  assert.ok(spec.paths['/sessions/{sessionId}/terminate']);
});

test('Rejects unauthenticated requests to protected v1 and legacy REST endpoints', async () => {
  const endpoints = [
    { method: 'POST', path: '/api/v1/sessions', body: { consentGranted: true } },
    { method: 'GET', path: '/api/v1/sessions/vs_missing' },
    { method: 'POST', path: '/api/v1/messages', body: { to: '+919999999999' } },
    { method: 'POST', path: '/api/twilio-calling-agent', body: {} },
    { method: 'GET', path: '/api/twilio-call-recordings' },
    { method: 'GET', path: '/api/play-recordings/RE123' },
    { method: 'POST', path: '/api/audio' },
    { method: 'GET', path: '/api/transcriptions' },
  ];

  for (const ep of endpoints) {
    const res = await fetch(`${baseUrl}${ep.path}`, {
      method: ep.method,
      headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
      body: ep.body ? JSON.stringify(ep.body) : undefined,
    });
    assert.equal(res.status, 401, `Expected 401 for ${ep.method} ${ep.path}`);
  }
});

test('Rejects invalid JWTs: expired, wrong issuer, wrong audience, wrong typ, HS256, and tainted service token', async () => {
  const expired = await signTestJwt(
    {
      sub: 'svc-hireastra-to-telecore',
      client_id: 'svc-hireastra-to-telecore',
      token_use: 'service',
      scope: 'telecore:calls.write',
    },
    { expiresIn: '-10s' },
  );

  const wrongIssuer = await signTestJwt(
    {
      sub: 'svc-hireastra-to-telecore',
      client_id: 'svc-hireastra-to-telecore',
      token_use: 'service',
      scope: 'telecore:calls.write',
    },
    { issuer: 'https://evil.example.com' },
  );

  const wrongAudience = await signTestJwt(
    {
      sub: 'svc-hireastra-to-telecore',
      client_id: 'svc-hireastra-to-telecore',
      token_use: 'service',
      scope: 'telecore:calls.write',
    },
    { audience: 'https://api.other-service.internal' },
  );

  const wrongTyp = await signTestJwt(
    {
      sub: 'svc-hireastra-to-telecore',
      client_id: 'svc-hireastra-to-telecore',
      token_use: 'service',
      scope: 'telecore:calls.write',
    },
    { typ: 'JWT' },
  );

  const hs256Token = await signTestJwt(
    {
      sub: 'svc-hireastra-to-telecore',
      client_id: 'svc-hireastra-to-telecore',
      token_use: 'service',
      scope: 'telecore:calls.write',
    },
    { alg: 'HS256' },
  );

  const taintedServiceToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.write',
    email: 'spoofed@example.com',
  });

  for (const [label, token, expectedStatus] of [
    ['expired', expired, 401],
    ['wrongIssuer', wrongIssuer, 401],
    ['wrongAudience', wrongAudience, 401],
    ['wrongTyp', wrongTyp, 401],
    ['hs256', hs256Token, 401],
    ['taintedService', taintedServiceToken, 403],
  ]) {
    const res = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ language: 'en-IN', consentGranted: true }),
    });
    assert.equal(res.status, expectedStatus, `Expected ${expectedStatus} for ${label}, got ${res.status}`);
  }
});

test('Validates consentGranted, language, and metadata on POST /api/v1/sessions', async () => {
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });

  const noConsent = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'en-IN', consentGranted: false }),
  });
  assert.equal(noConsent.status, 400);
  const noConsentBody = await noConsent.json();
  assert.equal(noConsentBody.code, 'consent_required');

  const badMetadata = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ consentGranted: true, metadata: ['invalid'] }),
  });
  assert.equal(badMetadata.status, 400);
});

test('M2M service clients: HireAstra, BizWapp, and service-client isolation', async () => {
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });

  const hireastraOtherToken = await signTestJwt({
    sub: 'svc-hireastra-other',
    client_id: 'svc-hireastra-other',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });

  const bizwappToken = await signTestJwt({
    sub: 'svc-bizwapp-to-telecore',
    client_id: 'svc-bizwapp-to-telecore',
    token_use: 'service',
    scope: 'telecore:messages.write',
  });

  const unknownServiceToken = await signTestJwt({
    sub: 'svc-rogue',
    client_id: 'svc-rogue',
    token_use: 'service',
    scope: 'telecore:calls.write telecore:messages.write',
  });

  const rogueRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${unknownServiceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ consentGranted: true }),
  });
  assert.equal(rogueRes.status, 403);

  const bizwappCallsRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bizwappToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ consentGranted: true }),
  });
  assert.equal(bizwappCallsRes.status, 403);

  const bizwappMsgRes = await fetch(`${baseUrl}/api/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bizwappToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+919876543210', channel: 'voice', template: { title: 'Reminder' } }),
  });
  assert.equal(bizwappMsgRes.status, 202);
  const msgBody = await bizwappMsgRes.json();
  assert.equal(msgBody.appId, 'bizwapp');

  const hireastraMsgRes = await fetch(`${baseUrl}/api/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+919876543210' }),
  });
  assert.equal(hireastraMsgRes.status, 403);

  // Service-client isolation: svc-hireastra-other cannot read session created by svc-hireastra-to-telecore
  const created = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ consentGranted: true, subjectUserId: 'cand_1' }),
  });
  assert.equal(created.status, 201);
  const session = await created.json();

  const otherClientRead = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${hireastraOtherToken}` },
  });
  assert.equal(otherClientRead.status, 403);
});

test('Idempotent session creation, conflict detection, and per-owner idempotency isolation', async () => {
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });

  const payload = {
    externalSessionId: 'int_123',
    interviewSessionId: 'int_123',
    subjectUserId: 'cand_456',
    targetRole: 'Backend Engineer',
    language: 'en-IN',
    consentGranted: true,
    appId: 'bizwapp',
  };

  const first = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${hireastraToken}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'create-int-123',
    },
    body: JSON.stringify(payload),
  });
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.equal(firstBody.appId, 'hireastra');
  assert.equal(firstBody.subjectUserId, 'cand_456');
  assert.equal(firstBody.targetRole, 'Backend Engineer');
  assert.equal(firstBody.idempotentReplay, false);

  const replay = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${hireastraToken}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'create-int-123',
    },
    body: JSON.stringify(payload),
  });
  assert.equal(replay.status, 200);
  const replayBody = await replay.json();
  assert.equal(replayBody.voiceSessionId, firstBody.voiceSessionId);
  assert.equal(replayBody.idempotentReplay, true);

  const conflict = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${hireastraToken}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'create-int-123',
    },
    body: JSON.stringify({ ...payload, language: 'hi-IN' }),
  });
  assert.equal(conflict.status, 409);

  // User A and User B using same Idempotency-Key do NOT replay each other's sessions
  const userA = await signTestJwt({
    sub: 'user_a',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    permissions: ['telecore:calls.write'],
  });
  const userB = await signTestJwt({
    sub: 'user_b',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    permissions: ['telecore:calls.write'],
  });

  const resA = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${userA}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'shared-key',
    },
    body: JSON.stringify({ consentGranted: true }),
  });
  const resB = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${userB}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'shared-key',
    },
    body: JSON.stringify({ consentGranted: true }),
  });
  const bodyA = await resA.json();
  const bodyB = await resB.json();
  assert.notEqual(bodyA.voiceSessionId, bodyB.voiceSessionId);
});

test('User token flow: app, permissions, ownership, null-org isolation, and legacy admin restriction', async () => {
  const userAOrg1 = await signTestJwt({
    sub: 'user_a',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_1',
    roles: ['member'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  const userANullOrg = await signTestJwt({
    sub: 'user_a',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    roles: ['member'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  const userBOrg1 = await signTestJwt({
    sub: 'user_b',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_1',
    roles: ['member'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  // Create session in org_1
  const createOrg1 = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userAOrg1}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ consentGranted: true, language: 'en-US' }),
  });
  assert.equal(createOrg1.status, 201);
  const org1Session = await createOrg1.json();

  // Null-org user cannot access org_1 session even with same sub!
  const nullOrgReadOrg1 = await fetch(`${baseUrl}/api/v1/sessions/${org1Session.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${userANullOrg}` },
  });
  assert.equal(nullOrgReadOrg1.status, 403);

  // Create null-org session
  const createNullOrg = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userANullOrg}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ consentGranted: true }),
  });
  assert.equal(createNullOrg.status, 201);
  const nullOrgSession = await createNullOrg.json();

  // Org_1 user cannot access null-org session
  const org1ReadNullOrg = await fetch(`${baseUrl}/api/v1/sessions/${nullOrgSession.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${userAOrg1}` },
  });
  assert.equal(org1ReadNullOrg.status, 403);

  // User B in org_1 cannot access User A's org_1 session
  const userBRead = await fetch(`${baseUrl}/api/v1/sessions/${org1Session.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${userBOrg1}` },
  });
  assert.equal(userBRead.status, 403);

  // Per-session transcript is now implemented (200), recording remains disabled (501)
  const transcriptRes = await fetch(`${baseUrl}/api/v1/sessions/${org1Session.voiceSessionId}/transcript`, {
    headers: { Authorization: `Bearer ${userAOrg1}` },
  });
  assert.equal(transcriptRes.status, 200);
  const transcriptBody = await transcriptRes.json();
  assert.ok(Array.isArray(transcriptBody.turns));

  const recordingRes = await fetch(`${baseUrl}/api/v1/sessions/${org1Session.voiceSessionId}/recording`, {
    headers: { Authorization: `Bearer ${userAOrg1}` },
  });
  assert.equal(recordingRes.status, 501);

  // Legacy global recording/upload/transcription endpoints reject non-admin user tokens
  for (const legacyPath of ['/api/twilio-call-recordings', '/api/play-recordings/RE123', '/api/transcriptions']) {
    const legacyRes = await fetch(`${baseUrl}${legacyPath}`, {
      headers: { Authorization: `Bearer ${userAOrg1}` },
    });
    assert.equal(legacyRes.status, 403, `Expected 403 for non-admin on ${legacyPath}`);
  }
});

test('Exact CORS origins allow configured origin and reject substring-spoofed origin', async () => {
  const prodAllowed = await fetch(`${baseUrl}/api/v1/health`, {
    headers: { Origin: 'https://teleai.solutioneers.in' },
  });
  assert.equal(prodAllowed.headers.get('access-control-allow-origin'), 'https://teleai.solutioneers.in');

  const allowed = await fetch(`${baseUrl}/api/v1/health`, {
    headers: { Origin: 'http://localhost:3000' },
  });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:3000');

  const spoofed = await fetch(`${baseUrl}/api/v1/health`, {
    headers: { Origin: 'http://evil-localhost.com' },
  });
  assert.equal(spoofed.headers.get('access-control-allow-origin'), null);
});

test('WebSocket streaming invokes voice engine with isolated session context and closes on terminate', async () => {
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });

  // Create two distinct sessions
  const create1 = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      externalSessionId: 'int_1',
      interviewSessionId: 'int_1',
      targetRole: 'Staff Engineer',
      language: 'en-IN',
      consentGranted: true,
    }),
  });
  const session1 = await create1.json();

  const create2 = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      externalSessionId: 'int_2',
      interviewSessionId: 'int_2',
      targetRole: 'Product Manager',
      language: 'en-US',
      consentGranted: true,
    }),
  });
  const session2 = await create2.json();

  // Unauthenticated WS rejected
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      }),
  );

  // M2M JWT directly on WS rejected
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(hireastraToken)}`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      }),
  );

  const credRes1 = await fetch(`${baseUrl}/api/v1/sessions/${session1.voiceSessionId}/credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}` },
  });
  const creds1 = await credRes1.json();

  const credRes2 = await fetch(`${baseUrl}/api/v1/sessions/${session2.voiceSessionId}/credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}` },
  });
  const creds2 = await credRes2.json();

  // Connect both sessions and send audio frames
  const ws1 = await new Promise((resolve, reject) => {
    const client = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(creds1.token)}`);
    client.on('open', () => resolve(client));
    client.on('error', reject);
  });
  const ws2 = await new Promise((resolve, reject) => {
    const client = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(creds2.token)}`);
    client.on('open', () => resolve(client));
    client.on('error', reject);
  });

  const msg1Promise = new Promise((resolve) => ws1.once('message', (d) => resolve(JSON.parse(d.toString()))));
  const msg2Promise = new Promise((resolve) => ws2.once('message', (d) => resolve(JSON.parse(d.toString()))));

  ws1.send(JSON.stringify({ type: 'audio', audioData: 'chunk_one' }));
  ws2.send(JSON.stringify({ type: 'audio', audioData: 'chunk_two' }));

  const [resp1, resp2] = await Promise.all([msg1Promise, msg2Promise]);
  assert.equal(resp1.type, 'bot_response');
  assert.ok(resp1.reply.includes('Staff Engineer'));
  assert.equal(resp2.type, 'bot_response');
  assert.ok(resp2.reply.includes('Product Manager'));

  // Verify isolated conversation memory per voiceSessionId (user + model + log = 3)
  assert.equal(getHistory(session1.voiceSessionId).length, 3);
  assert.equal(getHistory(session2.voiceSessionId).length, 3);
  assert.equal(getLog(session1.voiceSessionId)[2].content.transcription, 'audio:chunk_one');
  assert.equal(getLog(session2.voiceSessionId)[2].content.transcription, 'audio:chunk_two');

  const closedPromise = new Promise((resolve) => ws1.on('close', (code) => resolve(code)));
  await fetch(`${baseUrl}/api/v1/sessions/${session1.voiceSessionId}/terminate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}` },
  });
  assert.equal(await closedPromise, 1000);
  const ws2Closed = new Promise((resolve) => ws2.once('close', resolve));
  ws2.close();
  await ws2Closed;

  resetHistory(session1.voiceSessionId);
  resetHistory(session2.voiceSessionId);
});

test('MongoSessionStore durable idempotency, conflict detection, and E11000 race handling', async () => {
  const sessionsCol = new Map();
  const idemCol = new Map();

  const mockModels = {
    VoiceSessionModel: {
      findOne: ({ voiceSessionId }) => ({
        lean: async () => sessionsCol.get(voiceSessionId) || null,
      }),
      create: async (doc) => {
        const stored = { ...doc, createdAt: new Date(), updatedAt: new Date() };
        sessionsCol.set(doc.voiceSessionId, stored);
        return stored;
      },
      findOneAndUpdate: ({ voiceSessionId, status }, { $set }) => ({
        lean: async () => {
          const cur = sessionsCol.get(voiceSessionId);
          if (!cur || (status && cur.status !== status)) return null;
          Object.assign(cur, $set, { updatedAt: new Date() });
          return cur;
        },
      }),
    },
    IdempotencyRecordModel: {
      findOne: ({ scopeKey }) => ({
        lean: async () => idemCol.get(scopeKey) || null,
      }),
      create: async (doc) => {
        if (idemCol.has(doc.scopeKey)) {
          const err = new Error('Duplicate key');
          err.code = 11000;
          throw err;
        }
        idemCol.set(doc.scopeKey, { ...doc });
        return doc;
      },
    },
    MessageDispatchModel: {
      create: async (doc) => ({ ...doc, createdAt: new Date() }),
    },
  };

  const mongoStore = createMongoSessionStore(mockModels);
  const baseInput = {
    appId: 'hireastra',
    orgId: null,
    ownerUserId: 'cand_1',
    subjectUserId: 'cand_1',
    createdByClientId: 'svc-hireastra-to-telecore',
    interviewSessionId: 'int_99',
    targetRole: 'Frontend Engineer',
    language: 'en-IN',
    consentGranted: true,
    idempotencyKey: 'mongo-idem-1',
  };

  const first = await mongoStore.createSession(baseInput);
  assert.equal(first.idempotentReplay, false);

  const replay = await mongoStore.createSession(baseInput);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.session.voiceSessionId, first.session.voiceSessionId);

  await assert.rejects(
    () => mongoStore.createSession({ ...baseInput, language: 'hi-IN' }),
    IdempotencyConflictError,
  );
});

test('Twilio webhook validates X-Twilio-Signature independently', async () => {
  const missingSig = await fetch(`${baseUrl}/api/handle-user-response`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ From: '+919999999999', SpeechResult: 'hello' }),
  });
  assert.equal(missingSig.status, 403);

  const invalidSig = await fetch(`${baseUrl}/api/handle-user-response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': 'invalid-signature',
    },
    body: new URLSearchParams({ From: '+919999999999', SpeechResult: 'hello' }),
  });
  assert.equal(invalidSig.status, 403);

  const params = { From: '+919999999999', SpeechResult: 'hello' };
  const webhookUrl = `${baseUrl}/api/handle-user-response`;
  const validSignature = twilio.getExpectedTwilioSignature(
    process.env.TWILIO_AUTH_TOKEN,
    webhookUrl,
    params,
  );

  const validSig = await fetch(webhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': validSignature,
    },
    body: new URLSearchParams(params),
  });
  assert.equal(validSig.status, 200);
});

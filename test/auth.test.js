const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const twilio = require('twilio');

const { createAuthService } = require('../server/auth/authService');
const { issueStreamToken } = require('../server/auth/streamToken');
const { createSessionStore } = require('../server/sessions/sessionStore');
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
  });
  sessionStore = createSessionStore();

  const instance = createTeleCoreServer({ authService, sessionStore });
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
    await new Promise((resolve) => server.close(resolve));
  }
});

test.beforeEach(() => {
  sessionStore.clear();
});

test('GET /api/v1/health is public and reports auth configuration', async () => {
  const res = await fetch(`${baseUrl}/api/v1/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'tele-core');
  assert.equal(body.auth.issuer, ISSUER);
  assert.equal(body.auth.audience, AUDIENCE);
});

test('Rejects unauthenticated requests to protected v1 and legacy REST endpoints', async () => {
  const endpoints = [
    { method: 'POST', path: '/api/v1/sessions', body: {} },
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
      body: JSON.stringify({ language: 'en-IN' }),
    });
    assert.equal(res.status, expectedStatus, `Expected ${expectedStatus} for ${label}, got ${res.status}`);
  }
});

test('M2M service clients: HireAstra and BizWapp scope and client registry enforcement', async () => {
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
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

  // Unknown service client rejected
  const rogueRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${unknownServiceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(rogueRes.status, 403);

  // BizWapp cannot create voice sessions (lacks telecore:calls.write)
  const bizwappCallsRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bizwappToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(bizwappCallsRes.status, 403);

  // BizWapp CAN dispatch messages (has telecore:messages.write)
  const bizwappMsgRes = await fetch(`${baseUrl}/api/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bizwappToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+919876543210', channel: 'voice', template: { title: 'Reminder' } }),
  });
  assert.equal(bizwappMsgRes.status, 202);
  const msgBody = await bizwappMsgRes.json();
  assert.equal(msgBody.appId, 'bizwapp');

  // HireAstra cannot dispatch messages (lacks telecore:messages.write)
  const hireastraMsgRes = await fetch(`${baseUrl}/api/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+919876543210' }),
  });
  assert.equal(hireastraMsgRes.status, 403);
});

test('Idempotent session creation and conflict detection', async () => {
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });

  const payload = {
    externalSessionId: 'int_123',
    subjectUserId: 'cand_456',
    language: 'en-IN',
    // Spoofed appId in body must be ignored in favor of verified token appId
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
});

test('User token flow: app membership, permissions, resource ownership, and cross-app/tenant isolation', async () => {
  const wrongAppUser = await signTestJwt({
    sub: 'user_1',
    client_id: 'hireastra-web',
    token_use: 'access',
    app: 'hireastra',
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  const noPermUser = await signTestJwt({
    sub: 'user_1',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    permissions: ['telecore:calls.read'],
  });

  const userA = await signTestJwt({
    sub: 'user_a',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_1',
    roles: ['member'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  const userB = await signTestJwt({
    sub: 'user_b',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_1',
    roles: ['member'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  const org2Admin = await signTestJwt({
    sub: 'admin_org2',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_2',
    roles: ['admin'],
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  // Wrong app rejected
  const wrongAppRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${wrongAppUser}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(wrongAppRes.status, 403);

  // Missing write permission rejected
  const noPermRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${noPermUser}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(noPermRes.status, 403);

  // User A creates a session
  const createRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'en-US' }),
  });
  assert.equal(createRes.status, 201);
  const session = await createRes.json();
  assert.equal(session.ownerUserId, 'user_a');
  assert.equal(session.orgId, 'org_1');

  // User B (same org, different user) cannot read User A's session
  const userBRead = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${userB}` },
  });
  assert.equal(userBRead.status, 403);

  // Admin in org_2 cannot read org_1 session
  const crossTenantRead = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${org2Admin}` },
  });
  assert.equal(crossTenantRead.status, 403);

  // HireAstra M2M cannot read tele-core user session (cross-app isolation)
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });
  const crossAppRead = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${hireastraToken}` },
  });
  assert.equal(crossAppRead.status, 403);

  // User A can read their own session
  const userARead = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}`, {
    headers: { Authorization: `Bearer ${userA}` },
  });
  assert.equal(userARead.status, 200);
});

test('WebSocket upgrade requires valid short-lived session-bound credential and closes on terminate', async () => {
  const hireastraToken = await signTestJwt({
    sub: 'svc-hireastra-to-telecore',
    client_id: 'svc-hireastra-to-telecore',
    token_use: 'service',
    scope: 'telecore:calls.read telecore:calls.write',
  });

  const createRes = await fetch(`${baseUrl}/api/v1/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ externalSessionId: 'ws_test_1' }),
  });
  assert.equal(createRes.status, 201);
  const session = await createRes.json();

  // Unauthenticated WS rejected
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      }),
  );

  // Passing M2M JWT directly to WS rejected
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(hireastraToken)}`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      }),
  );

  // Expired stream token rejected
  const expiredStream = issueStreamToken({
    sessionId: session.voiceSessionId,
    appId: 'hireastra',
    ttlSeconds: -5,
  });
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(expiredStream.token)}`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      }),
  );

  // Issue valid session-bound credential
  const credRes = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}/credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}` },
  });
  assert.equal(credRes.status, 200);
  const creds = await credRes.json();
  assert.ok(creds.token);
  assert.ok(creds.endpointUrl.includes(creds.token));

  // Connect with valid stream credential
  const ws = await new Promise((resolve, reject) => {
    const client = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(creds.token)}`);
    client.on('open', () => resolve(client));
    client.on('error', reject);
  });

  const closedPromise = new Promise((resolve) => {
    ws.on('close', (code) => resolve(code));
  });

  // Terminate session -> closes active WS and blocks new credentials
  const termRes = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}/terminate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}` },
  });
  assert.equal(termRes.status, 200);
  const termBody = await termRes.json();
  assert.equal(termBody.status, 'ended');

  const closeCode = await closedPromise;
  assert.equal(closeCode, 1000);

  const postTermCredRes = await fetch(`${baseUrl}/api/v1/sessions/${session.voiceSessionId}/credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${hireastraToken}` },
  });
  assert.equal(postTermCredRes.status, 409);
});

test('Twilio webhook validates X-Twilio-Signature independently', async () => {
  // Missing signature -> 403
  const missingSig = await fetch(`${baseUrl}/api/handle-user-response`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ From: '+919999999999', SpeechResult: 'hello' }),
  });
  assert.equal(missingSig.status, 403);

  // Invalid signature -> 403
  const invalidSig = await fetch(`${baseUrl}/api/handle-user-response`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Twilio-Signature': 'invalid-signature',
    },
    body: new URLSearchParams({ From: '+919999999999', SpeechResult: 'hello' }),
  });
  assert.equal(invalidSig.status, 403);

  // Valid signature -> passes middleware (controller returns TwiML 200 even if TTS fails gracefully)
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

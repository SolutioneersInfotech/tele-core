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
const { createTtsService } = require('../server/tts/index');
const { createMockTtsProvider } = require('../server/tts/mockProvider');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let privateKey;
let server;
let baseUrl;
let sessionStore;
let recordingStore;
let recordingStorage;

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
    .setProtectedHeader({ alg: 'RS256', kid: 'tc08-key', typ: 'at+jwt' })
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
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('audio/')) {
    return { status: res.status, buffer: Buffer.from(await res.arrayBuffer()), headers: res.headers };
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, text, headers: res.headers };
}

test.before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'tc08-test-secret-must-be-32-bytes-long!!';

  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const pubJwk = await exportJWK(kp.publicKey);
  pubJwk.kid = 'tc08-key';
  pubJwk.use = 'sig';
  pubJwk.alg = 'RS256';

  const authService = createAuthService({ issuer: ISSUER, audience: AUDIENCE, localJwks: { keys: [pubJwk] } });
  sessionStore = createMemorySessionStore();
  recordingStore = createMemoryRecordingStore();
  recordingStorage = createMemoryRecordingStorage();

  const created = createTeleCoreServer({
    authService,
    sessionStore,
    saasStore: createMemorySaasStore(),
    campaignStore: createMemoryCampaignStore(),
    intelligenceStore: createMemoryIntelligenceStore(),
    inboundStore: createMemoryInboundStore(),
    recordingStore,
    recordingStorage,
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
  sessionStore.clear();
  recordingStore.clear();
  recordingStorage.clear();
});

test('Recording disabled by default, requires explicit consent, encrypts media, audits playback, and enforces tenant isolation', async () => {
  const tokenAlpha = await signUserToken({ org_id: 'org-alpha', sub: 'usr-alpha-1' });
  const tokenBeta = await signUserToken({ org_id: 'org-beta', sub: 'usr-beta-1' });

  const { session } = await sessionStore.createSession({
    appId: 'tele-core',
    orgId: 'org-alpha',
    ownerUserId: 'usr-alpha-1',
    createdByClientId: 'tele-core-web',
    direction: 'outbound',
    toNumber: '+919876543210',
    callStatus: 'completed',
    status: 'ended',
    durationSeconds: 45,
    consentGranted: true,
  });

  // 1. Disabled by default -> 501 recording_disabled
  const defRes = await api(`/api/v1/sessions/${session.voiceSessionId}/recording`, { token: tokenAlpha });
  assert.equal(defRes.status, 501);
  assert.equal(defRes.json.code, 'recording_disabled');

  // 2. Enable recording in tenant settings
  const enable = await api('/api/v1/recordings/settings', {
    method: 'PUT',
    token: tokenAlpha,
    body: { enabled: true, storageProvider: 'memory_test', retentionDays: 30, allowDownload: true },
  });
  assert.equal(enable.status, 200);
  assert.equal(enable.json.enabled, true);

  // 3. Ingest without explicit recording consent must fail (403)
  const rawAudio = Buffer.from('FAKE_MP3_AUDIO_BYTES_FOR_ENCRYPTION_TEST');
  const noConsent = await api(`/api/v1/sessions/${session.voiceSessionId}/recording/ingest`, {
    method: 'POST',
    token: tokenAlpha,
    body: { audioBase64: rawAudio.toString('base64'), contentType: 'audio/mpeg' },
  });
  assert.equal(noConsent.status, 403);
  assert.equal(noConsent.json.code, 'recording_consent_required');

  // 4. Grant explicit recording consent & ingest encrypted media
  const consent = await api(`/api/v1/sessions/${session.voiceSessionId}/recording/consent`, {
    method: 'POST',
    token: tokenAlpha,
    body: { consentGranted: true, evidence: 'Caller said yes to recording disclosure' },
  });
  assert.equal(consent.status, 200);
  assert.equal(consent.json.consentGranted, true);

  const ingested = await api(`/api/v1/sessions/${session.voiceSessionId}/recording/ingest`, {
    method: 'POST',
    token: tokenAlpha,
    body: { audioBase64: rawAudio.toString('base64'), contentType: 'audio/mpeg', durationSeconds: 45 },
  });
  assert.equal(ingested.status, 201);
  assert.equal(ingested.json.status, 'available');
  assert.equal(ingested.json.encrypted, true);

  // 5. Cross-tenant access must be blocked (403)
  const cross = await api(`/api/v1/sessions/${session.voiceSessionId}/recording`, { token: tokenBeta });
  assert.equal(cross.status, 403);

  // 6. Authorized playback returns short-lived signed URL & records audit entry
  const playback = await api(`/api/v1/sessions/${session.voiceSessionId}/recording`, { token: tokenAlpha });
  assert.equal(playback.status, 200);
  assert.ok(playback.json.playbackUrl);
  assert.ok(playback.json.auditLog.some((a) => a.action === 'playback_signed'));

  const mediaRes = await api(playback.json.playbackUrl);
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.buffer.toString(), rawAudio.toString());

  // 7. Unsigned/tampered media URL must be rejected (403)
  const tampered = await api(`/api/v1/recordings/${ingested.json.recordingId}/media?exp=9999999999&sig=bad`);
  assert.equal(tampered.status, 403);

  // 8. Delete recording purges media & audits deletion
  const del = await api(`/api/v1/sessions/${session.voiceSessionId}/recording`, { method: 'DELETE', token: tokenAlpha });
  assert.equal(del.status, 200);
  assert.equal(del.json.status, 'deleted');
});

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const twilio = require('twilio');

const { createAuthService } = require('../server/auth/authService');
const { createMemorySessionStore } = require('../server/sessions/sessionStore');
const { createMemorySaasStore } = require('../server/services/saasStore');
const { createMockTtsProvider } = require('../server/tts/mockProvider');
const { createTtsService } = require('../server/tts/ttsService');
const { createTelephonyService } = require('../server/services/telephonyService');
const { createTeleCoreServer } = require('../index');

const ISSUER = 'https://auth.solutioneers.in';
const AUDIENCE = 'https://api.tele-core.solutioneers.internal';

let keyPair;
let jose;
let server;
let baseUrl;
let sessionStore;
let saasStore;
const dialedCalls = [];

async function signTestJwt(claims) {
  return new jose.SignJWT({ jti: crypto.randomUUID(), ...claims })
    .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'saas-key-1' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .sign(keyPair.privateKey);
}

test.before(async () => {
  process.env.TELECORE_STREAM_SIGNING_SECRET = 'test-stream-signing-secret-0123456789abcdef';
  process.env.TWILIO_ACCOUNT_SID = 'AC_test_sid';
  process.env.TWILIO_AUTH_TOKEN = 'test-twilio-auth-token-12345';
  process.env.TWILIO_PHONE_NUMBER = '+15005550006';
  process.env.TWILIO_WEBHOOK_VERIFY = 'true';
  process.env.MAX_CONCURRENT_CALLS_PER_TENANT = '2';

  jose = await import('jose');
  keyPair = await jose.generateKeyPair('RS256');
  const publicJwk = await jose.exportJWK(keyPair.publicKey);
  publicJwk.kid = 'saas-key-1';
  publicJwk.use = 'sig';
  publicJwk.alg = 'RS256';

  const authService = createAuthService({
    issuer: ISSUER,
    audience: AUDIENCE,
    localJwks: { keys: [publicJwk] },
  });

  sessionStore = createMemorySessionStore();
  saasStore = createMemorySaasStore();
  const ttsService = createTtsService({
    providers: {
      google: createMockTtsProvider({ name: 'google' }),
      sarvam: createMockTtsProvider({ name: 'sarvam' }),
    },
    defaultProvider: 'google',
  });

  const telephonyService = createTelephonyService({
    clientFactory: () => ({
      calls: {
        create: async (opts) => {
          dialedCalls.push(opts);
          if (opts.to === '+919999900000') {
            throw new Error('Simulated carrier failure');
          }
          return { sid: `CA_${crypto.randomUUID().slice(0, 12)}`, status: 'queued' };
        },
      },
    }),
  });

  const llmGenerate = async ({ userText }) => ({
    intent: 'interested',
    entities: {},
    reply: `Thanks for saying "${userText}". Would Tuesday at 3 PM work for a demo?`,
    outcome: 'qualified',
  });

  const instance = createTeleCoreServer({
    authService,
    sessionStore,
    saasStore,
    ttsService,
    telephonyService,
    llmGenerate,
  });
  server = instance.server;

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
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
  saasStore.clear();
  dialedCalls.length = 0;
});

test('Tenant-scoped CRUD for agents (with versioning), contacts, and templates', async () => {
  const userA = await signTestJwt({
    sub: 'user_a',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_1',
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });
  const userB = await signTestJwt({
    sub: 'user_b',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_2',
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  // Create Agent
  const agRes = await fetch(`${baseUrl}/api/v1/agents`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Lead Qualifier',
      variables: { company: 'Acme' },
      knowledgeBase: [{ title: 'Policy', text: 'Free returns' }],
      personality: 'calm', speakingStyle: 'short sentences', llmProvider: 'gemini',
      useCase: 'lead_qualification',
      systemPrompt: 'Qualify inbound leads politely.',
      greeting: 'Hi! Calling from Acme.',
      language: 'en-IN',
      ttsProvider: 'google',
      objectives: ['Confirm budget', 'Book demo'],
    }),
  });
  assert.equal(agRes.status, 201);
  const agent = await agRes.json();
  assert.equal(agent.version, 1);

  // Update increments version
  const upRes = await fetch(`${baseUrl}/api/v1/agents/${agent.agentId}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ greeting: 'Hello! Calling from Acme.' }),
  });
  assert.equal(upRes.status, 200);
  assert.equal((await upRes.json()).version, 2);

  // Cross-tenant access rejected
  const crossRes = await fetch(`${baseUrl}/api/v1/agents/${agent.agentId}`, {
    headers: { Authorization: `Bearer ${userB}` },
  });
  assert.equal(crossRes.status, 403);

  const url = `${baseUrl}/api/v1/agents/${agent.agentId}`;
  const headers = { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' };
  const history = await (await fetch(url + '/versions', { headers })).json();
  const [prior] = history.items;
  assert.equal(prior.version, 1);
  assert.equal(prior.personality, 'calm');
  assert.deepEqual(prior.variables, { company: 'Acme' });
  assert.equal(prior.knowledgeBase[0].text, 'Free returns');
  assert.equal((await fetch(url + '/versions', { headers: { Authorization: `Bearer ${userB}` } })).status, 403);
  const put = body => fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
  assert.equal((await put({ ...prior, expectedVersion: 1 })).status, 409);
  assert.equal((await put({ variables: { constructor: 'bad' } })).status, 400);
  assert.equal((await put({ knowledgeBase: [{ title: 'bad', text: 'x'.repeat(16001) }] })).status, 400);
  const restored = await (await put({ ...prior, expectedVersion: 2 })).json();
  assert.equal(restored.version, 3);
  assert.equal(restored.greeting, agent.greeting);
  assert.equal(restored.revisions, undefined);

  // Create Contact & Template
  const ctRes = await fetch(`${baseUrl}/api/v1/contacts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Riya Sharma',
      phone: '+919876543210',
      consentStatus: 'granted',
    }),
  });
  assert.equal(ctRes.status, 201);

  const tplRes = await fetch(`${baseUrl}/api/v1/templates`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Demo Follow-up',
      type: 'customer_followup',
      callContext: 'Follow up on trial signup',
      questions: ['Did you test the dashboard?'],
      desiredOutcome: 'Schedule onboarding',
      agentId: agent.agentId,
    }),
  });
  assert.equal(tplRes.status, 201);
});

test('Outbound call lifecycle: consent/opt-out, duplicate guard, quotas, Twilio webhooks, and persistent transcript', async () => {
  const userA = await signTestJwt({
    sub: 'user_a',
    client_id: 'tele-core-web',
    token_use: 'access',
    app: 'tele-core',
    org_id: 'org_1',
    permissions: ['telecore:calls.read', 'telecore:calls.write'],
  });

  const agent = await (
    await fetch(`${baseUrl}/api/v1/agents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Appointment Bot', useCase: 'appointment_reminder', systemPrompt: 'Remind about appointment.' }),
    })
  ).json();

  const optedOutContact = await (
    await fetch(`${baseUrl}/api/v1/contacts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Opted Out', phone: '+919111111111', consentStatus: 'granted', optedOut: true }),
    })
  ).json();

  const validContact = await (
    await fetch(`${baseUrl}/api/v1/contacts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Aarav', phone: '+919222222222', consentStatus: 'granted' }),
    })
  ).json();

  // Opted-out contact blocked
  const blockedRes = await fetch(`${baseUrl}/api/v1/calls`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: agent.agentId, contactId: optedOutContact.contactId }),
  });
  assert.equal(blockedRes.status, 403);

  const savedToken = process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_AUTH_TOKEN;
  try {
    const unavailable = await fetch(`${baseUrl}/api/v1/calls/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.agentId, contactId: validContact.contactId }),
    });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).message, 'No Telephony Provider configured');
  } finally { process.env.TWILIO_AUTH_TOKEN = savedToken; }

  // Initiate real test call
  const callRes = await fetch(`${baseUrl}/api/v1/calls/test`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: agent.agentId, contactId: validContact.contactId }),
  });
  assert.equal(callRes.status, 201);
  const callSession = await callRes.json();
  assert.equal(callSession.isTestCall, true);
  assert.equal(callSession.callStatus, 'queued');
  assert.equal(dialedCalls.length, 1);

  // Duplicate active call to same number blocked
  const dupRes = await fetch(`${baseUrl}/api/v1/calls`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: agent.agentId, contactId: validContact.contactId }),
  });
  assert.equal(dupRes.status, 409);

  // Simulate Twilio voice entry webhook
  const voiceUrl = `${baseUrl}/api/twilio/voice?sessionId=${encodeURIComponent(callSession.voiceSessionId)}`;
  const voiceParams = { CallSid: callSession.providerCallSid };
  const voiceSig = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, voiceUrl, voiceParams);
  const voiceRes = await fetch(voiceUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': voiceSig },
    body: new URLSearchParams(voiceParams),
  });
  assert.equal(voiceRes.status, 200);
  assert.ok((await voiceRes.text()).includes('<Gather'));

  // Simulate user speech turn
  const turnUrl = `${baseUrl}/api/handle-user-response?sessionId=${encodeURIComponent(callSession.voiceSessionId)}`;
  const turnParams = { CallSid: callSession.providerCallSid, SpeechResult: 'Yes, I am interested' };
  const turnSig = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, turnUrl, turnParams);
  const turnRes = await fetch(turnUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': turnSig },
    body: new URLSearchParams(turnParams),
  });
  assert.equal(turnRes.status, 200);

  // Simulate Twilio status callback completed
  const statusUrl = `${baseUrl}/api/twilio/status-callback?sessionId=${encodeURIComponent(callSession.voiceSessionId)}`;
  const statusParams = { CallSid: callSession.providerCallSid, CallStatus: 'completed', CallDuration: '45' };
  const statusSig = twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, statusUrl, statusParams);
  const statusRes = await fetch(statusUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': statusSig },
    body: new URLSearchParams(statusParams),
  });
  assert.equal(statusRes.status, 200);

  // Fetch persistent per-session transcript
  const trRes = await fetch(`${baseUrl}/api/v1/sessions/${callSession.voiceSessionId}/transcript`, {
    headers: { Authorization: `Bearer ${userA}` },
  });
  assert.equal(trRes.status, 200);
  const tr = await trRes.json();
  assert.equal(tr.turns.length, 3); // greeting + user + assistant
  assert.equal(tr.turns[1].text, 'Yes, I am interested');
  assert.equal(tr.durationSeconds, 45);

  // Recording remains disabled (501)
  const recRes = await fetch(`${baseUrl}/api/v1/sessions/${callSession.voiceSessionId}/recording`, {
    headers: { Authorization: `Bearer ${userA}` },
  });
  assert.equal(recRes.status, 501);

  // Dashboard summary reflects real data
  const dashRes = await fetch(`${baseUrl}/api/v1/dashboard/summary`, {
    headers: { Authorization: `Bearer ${userA}` },
  });
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.equal(dash.metrics.totalCalls, 1);
  assert.equal(dash.metrics.completedCalls, 1);
  assert.equal(dash.usage.activeCallsCount, 0);
});

test('Readiness endpoint and signed temporary TTS media security', async () => {
  const readyRes = await fetch(`${baseUrl}/api/v1/ready`);
  assert.equal(readyRes.status, 200);
  const ready = await readyRes.json();
  assert.equal(ready.ready, true);
  assert.equal(ready.checks.auth, 'configured');
  assert.ok(ready.providers.tts.google);

  // Unsigned /tts-audio access rejected
  const unsignedRes = await fetch(`${baseUrl}/tts-audio/sample.mp3`);
  assert.equal(unsignedRes.status, 403);
  const unsignedBody = await unsignedRes.json();
  assert.equal(unsignedBody.code, 'forbidden_media');
});

require('./phoneVault.test');

test('Hindi fallback, opt-out, and interruptible phone turns', async () => {
  const { EventEmitter } = require('node:events');
  const { relayConnection } = require('../server/phoneRelay');
  const { createConversationEngine, configuredModel } = require('../server/engine/conversationEngine');
  const { createTwilioWebhookHandlers } = require('../server/controller/twilioWebhooks');
  const session = { voiceSessionId: 'vs_one', providerCallSid: 'CA1', ownerUserId: 'u',
    contactId: 'contact', toNumber: '+15005550006', language: 'hinglish', status: 'active' };
  const saved = [];
  const saasStore = {
    appendTurn: async t => saved.push(t), getTurns: async () => saved,
    getContact: async () => ({ phone: session.toNumber }),
    updateContact: async (_, ctx, patch) => { assert.equal(ctx.userId, 'u'); assert.equal(patch.optedOut, true); saved.push('blocked'); },
  };
  const sessionStore = { getSession: async () => session, registerSocket() {}, unregisterSocket() {}, async updateSession() {} };
  const engine = createConversationEngine({ sessionStore, saasStore, llmGenerate: async () => ({ reply: 'हां', intent: 'yes' }),
    ttsService: { synthesize: async () => { throw Error('disabled'); } } });
  const handlers = createTwilioWebhookHandlers({ sessionStore, saasStore, conversationEngine: engine });
  const before = { ...process.env };
  try {
    process.env.PUBLIC_BASE_URL = 'https://example.org';
    process.env.GEMINI_MODEL = 'gemini-2.0-flash';
    assert.notEqual(configuredModel(), process.env.GEMINI_MODEL);
    for (const mode of ['false', 'true']) {
      process.env.TELECORE_PHONE_RELAY = mode;
      const xml = await handlers.handleVoiceEntry({ query: { sessionId: 'vs_one' } }, { type() { return this; }, send: text => text });
      assert.match(xml, /hi-IN/);
      assert.match(xml, mode === 'true' ? /ConversationRelay/ : /Polly.Aditi/);
    }
  } finally {
    for (const k of ['PUBLIC_BASE_URL','GEMINI_MODEL','TELECORE_PHONE_RELAY']) {
      if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    }
  }
  const sent = [];
  const ws = Object.assign(new EventEmitter(), { readyState: 1, send: s => sent.push(JSON.parse(s)), close() { this.emit('close'); } });
  relayConnection(ws, session, 'AC1', engine, saasStore, sessionStore);
  const send = data => ws.emit('message', JSON.stringify(data), false);
  try {
    send({ type: 'setup', accountSid: 'AC1', callSid: 'CA1' });
    send({ type: 'prompt', voicePrompt: 'hello', last: true });
    send({ type: 'interrupt' });
    send({ type: 'prompt', voicePrompt: 'कॉल मत करो', last: true });
    await new Promise(r => setImmediate(r));
    assert.deepEqual(sent.map(m => m.type), ['text','end']);
    assert.equal(sent[0].interruptible, false);
    assert.ok(saved.includes('blocked'));
  } finally { ws.close(); }
});

test('relay resolves shared resources and silence triggers a reprompt then hangup', async t => {
  const { EventEmitter } = require('node:events');
  const { relayConnection } = require('../server/phoneRelay');
  const { createMemorySaasStore } = require('../server/services/saasStore');
  const { createConversationEngine } = require('../server/engine/conversationEngine');
  const store = createMemorySaasStore();
  const agent = await store.createAgent({ appId: 'a', orgId: 'org', userId: 'owner' }, { name: 'Support' });
  const session = { voiceSessionId: 'vs_test', providerCallSid: 'CA', ownerUserId: 'manager', orgId: 'org',
    appId: 'a', direction: 'outbound', agentId: agent.agentId };
  const sessionStore = { registerSocket() {}, unregisterSocket() {}, async updateSession() {} };
  const engine = createConversationEngine({ saasStore: store, sessionStore });
  const sent = [];
  const ws = Object.assign(new EventEmitter(), { readyState: 1, send: s => sent.push(JSON.parse(s)), close() { this.emit('close'); } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    relayConnection(ws, session, 'AC', engine, store, sessionStore);
    ws.emit('message', JSON.stringify({ type: 'setup', accountSid: 'AC', callSid: 'CA' }), false);
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(46000);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(sent.map(m => m.type), ['text','text','end']);
  } finally { ws.close(); }
});

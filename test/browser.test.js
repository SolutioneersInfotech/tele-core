const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createBrowserChannel } = require('../server/browserChannel');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const events = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    send: data => events.push(JSON.parse(data)),
    close() { this.readyState = 3; this.emit('close'); },
  });
  const session = { voiceSessionId: 'one', appId: 'app', orgId: 'org', ownerUserId: 'owner',
    direction: 'browser', consentGranted: true, status: 'created', agentId: 'agent' };
  const connect = createBrowserChannel({
    sessionStore: { registerSocket() {}, unregisterSocket() {},
      async terminateSession(id, patch) { events.push(patch.outcome); } },
    saasStore: { async getAgent(id, scope) {
      if (scope.userId !== 'owner' || scope.orgId !== 'org' || id !== 'agent') throw Error();
      return { greeting: 'Welcome' };
    } },
    conversationEngine: {
      async startSessionGreeting({ agent }) { return { text: agent.greeting }; },
      async processTurn({ session, userText }) {
        if (!session.browserSpeech) throw Error();
        return { reply: userText, action: 'hangup' };
      },
    },
  });
  return { events, ws, connect, session };
}

test('browser greeting, scoped text turn and hangup clean up once', async () => {
  const { events, ws, connect, session } = fixture();
  connect(ws, session);
  await tick();
  ws.emit('message', Buffer.from('{"type":"text","text":"bye"}'), false);
  await tick();
  assert.deepEqual(events.map(e => e.reply || e), ['Welcome', 'bye', 'completed']);
});

test('reject unavailable agent and invalid input', async () => {
  for (const agentId of ['foreign', 'agent']) {
    const { events, ws, connect, session } = fixture();
    connect(ws, { ...session, agentId });
    await tick();
    if (agentId === 'foreign') assert.equal(ws.readyState, 3);
    else ws.emit('message', Buffer.from('{}'), false);
    assert.equal(events.at(-1), 'failed');
  }
});

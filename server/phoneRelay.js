// Optional Twilio ConversationRelay transport. The default Gather path has no relay dependency.
const { WebSocketServer } = require('ws');
const twilio = require('twilio');
const { phoneVault } = require('./services/phoneVault');

function relayConnection(ws, session, accountSid, engine, saasStore, sessionStore) {
  let ready = false;
  let stopped = false;
  let version = 0;
  let input;
  let pending = 0;
  let chain = Promise.resolve();
  const startTimer = setTimeout(() => ws.close(1008, 'Setup timeout'), 10000);
  const timer = setTimeout(() => ws.close(), (session.maxDurationSeconds || 600) * 1000);
  ws.once('close', () => {
    stopped = true;
    clearTimeout(startTimer);
    clearTimeout(timer);
    sessionStore.unregisterSocket(session.voiceSessionId, ws);
  });
  ws.on('error', () => ws.terminate());

  async function handle(msg, turn) {
    if (stopped || ws.readyState !== 1) return;
    if (!ready) {
      if (msg.type !== 'setup' || msg.callSid !== session.providerCallSid || msg.accountSid !== accountSid) {
        return ws.close(1008, 'Invalid session');
      }
      clearTimeout(startTimer);
      ready = true;
      sessionStore.registerSocket(session.voiceSessionId, ws);
      const ctx = { flow: 'user', userId: session.ownerUserId, appId: session.appId, orgId: session.orgId };
      input = {
        session: { ...session, remoteSpeech: true },
        agent: session.agentId ? await saasStore.getAgent(session.agentId, ctx) : null,
        template: session.templateId ? await saasStore.getTemplate(session.templateId, ctx) : null,
      };
      return;
    }
    if (msg.type !== 'prompt' || msg.last !== true || typeof msg.voicePrompt !== 'string') return;
    const result = await engine.processTurn({ ...input, userText: msg.voicePrompt.slice(0, 1500) });
    if (stopped || ws.readyState !== 1 || (turn !== version && result.action !== 'hangup')) return;
    ws.send(JSON.stringify({ type: 'text', token: result.reply, last: true, interruptible: result.action !== 'hangup' }));
    if (result.action === 'hangup') {
      stopped = true;
      await sessionStore.updateSession(session.voiceSessionId, { outcome: result.outcome });
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'end' }));
    }
  }

  ws.on('message', (raw, binary) => {
    if (stopped) return;
    if (binary || pending >= 6) return ws.close(1008, 'Invalid input');
    let msg;
    try { msg = JSON.parse(raw); } catch { return ws.close(1007, 'Invalid JSON'); }
    if (!msg || typeof msg.type !== 'string') return ws.close(1007);
    if (msg.type === 'interrupt') { version++; return; }
    if (msg.type === 'error') return ws.close(1011);
    if (msg.type === 'prompt' && !msg.last) return;
    const turn = msg.type === 'prompt' ? ++version : version;
    pending++;
    chain = chain.then(() => handle(msg, turn)).catch(() => ws.close(1011)).finally(() => { pending--; });
  });
}

function createRelayUpgrade(sessionStore, saasStore, engine) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16384 });
  const connected = new Set();
  return async function upgrade(req, socket, head) {
    const deny = () => socket.destroy();
    socket.on('error', deny);
    try {
      const base = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, '');
      const match = /^\/phone-relay\/(vs_[a-f0-9-]{36})$/.exec(req.url);
      const signature = req.headers['x-twilio-signature'];
      if (process.env.TELECORE_PHONE_RELAY !== 'true' || !base?.startsWith('https://') || !match || !signature) return deny();
      const id = match[1];
      const session = await sessionStore.getSession(id);
      if (!session || session.direction !== 'outbound' || !session.consentGranted ||
          session.status !== 'active' || !session.providerCallSid || !session.ownerUserId) return deny();
      const binding = session.privateProvider ? await phoneVault.callback(id) :
        { authToken: process.env.TWILIO_AUTH_TOKEN, accountSid: process.env.TWILIO_ACCOUNT_SID };
      if (!binding?.authToken || !binding.accountSid || connected.has(id)) return deny();
      const valid = [base, base.replace(/^https:/, 'wss:')].some(origin =>
        twilio.validateRequest(binding.authToken, signature, origin + req.url, {}));
      if (!valid) return deny();
      wss.handleUpgrade(req, socket, head, ws => {
        connected.add(id);
        ws.once('close', () => connected.delete(id));
        relayConnection(ws, session, binding.accountSid, engine, saasStore, sessionStore);
      });
    } catch { deny(); }
  };
}
module.exports = { createRelayUpgrade, relayConnection };

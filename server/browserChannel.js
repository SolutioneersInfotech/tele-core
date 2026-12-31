// Browser clients handle recognition and playback. Only text crosses this socket.
function createBrowserChannel({ sessionStore, saasStore, conversationEngine, intelligenceService = null }) {
  const active = new Set();
  return function connect(ws, session) {
    const id = session.voiceSessionId;
    if (session.direction !== 'browser' || !session.consentGranted || !session.ownerUserId ||
        !session.agentId || session.status !== 'created' || active.has(id) || active.size >= 10) {
      ws.close(1008, 'Browser session unavailable');
      return;
    }
    active.add(id);
    const scope = { flow: 'user', appId: session.appId, orgId: session.orgId, userId: session.ownerUserId };
    const input = { session: { ...session, browserSpeech: true } };
    let busy = true;
    let stopped = false;
    const timer = setTimeout(() => finish('timeout'), 300000);
    function finish(outcome) {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      sessionStore.unregisterSocket(id, ws);
      if (ws.readyState === 1) ws.close(1000, 'Test ended');
      sessionStore.terminateSession(id, { callStatus: outcome === 'failed' ? 'failed' : 'completed', outcome })
        .then((ended) => {
          if (ended?.justEnded && intelligenceService) {
            void intelligenceService.processSessionIntelligence(ended).catch(() => {});
          }
        })
        .catch(() => console.error('Browser session cleanup failed'))
        .finally(() => active.delete(id));
    }
    function fail() {
      if (!stopped && ws.readyState === 1) ws.send(JSON.stringify({ type: 'error' }));
      finish('failed');
    }
    ws.once('close', () => finish('disconnected'));
    ws.once('error', fail);
    sessionStore.registerSocket(id, ws);
    ws.on('message', async (raw, binary) => {
      try {
        if (stopped || busy || binary || raw.length > 8192) return fail();
        const data = JSON.parse(raw);
        if (data.type !== 'text' || typeof data.text !== 'string' ||
            !data.text.trim() || data.text.length > 1000) return fail();
        busy = true;
        const turn = await conversationEngine.processTurn({ ...input, userText: data.text.trim() });
        if (stopped) return;
        ws.send(JSON.stringify({ type: 'bot_response', reply: turn.reply, action: turn.action, intent: turn.intent }));
        if (turn.action === 'hangup') finish(turn.outcome || 'completed');
        busy = false;
      } catch { fail(); }
    });
    async function greet() {
      input.agent = await saasStore.getAgent(session.agentId, scope);
      if (input.agent.status === 'archived') return fail();
      if (session.templateId) input.template = await saasStore.getTemplate(session.templateId, scope);
      if (stopped) return;
      const greeting = await conversationEngine.startSessionGreeting(input);
      if (stopped) return;
      ws.send(JSON.stringify({ type: 'bot_response', reply: greeting.text, intent: 'greeting',
        modelConfigured: Boolean(process.env.GEMINI_API_KEY) }));
      busy = false;
    }
    greet().catch(fail);
  };
}

module.exports = { createBrowserChannel };

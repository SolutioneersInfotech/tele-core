const crypto = require('node:crypto');

class IdempotencyConflictError extends Error {
  constructor(message = 'Idempotency-Key reused with different request parameters') {
    super(message);
    this.name = 'IdempotencyConflictError';
    this.status = 409;
    this.code = 'idempotency_key_mismatch';
  }
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function createSessionStore() {
  const sessions = new Map();
  const idempotencyIndex = new Map();
  const activeSockets = new Map();
  const messages = new Map();

  function createSession({
    appId,
    orgId = null,
    ownerUserId = null,
    createdByClientId,
    externalSessionId = null,
    language = 'en-IN',
    metadata = {},
    idempotencyKey = null,
  }) {
    const canonicalPayload = {
      externalSessionId: externalSessionId || null,
      orgId: orgId || null,
      ownerUserId: ownerUserId || null,
      language,
      metadata: metadata || {},
    };
    const payloadHash = hashPayload(canonicalPayload);

    if (idempotencyKey) {
      const compositeKey = `${appId}:${idempotencyKey}`;
      const existing = idempotencyIndex.get(compositeKey);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          throw new IdempotencyConflictError();
        }
        const existingSession = sessions.get(existing.voiceSessionId);
        if (existingSession) {
          return { session: existingSession, idempotentReplay: true };
        }
      }

      const now = new Date().toISOString();
      const voiceSessionId = `vs_${crypto.randomUUID()}`;
      const session = {
        voiceSessionId,
        appId,
        orgId,
        ownerUserId,
        createdByClientId,
        externalSessionId,
        language,
        metadata: metadata || {},
        status: 'created',
        createdAt: now,
        updatedAt: now,
        endedAt: null,
      };
      sessions.set(voiceSessionId, session);
      idempotencyIndex.set(compositeKey, { voiceSessionId, payloadHash });
      return { session, idempotentReplay: false };
    }

    const now = new Date().toISOString();
    const voiceSessionId = `vs_${crypto.randomUUID()}`;
    const session = {
      voiceSessionId,
      appId,
      orgId,
      ownerUserId,
      createdByClientId,
      externalSessionId,
      language,
      metadata: metadata || {},
      status: 'created',
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    };
    sessions.set(voiceSessionId, session);
    return { session, idempotentReplay: false };
  }

  function getSession(voiceSessionId) {
    return sessions.get(voiceSessionId) || null;
  }

  function markSessionActive(voiceSessionId) {
    const session = sessions.get(voiceSessionId);
    if (!session || session.status === 'ended') return null;
    if (session.status === 'created') {
      session.status = 'active';
      session.updatedAt = new Date().toISOString();
    }
    return session;
  }

  function terminateSession(voiceSessionId) {
    const session = sessions.get(voiceSessionId);
    if (!session) return null;

    if (session.status !== 'ended') {
      const now = new Date().toISOString();
      session.status = 'ended';
      session.updatedAt = now;
      session.endedAt = now;
    }

    const sockets = activeSockets.get(voiceSessionId);
    if (sockets) {
      for (const ws of sockets) {
        try {
          if (ws.readyState === 1 || ws.readyState === 0) {
            ws.close(1000, 'Session terminated');
          }
        } catch {
          // ignore close errors
        }
      }
      activeSockets.delete(voiceSessionId);
    }

    return session;
  }

  function registerSocket(voiceSessionId, ws) {
    if (!activeSockets.has(voiceSessionId)) {
      activeSockets.set(voiceSessionId, new Set());
    }
    activeSockets.get(voiceSessionId).add(ws);
    markSessionActive(voiceSessionId);
  }

  function unregisterSocket(voiceSessionId, ws) {
    const sockets = activeSockets.get(voiceSessionId);
    if (!sockets) return;
    sockets.delete(ws);
    if (sockets.size === 0) {
      activeSockets.delete(voiceSessionId);
    }
  }

  function recordMessage({ appId, orgId = null, createdByClientId, to, channel = 'voice', template, metadata = {} }) {
    const messageId = `msg_${crypto.randomUUID()}`;
    const record = {
      messageId,
      appId,
      orgId,
      createdByClientId,
      to,
      channel,
      template,
      metadata,
      status: 'accepted',
      createdAt: new Date().toISOString(),
    };
    messages.set(messageId, record);
    return record;
  }

  function clear() {
    sessions.clear();
    idempotencyIndex.clear();
    activeSockets.clear();
    messages.clear();
  }

  return {
    createSession,
    getSession,
    markSessionActive,
    terminateSession,
    registerSocket,
    unregisterSocket,
    recordMessage,
    clear,
  };
}

const defaultSessionStore = createSessionStore();

module.exports = {
  IdempotencyConflictError,
  createSessionStore,
  defaultSessionStore,
};

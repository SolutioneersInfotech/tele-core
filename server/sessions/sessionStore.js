const crypto = require('node:crypto');
const {
  VoiceSessionModel,
  IdempotencyRecordModel,
  MessageDispatchModel,
} = require('../db/models');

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

function buildIdempotencyScopeKey({ appId, createdByClientId, ownerUserId, orgId, idempotencyKey }) {
  return `${appId}:${createdByClientId}:${orgId || 'null'}:${ownerUserId || 'service'}:${idempotencyKey}`;
}

function buildCanonicalPayload(input) {
  return {
    externalSessionId: input.externalSessionId || null,
    interviewSessionId: input.interviewSessionId || null,
    targetRole: input.targetRole || null,
    orgId: input.orgId || null,
    ownerUserId: input.ownerUserId || null,
    subjectUserId: input.subjectUserId || null,
    direction: input.direction || 'browser',
    agentId: input.agentId || null,
    contactId: input.contactId || null,
    templateId: input.templateId || null,
    toNumber: input.toNumber || null,
    isTestCall: Boolean(input.isTestCall),
    language: input.language,
    consentGranted: Boolean(input.consentGranted),
    metadata: input.metadata || {},
  };
}

function normalizeSessionDoc(doc) {
  if (!doc) return null;
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    voiceSessionId: plain.voiceSessionId,
    appId: plain.appId,
    orgId: plain.orgId ?? null,
    ownerUserId: plain.ownerUserId ?? null,
    subjectUserId: plain.subjectUserId ?? null,
    createdByClientId: plain.createdByClientId,
    externalSessionId: plain.externalSessionId ?? null,
    interviewSessionId: plain.interviewSessionId ?? null,
    targetRole: plain.targetRole ?? null,
    language: plain.language,
    consentGranted: Boolean(plain.consentGranted),
    metadata: plain.metadata || {},
    direction: plain.direction || 'browser',
    agentId: plain.agentId ?? null,
    agentVersion: plain.agentVersion ?? null,
    contactId: plain.contactId ?? null,
    templateId: plain.templateId ?? null,
    campaignId: plain.campaignId ?? null,
    recipientId: plain.recipientId ?? null,
    inboundNumberId: plain.inboundNumberId ?? null,
    transferStatus: plain.transferStatus ?? null,
    transferDestination: plain.transferDestination ?? null,
    transferDurationSeconds: Number(plain.transferDurationSeconds || 0),
    toNumber: plain.toNumber ?? null,
    fromNumber: plain.fromNumber ?? null,
    privateProvider: Boolean(plain.privateProvider),
    carrier: plain.carrier, carrierCost: plain.carrierCost, carrierLeg: plain.carrierLeg,
    providerCallSid: plain.providerCallSid ?? null,
    isTestCall: Boolean(plain.isTestCall),
    callStatus: plain.callStatus || plain.status || 'created',
    status: plain.status,
    outcome: plain.outcome ?? null,
    failureReason: plain.failureReason ?? null,
    durationSeconds: Number(plain.durationSeconds || 0),
    maxDurationSeconds: Number(plain.maxDurationSeconds || 600),
    silenceCount: Number(plain.silenceCount || 0),
    createdAt: plain.createdAt instanceof Date ? plain.createdAt.toISOString() : plain.createdAt,
    updatedAt: plain.updatedAt instanceof Date ? plain.updatedAt.toISOString() : plain.updatedAt,
    endedAt: plain.endedAt instanceof Date ? plain.endedAt.toISOString() : plain.endedAt ?? null,
  };
}

function closeSocketsForSession(activeSockets, voiceSessionId) {
  const sockets = activeSockets.get(voiceSessionId);
  if (!sockets) return;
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

function buildSessionData(voiceSessionId, input) {
  return {
    voiceSessionId,
    appId: input.appId,
    orgId: input.orgId ?? null,
    ownerUserId: input.ownerUserId ?? null,
    subjectUserId: input.subjectUserId ?? null,
    createdByClientId: input.createdByClientId,
    externalSessionId: input.externalSessionId ?? null,
    interviewSessionId: input.interviewSessionId ?? null,
    targetRole: input.targetRole ?? null,
    language: input.language || 'en-IN',
    consentGranted: Boolean(input.consentGranted),
    metadata: input.metadata || {},
    direction: input.direction || 'browser',
    agentId: input.agentId ?? null,
    agentVersion: input.agentVersion ?? null,
    contactId: input.contactId ?? null,
    templateId: input.templateId ?? null,
    campaignId: input.campaignId ?? null,
    recipientId: input.recipientId ?? null,
    inboundNumberId: input.inboundNumberId ?? null,
    transferStatus: input.transferStatus ?? null,
    transferDestination: input.transferDestination ?? null,
    transferDurationSeconds: Number(input.transferDurationSeconds || 0),
    toNumber: input.toNumber ?? null,
    fromNumber: input.fromNumber ?? null,
    privateProvider: Boolean(input.privateProvider),
    carrier: input.carrier,
    providerCallSid: input.providerCallSid ?? null,
    isTestCall: Boolean(input.isTestCall),
    callStatus: input.callStatus || 'created',
    status: input.status || 'created',
    outcome: input.outcome ?? null,
    failureReason: input.failureReason ?? null,
    durationSeconds: Number(input.durationSeconds || 0),
    maxDurationSeconds: Number(input.maxDurationSeconds || 600),
    silenceCount: 0,
    endedAt: null,
  };
}

function createMongoSessionStore(models = {}) {
  const Sessions = models.VoiceSessionModel || VoiceSessionModel;
  const Idempotency = models.IdempotencyRecordModel || IdempotencyRecordModel;
  const Messages = models.MessageDispatchModel || MessageDispatchModel;
  const activeSockets = new Map();

  async function createSession(input) {
    const payloadHash = hashPayload(buildCanonicalPayload(input));

    if (input.idempotencyKey) {
      const scopeKey = buildIdempotencyScopeKey(input);
      const existing = await Idempotency.findOne({ scopeKey }).lean();
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          throw new IdempotencyConflictError();
        }
        const existingSession = await Sessions.findOne({ voiceSessionId: existing.voiceSessionId }).lean();
        if (existingSession) {
          return { session: normalizeSessionDoc(existingSession), idempotentReplay: true };
        }
      }

      const voiceSessionId = `vs_${crypto.randomUUID()}`;
      try {
        await Idempotency.create({
          scopeKey,
          appId: input.appId,
          payloadHash,
          voiceSessionId,
        });
      } catch (err) {
        if (err && err.code === 11000) {
          const raced = await Idempotency.findOne({ scopeKey }).lean();
          if (raced) {
            if (raced.payloadHash !== payloadHash) {
              throw new IdempotencyConflictError();
            }
            const racedSession = await Sessions.findOne({ voiceSessionId: raced.voiceSessionId }).lean();
            if (racedSession) {
              return { session: normalizeSessionDoc(racedSession), idempotentReplay: true };
            }
          }
        }
        throw err;
      }

      const created = await Sessions.create(buildSessionData(voiceSessionId, input));
      return { session: normalizeSessionDoc(created), idempotentReplay: false };
    }

    const voiceSessionId = `vs_${crypto.randomUUID()}`;
    const created = await Sessions.create(buildSessionData(voiceSessionId, input));
    return { session: normalizeSessionDoc(created), idempotentReplay: false };
  }

  async function getSession(voiceSessionId) {
    const doc = await Sessions.findOne({ voiceSessionId }).lean();
    return normalizeSessionDoc(doc);
  }

  async function findByProviderCallSid(providerCallSid) {
    const doc = await Sessions.findOne({ providerCallSid }).lean();
    return normalizeSessionDoc(doc);
  }

  async function hasActiveCallTo(appId, orgId, toNumber) {
    const doc = await Sessions.findOne({
      appId,
      orgId: orgId || null,
      toNumber,
      status: { $in: ['created', 'active'] },
      callStatus: { $in: ['created', 'queued', 'initiated', 'ringing', 'in-progress'] },
    }).lean();
    return Boolean(doc);
  }

  async function listSessions(filter = {}, { limit = 50, offset = 0 } = {}) {
    const query = {
      appId: filter.appId,
      orgId: filter.orgId ?? null,
    };
    if (filter.ownerUserId) query.ownerUserId = filter.ownerUserId;
    if (filter.status) query.status = filter.status;
    if (filter.callStatus) query.callStatus = filter.callStatus;
    if (filter.direction) query.direction = filter.direction;
    if (filter.agentId) query.agentId = filter.agentId;
    if (filter.campaignId) query.campaignId = filter.campaignId;
    if (filter.carrier) query.carrier = filter.carrier;
    if (filter.dateFrom || filter.dateTo) {
      query.createdAt = {};
      if (filter.dateFrom) query.createdAt.$gte = new Date(filter.dateFrom);
      if (filter.dateTo) query.createdAt.$lte = new Date(filter.dateTo);
    }

    const [docs, total] = await Promise.all([
      Sessions.find(query).sort({ createdAt: -1 }).skip(offset).limit(limit).lean(),
      Sessions.countDocuments(query),
    ]);
    return {
      items: docs.map(normalizeSessionDoc),
      total,
      limit,
      offset,
    };
  }

  async function phoneMetrics(filter) {
    const [row] = await Sessions.aggregate([
      { $match: { ...filter, direction: 'outbound' } },
      { $group: {
        _id: null, totalCalls: { $sum: 1 },
        completedCalls: { $sum: { $cond: [{ $eq: ['$callStatus', 'completed'] }, 1, 0] } },
        failedCalls: { $sum: { $cond: [{ $in: ['$callStatus', ['failed','busy','no-answer','canceled']] }, 1, 0] } },
        activeCalls: { $sum: { $cond: [{ $ne: ['$status', 'ended'] }, 1, 0] } },
        seconds: { $sum: '$durationSeconds' },
      } },
    ]);
    return row || {};
  }

  async function updateSession(voiceSessionId, patch) {
    const doc = await Sessions.findOneAndUpdate(
      { voiceSessionId, ...(patch.status || patch.callStatus ? { status: { $ne: 'ended' } } : {}) },
      { $set: patch },
      { new: true },
    ).lean();
    return doc ? normalizeSessionDoc(doc) : getSession(voiceSessionId);
  }

  async function markSessionActive(voiceSessionId) {
    const doc = await Sessions.findOneAndUpdate(
      { voiceSessionId, status: 'created' },
      { $set: { status: 'active' } },
      { new: true },
    ).lean();
    return normalizeSessionDoc(doc);
  }

  async function terminateSession(voiceSessionId, extraPatch = {}) {
    const existing = await Sessions.findOne({ voiceSessionId }).lean();
    if (!existing) return null;

    let updated = existing;
    if (existing.status !== 'ended') {
      updated = await Sessions.findOneAndUpdate(
        { voiceSessionId, status: { $ne: 'ended' } },
        {
          $set: {
            status: 'ended',
            callStatus: extraPatch.callStatus || (existing.direction === 'outbound' ? 'canceled' : 'ended'),
            endedAt: new Date(),
            ...extraPatch,
          },
        },
        { new: true },
      ).lean();
    }

    closeSocketsForSession(activeSockets, voiceSessionId);
    const result = normalizeSessionDoc(updated || await Sessions.findOne({ voiceSessionId }).lean());
    return { ...result, justEnded: Boolean(updated && existing.status !== 'ended') };
  }

  function registerSocket(voiceSessionId, ws) {
    if (!activeSockets.has(voiceSessionId)) {
      activeSockets.set(voiceSessionId, new Set());
    }
    activeSockets.get(voiceSessionId).add(ws);
    void markSessionActive(voiceSessionId).catch(() => {});
  }

  function unregisterSocket(voiceSessionId, ws) {
    const sockets = activeSockets.get(voiceSessionId);
    if (!sockets) return;
    sockets.delete(ws);
    if (sockets.size === 0) {
      activeSockets.delete(voiceSessionId);
    }
  }

  async function recordMessage({ appId, orgId = null, createdByClientId, to, channel = 'voice', template, metadata = {} }) {
    const messageId = `msg_${crypto.randomUUID()}`;
    const doc = await Messages.create({
      messageId,
      appId,
      orgId,
      createdByClientId,
      to,
      channel,
      template: template || null,
      metadata: metadata || {},
      status: 'accepted',
    });
    const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    return {
      messageId: plain.messageId,
      appId: plain.appId,
      orgId: plain.orgId ?? null,
      createdByClientId: plain.createdByClientId,
      to: plain.to,
      channel: plain.channel,
      template: plain.template,
      metadata: plain.metadata || {},
      status: plain.status,
      createdAt: plain.createdAt instanceof Date ? plain.createdAt.toISOString() : plain.createdAt,
    };
  }

  function clear() {
    activeSockets.clear();
  }

  return {
    createSession,
    getSession,
    findByProviderCallSid,
    hasActiveCallTo,
    listSessions,
    phoneMetrics,
    updateSession,
    markSessionActive,
    terminateSession,
    registerSocket,
    unregisterSocket,
    recordMessage,
    clear,
  };
}

function createMemorySessionStore() {
  const sessions = new Map();
  const idempotencyIndex = new Map();
  const activeSockets = new Map();
  const messages = new Map();

  async function createSession(input) {
    const payloadHash = hashPayload(buildCanonicalPayload(input));

    if (input.idempotencyKey) {
      const scopeKey = buildIdempotencyScopeKey(input);
      const existing = idempotencyIndex.get(scopeKey);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          throw new IdempotencyConflictError();
        }
        const existingSession = sessions.get(existing.voiceSessionId);
        if (existingSession) {
          return { session: existingSession, idempotentReplay: true };
        }
      }
    }

    const now = new Date().toISOString();
    const voiceSessionId = `vs_${crypto.randomUUID()}`;
    const session = {
      ...buildSessionData(voiceSessionId, input),
      createdAt: now,
      updatedAt: now,
    };

    sessions.set(voiceSessionId, session);
    if (input.idempotencyKey) {
      const scopeKey = buildIdempotencyScopeKey(input);
      idempotencyIndex.set(scopeKey, { voiceSessionId, payloadHash });
    }
    return { session, idempotentReplay: false };
  }

  async function getSession(voiceSessionId) {
    return sessions.get(voiceSessionId) || null;
  }

  async function findByProviderCallSid(providerCallSid) {
    for (const s of sessions.values()) {
      if (s.providerCallSid === providerCallSid) return s;
    }
    return null;
  }

  async function hasActiveCallTo(appId, orgId, toNumber) {
    for (const s of sessions.values()) {
      if (
        s.appId === appId &&
        (s.orgId || null) === (orgId || null) &&
        s.toNumber === toNumber &&
        s.status !== 'ended' &&
        ['created', 'queued', 'initiated', 'ringing', 'in-progress'].includes(s.callStatus)
      ) {
        return true;
      }
    }
    return false;
  }

  async function listSessions(filter = {}, { limit = 50, offset = 0 } = {}) {
    const matched = Array.from(sessions.values())
      .filter((s) => {
        if (s.appId !== filter.appId) return false;
        if ((s.orgId || null) !== (filter.orgId ?? null)) return false;
        if (filter.ownerUserId && s.ownerUserId !== filter.ownerUserId) return false;
        if (filter.status && s.status !== filter.status) return false;
        if (filter.callStatus && s.callStatus !== filter.callStatus) return false;
        if (filter.direction && s.direction !== filter.direction) return false;
        if (filter.agentId && s.agentId !== filter.agentId) return false;
        if (filter.campaignId && s.campaignId !== filter.campaignId) return false;
        if (filter.carrier && (s.carrier || 'browser') !== filter.carrier) return false;
        if (filter.dateFrom && new Date(s.createdAt) < new Date(filter.dateFrom)) return false;
        if (filter.dateTo && new Date(s.createdAt) > new Date(filter.dateTo)) return false;
        return true;
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return {
      items: matched.slice(offset, offset + limit),
      total: matched.length,
      limit,
      offset,
    };
  }

  async function phoneMetrics(filter) {
    const { items } = await listSessions({ ...filter, direction: 'outbound' }, { limit: Infinity });
    return {
      totalCalls: items.length,
      completedCalls: items.filter(s => s.callStatus === 'completed').length,
      failedCalls: items.filter(s => ['failed','busy','no-answer','canceled'].includes(s.callStatus)).length,
      activeCalls: items.filter(s => s.status !== 'ended').length,
      seconds: items.reduce((sum, s) => sum + Number(s.durationSeconds || 0), 0),
    };
  }

  async function updateSession(voiceSessionId, patch) {
    const session = sessions.get(voiceSessionId);
    if (!session) return null;
    if (session.status === 'ended' && (patch.status || patch.callStatus)) return session;
    Object.assign(session, patch, { updatedAt: new Date().toISOString() });
    return session;
  }

  async function markSessionActive(voiceSessionId) {
    const session = sessions.get(voiceSessionId);
    if (!session || session.status === 'ended') return null;
    if (session.status === 'created') {
      session.status = 'active';
      session.updatedAt = new Date().toISOString();
    }
    return session;
  }

  async function terminateSession(voiceSessionId, extraPatch = {}) {
    const session = sessions.get(voiceSessionId);
    if (!session) return null;

    const justEnded = session.status !== 'ended';
    if (justEnded) {
      const now = new Date().toISOString();
      session.status = 'ended';
      session.callStatus =
        extraPatch.callStatus || (session.direction === 'outbound' ? 'canceled' : 'ended');
      session.updatedAt = now;
      session.endedAt = now;
      Object.assign(session, extraPatch);
    }

    closeSocketsForSession(activeSockets, voiceSessionId);
    return { ...session, justEnded };
  }

  function registerSocket(voiceSessionId, ws) {
    if (!activeSockets.has(voiceSessionId)) {
      activeSockets.set(voiceSessionId, new Set());
    }
    activeSockets.get(voiceSessionId).add(ws);
    void markSessionActive(voiceSessionId);
  }

  function unregisterSocket(voiceSessionId, ws) {
    const sockets = activeSockets.get(voiceSessionId);
    if (!sockets) return;
    sockets.delete(ws);
    if (sockets.size === 0) {
      activeSockets.delete(voiceSessionId);
    }
  }

  async function recordMessage({ appId, orgId = null, createdByClientId, to, channel = 'voice', template, metadata = {} }) {
    const messageId = `msg_${crypto.randomUUID()}`;
    const record = {
      messageId,
      appId,
      orgId,
      createdByClientId,
      to,
      channel,
      template: template || null,
      metadata: metadata || {},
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
    findByProviderCallSid,
    hasActiveCallTo,
    listSessions,
    phoneMetrics,
    updateSession,
    markSessionActive,
    terminateSession,
    registerSocket,
    unregisterSocket,
    recordMessage,
    clear,
  };
}

function getDefaultSessionStore() {
  if (process.env.MONGODB_URI) {
    return createMongoSessionStore();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory session storage is prohibited.');
  }
  return createMemorySessionStore();
}

const defaultSessionStore = getDefaultSessionStore();

module.exports = {
  IdempotencyConflictError,
  createMongoSessionStore,
  createMemorySessionStore,
  createSessionStore: createMemorySessionStore,
  defaultSessionStore,
};

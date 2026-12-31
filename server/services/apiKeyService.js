const crypto = require('node:crypto');
const { ApiKeyModel, RateLimitWindowModel } = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { assertResourceAccess } = require('./saasStore');

const ALLOWED_API_KEY_SCOPES = [
  'telecore:calls.read',
  'telecore:calls.write',
  'telecore:messages.write',
  'telecore:webhooks.manage',
];

function hashSecret(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function generateRawApiKey() {
  const raw = `tc_live_${crypto.randomBytes(24).toString('hex')}`;
  return { raw, prefix: raw.slice(0, 14), keyHash: hashSecret(raw) };
}

function toIso(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

function sanitizeKeyDoc(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    keyId: o.keyId,
    appId: o.appId,
    orgId: o.orgId ?? null,
    ownerUserId: o.ownerUserId ?? null,
    name: o.name,
    prefix: o.prefix,
    scopes: Array.isArray(o.scopes) ? o.scopes : [],
    rateLimitPerMinute: Number(o.rateLimitPerMinute || 120),
    expiresAt: toIso(o.expiresAt),
    revokedAt: toIso(o.revokedAt),
    lastUsedAt: toIso(o.lastUsedAt),
    rotatedFromKeyId: o.rotatedFromKeyId ?? null,
    auditLog: Array.isArray(o.auditLog)
      ? o.auditLog.map((e) => ({ action: e.action, actorUserId: e.actorUserId, detail: e.detail, at: toIso(e.at) }))
      : [],
    createdAt: toIso(o.createdAt),
    updatedAt: toIso(o.updatedAt),
  };
}

function scopeFilter(authContext) {
  const f = { appId: authContext.appId, orgId: authContext.orgId || null };
  if (authContext.flow === 'user' && !authContext.isAdmin) {
    f.ownerUserId = authContext.userId;
  }
  return f;
}

function createMemoryApiKeyStore() {
  const byId = new Map();
  const byHash = new Map();
  const rateCounters = new Map(); // windowKey -> { count, expiresAtMs }

  return {
    async incrementRateWindow(keyId, limitPerMinute, nowMs = Date.now()) {
      const bucket = Math.floor(nowMs / 60000);
      const resetAtMs = (bucket + 1) * 60000;
      const windowKey = `rl:${keyId}:${bucket}`;
      const existing = rateCounters.get(windowKey);
      const count = (existing && existing.expiresAtMs > nowMs ? existing.count : 0) + 1;
      rateCounters.set(windowKey, { count, expiresAtMs: resetAtMs });
      return {
        count,
        limit: limitPerMinute,
        remaining: Math.max(0, limitPerMinute - count),
        resetAtEpochSeconds: Math.ceil(resetAtMs / 1000),
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      };
    },
    async listKeys(authContext) {
      const f = scopeFilter(authContext);
      return Array.from(byId.values())
        .filter((k) => k.appId === f.appId && (k.orgId || null) === f.orgId && (!f.ownerUserId || k.ownerUserId === f.ownerUserId))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map(sanitizeKeyDoc);
    },
    async getKey(keyId, authContext) {
      const doc = byId.get(keyId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'api key');
      return doc ? sanitizeKeyDoc(doc) : null;
    },
    async findByHash(keyHash) {
      return byHash.get(keyHash) || null;
    },
    async createKey(record) {
      const now = new Date().toISOString();
      const doc = { ...record, createdAt: now, updatedAt: now };
      byId.set(doc.keyId, doc);
      byHash.set(doc.keyHash, doc);
      return sanitizeKeyDoc(doc);
    },
    async touchLastUsed(keyId) {
      const doc = byId.get(keyId);
      if (doc) doc.lastUsedAt = new Date().toISOString();
    },
    async revokeKey(keyId, authContext, actorUserId, reason = 'Revoked by user') {
      const doc = byId.get(keyId) || null;
      assertResourceAccess(authContext, doc, 'api key');
      const now = new Date().toISOString();
      doc.revokedAt = now;
      doc.updatedAt = now;
      doc.auditLog = [...(doc.auditLog || []), { action: 'revoked', actorUserId, detail: reason, at: now }];
      return sanitizeKeyDoc(doc);
    },
    clear() {
      byId.clear();
      byHash.clear();
      rateCounters.clear();
    },
  };
}

function createMongoApiKeyStore(models = {}) {
  const ApiKeys = models.ApiKeyModel || ApiKeyModel;
  const RateLimits = models.RateLimitWindowModel || RateLimitWindowModel;
  return {
    async incrementRateWindow(keyId, limitPerMinute, nowMs = Date.now()) {
      const bucket = Math.floor(nowMs / 60000);
      const resetAtMs = (bucket + 1) * 60000;
      const windowKey = `rl:${keyId}:${bucket}`;
      const doc = await RateLimits.findOneAndUpdate(
        { windowKey },
        {
          $setOnInsert: { windowKey, expiresAt: new Date(resetAtMs + 5000) },
          $inc: { count: 1 },
        },
        { upsert: true, new: true },
      ).lean();
      const count = Number(doc?.count || 1);
      return {
        count,
        limit: limitPerMinute,
        remaining: Math.max(0, limitPerMinute - count),
        resetAtEpochSeconds: Math.ceil(resetAtMs / 1000),
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      };
    },
    async listKeys(authContext) {
      const docs = await ApiKeys.find(scopeFilter(authContext)).sort({ createdAt: -1 }).lean();
      return docs.map(sanitizeKeyDoc);
    },
    async getKey(keyId, authContext) {
      const doc = await ApiKeys.findOne({ keyId }).lean();
      if (authContext) assertResourceAccess(authContext, doc, 'api key');
      return sanitizeKeyDoc(doc);
    },
    async findByHash(keyHash) {
      return ApiKeys.findOne({ keyHash }).lean();
    },
    async createKey(record) {
      const created = await ApiKeys.create(record);
      return sanitizeKeyDoc(created);
    },
    async touchLastUsed(keyId) {
      await ApiKeys.updateOne({ keyId }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
    },
    async revokeKey(keyId, authContext, actorUserId, reason = 'Revoked by user') {
      const doc = await ApiKeys.findOne({ keyId }).lean();
      assertResourceAccess(authContext, doc, 'api key');
      const now = new Date();
      const updated = await ApiKeys.findOneAndUpdate(
        { keyId },
        {
          $set: { revokedAt: now },
          $push: { auditLog: { action: 'revoked', actorUserId, detail: reason, at: now } },
        },
        { new: true },
      ).lean();
      return sanitizeKeyDoc(updated);
    },
    clear() {},
  };
}

function getDefaultApiKeyStore() {
  if (process.env.MONGODB_URI) return createMongoApiKeyStore();
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory API key storage is prohibited.');
  }
  return createMemoryApiKeyStore();
}

const defaultApiKeyStore = getDefaultApiKeyStore();

function createApiKeyService(deps = {}) {
  const store = deps.store || defaultApiKeyStore;

  async function checkRateLimit(keyId, limitPerMinute) {
    const info = await store.incrementRateWindow(keyId, limitPerMinute);
    if (info.count > limitPerMinute) {
      const err = new AuthPolicyError(429, 'rate_limit_exceeded', `API key rate limit (${limitPerMinute}/min) exceeded`);
      err.rateLimit = info;
      throw err;
    }
    return info;
  }

  async function createApiKey(authContext, input = {}) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 100) {
      throw new AuthPolicyError(400, 'invalid_api_key', 'API key name (1-100 chars) is required');
    }
    const requestedScopes = Array.isArray(input.scopes) && input.scopes.length > 0
      ? input.scopes
      : ['telecore:calls.read'];
    const invalidScopes = requestedScopes.filter((s) => !ALLOWED_API_KEY_SCOPES.includes(s));
    if (invalidScopes.length > 0) {
      throw new AuthPolicyError(400, 'invalid_scope', `Unsupported API key scope(s): ${invalidScopes.join(', ')}`);
    }
    // Prevent scope/permission escalation beyond the issuing user's own permissions
    if (!authContext.isAdmin && !authContext.isPlatformAdmin) {
      const userPerms = Array.isArray(authContext.permissions) ? authContext.permissions : [];
      const escalated = requestedScopes.filter((s) => !userPerms.includes(s));
      if (escalated.length > 0) {
        throw new AuthPolicyError(403, 'scope_escalation_forbidden', `Cannot grant scopes you do not possess: ${escalated.join(', ')}`);
      }
    }
    const rateLimitPerMinute = Math.max(10, Math.min(Number(input.rateLimitPerMinute || 120), 2000));
    let expiresAt = null;
    if (input.expiresInDays != null && input.expiresInDays !== '') {
      const days = Number(input.expiresInDays);
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        throw new AuthPolicyError(400, 'invalid_expiry', 'expiresInDays must be between 1 and 365');
      }
      expiresAt = new Date(Date.now() + days * 86400000);
    }

    const { raw, prefix, keyHash } = generateRawApiKey();
    const now = new Date();
    const created = await store.createKey({
      keyId: `key_${crypto.randomUUID()}`,
      appId: authContext.appId,
      orgId: authContext.orgId || null,
      ownerUserId: authContext.userId || null,
      ownerIsAdmin: Boolean(authContext.isAdmin && !authContext.isPlatformAdmin),
      ownerRoles: Array.isArray(authContext.roles) ? authContext.roles.filter((r) => r !== 'platform_admin') : [],
      ownerPermissions: Array.isArray(authContext.permissions) ? authContext.permissions : [],
      name,
      prefix,
      keyHash,
      scopes: [...new Set(requestedScopes)],
      rateLimitPerMinute,
      expiresAt,
      revokedAt: null,
      lastUsedAt: null,
      rotatedFromKeyId: input.rotatedFromKeyId || null,
      auditLog: [
        {
          action: input.rotatedFromKeyId ? 'rotated' : 'created',
          actorUserId: authContext.userId || authContext.clientId || 'system',
          detail: input.rotatedFromKeyId ? `Rotated from ${input.rotatedFromKeyId}` : 'API key created',
          at: now,
        },
      ],
    });

    // One-time secret returned ONLY at creation/rotation
    return { apiKey: created, secret: raw };
  }

  async function rotateApiKey(keyId, authContext) {
    const existing = await store.getKey(keyId, authContext);
    if (existing.revokedAt) {
      throw new AuthPolicyError(409, 'key_revoked', 'Cannot rotate an already revoked API key');
    }
    const expiresInDays = existing.expiresAt
      ? Math.max(1, Math.ceil((new Date(existing.expiresAt).getTime() - Date.now()) / 86400000))
      : null;
    const replacement = await createApiKey(authContext, {
      name: existing.name,
      scopes: existing.scopes,
      rateLimitPerMinute: existing.rateLimitPerMinute,
      expiresInDays,
      rotatedFromKeyId: existing.keyId,
    });
    await store.revokeKey(existing.keyId, authContext, authContext.userId || 'system', `Rotated to ${replacement.apiKey.keyId}`);
    return replacement;
  }

  async function verifyApiKey(rawKey, options = {}) {
    if (typeof rawKey !== 'string' || !rawKey.startsWith('tc_live_')) {
      throw new AuthPolicyError(401, 'invalid_api_key', 'Invalid API key format');
    }
    const candidateHash = hashSecret(rawKey);
    const doc = await store.findByHash(candidateHash);
    if (!doc || !doc.keyHash) {
      throw new AuthPolicyError(401, 'invalid_api_key', 'API key is invalid');
    }
    const a = Buffer.from(candidateHash, 'hex');
    const b = Buffer.from(doc.keyHash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new AuthPolicyError(401, 'invalid_api_key', 'API key is invalid');
    }
    if (doc.revokedAt) {
      throw new AuthPolicyError(401, 'api_key_revoked', 'API key has been revoked');
    }
    if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now()) {
      throw new AuthPolicyError(401, 'api_key_expired', 'API key has expired');
    }

    const rateLimit = await checkRateLimit(doc.keyId, Number(doc.rateLimitPerMinute || 120));

    const requiredScopes = [
      ...(options.requiredScopes || []),
      ...(options.requiredPermissions || []),
    ];
    const keyScopes = Array.isArray(doc.scopes) ? doc.scopes : [];
    for (const reqScope of requiredScopes) {
      if (!keyScopes.includes(reqScope)) {
        throw new AuthPolicyError(403, 'insufficient_scope', `API key lacks required scope '${reqScope}'`);
      }
    }

    void store.touchLastUsed(doc.keyId);

    return {
      rateLimit,
      claims: {
        sub: doc.ownerUserId || doc.keyId,
        client_id: doc.keyId,
        app: doc.appId,
        org_id: doc.orgId || null,
        token_use: 'api_key',
        scope: keyScopes.join(' '),
      },
      authContext: {
        flow: 'user',
        tokenUse: 'api_key',
        apiKeyId: doc.keyId,
        userId: doc.ownerUserId || doc.keyId,
        clientId: doc.keyId,
        appId: doc.appId,
        orgId: doc.orgId || null,
        // Preserve the issuing user's authorization level; never unconditionally elevate to admin
        isAdmin: Boolean(doc.ownerIsAdmin),
        isPlatformAdmin: false,
        roles: Array.isArray(doc.ownerRoles) ? doc.ownerRoles : [],
        permissions: keyScopes,
        scopes: keyScopes,
      },
    };
  }

  return {
    store,
    createApiKey,
    rotateApiKey,
    verifyApiKey,
    listApiKeys: (ctx) => store.listKeys(ctx),
    revokeApiKey: (keyId, ctx) => store.revokeKey(keyId, ctx, ctx.userId || 'system'),
  };
}

const defaultApiKeyService = createApiKeyService();

module.exports = {
  ALLOWED_API_KEY_SCOPES,
  hashSecret,
  createMemoryApiKeyStore,
  createMongoApiKeyStore,
  defaultApiKeyStore,
  createApiKeyService,
  defaultApiKeyService,
};

const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { WebhookEndpointModel, WebhookDeliveryModel } = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { assertResourceAccess } = require('./saasStore');

const WEBHOOK_EVENTS = [
  'call.initiated',
  'call.answered',
  'call.completed',
  'call.failed',
  'transcript.ready',
  'analysis.completed',
  'lead.qualified',
  'callback.requested',
  'contact.opted_out',
  'campaign.started',
  'campaign.completed',
];

const SENSITIVE_KEYS = new Set([
  'authtoken',
  'apisecret',
  'apikey',
  'password',
  'secret',
  'token',
  'credentials',
  'authorization',
  'privatekey',
]);

function deriveSealKey() {
  const root =
    process.env.TELECORE_WEBHOOK_SECRET_KEY ||
    process.env.TELECORE_STREAM_SIGNING_SECRET ||
    'dev-only-webhook-seal-key-minimum-32-bytes!';
  return crypto.hkdfSync('sha256', root, 'telecore', 'webhook-secret-v1', 32);
}

function sealSecret(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveSealKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

function openSecret(box) {
  if (!box) return null;
  const buf = Buffer.from(box, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveSealKey(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80')) {
      return true;
    }
    if (low.startsWith('::ffff:')) {
      return isPrivateIp(low.slice(7));
    }
    return false;
  }
  return true;
}

function validateWebhookUrlSyntax(rawUrl, { allowLocalhostInTest = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new AuthPolicyError(400, 'invalid_webhook_url', 'Webhook URL must be a valid HTTPS URL');
  }
  if (parsed.username || parsed.password) {
    throw new AuthPolicyError(400, 'invalid_webhook_url', 'Webhook URL must not contain embedded credentials');
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (allowLocalhostInTest && process.env.NODE_ENV === 'test' && isLocal && ['http:', 'https:'].includes(parsed.protocol)) {
    return parsed.toString();
  }
  if (parsed.protocol !== 'https:') {
    throw new AuthPolicyError(400, 'invalid_webhook_url', 'Webhook destination must use HTTPS');
  }
  if (isLocal || host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata.google.internal') {
    throw new AuthPolicyError(400, 'ssrf_blocked', 'Private, loopback, or internal webhook destinations are blocked');
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    throw new AuthPolicyError(400, 'ssrf_blocked', 'Private IP webhook destinations are blocked');
  }
  return parsed.toString();
}

async function resolveSafeDestinationIp(urlStr, { allowLocalhostInTest = false } = {}) {
  const parsed = new URL(urlStr);
  const host = parsed.hostname.toLowerCase();
  if (allowLocalhostInTest && process.env.NODE_ENV === 'test' && (host === '127.0.0.1' || host === 'localhost')) {
    return { address: '127.0.0.1', family: 4 };
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new AuthPolicyError(400, 'ssrf_blocked', 'Private IP address blocked');
    return { address: host, family: net.isIP(host) };
  }
  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new AuthPolicyError(400, 'dns_resolution_failed', 'Webhook host could not be resolved');
  }
  for (const r of records) {
    if (isPrivateIp(r.address)) {
      throw new AuthPolicyError(400, 'ssrf_blocked', 'Webhook host resolves to a private/internal IP address');
    }
  }
  return { address: records[0].address, family: records[0].family || (net.isIP(records[0].address) || 4) };
}

function postToPinnedAddress(urlStr, { address, family, headers, body, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...headers,
          Host: parsed.host,
          'Content-Length': Buffer.byteLength(body),
        },
        servername: parsed.protocol === 'https:' ? parsed.hostname : undefined,
        lookup: (_hostname, opts, cb) => {
          if (typeof opts === 'function') return opts(null, address, family);
          if (opts && opts.all) return cb(null, [{ address, family }]);
          return cb(null, address, family);
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          return reject(Object.assign(new Error(`Unsafe redirect blocked (HTTP ${res.statusCode})`), { httpStatus: res.statusCode }));
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (total < 4096) {
            chunks.push(chunk);
            total += chunk.length;
          }
        });
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            text: async () => Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Webhook request timed out'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function minimizePayload(value, depth = 0) {
  if (depth > 5 || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => minimizePayload(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) continue;
      out[k] = minimizePayload(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) {
    return value.slice(0, 2000);
  }
  return value;
}

function signWebhookPayload(secret, timestampSec, bodyString) {
  const signedContent = `${timestampSec}.${bodyString}`;
  return crypto.createHmac('sha256', secret).update(signedContent).digest('hex');
}

function toIso(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

function sanitizeEndpoint(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    webhookId: o.webhookId,
    appId: o.appId,
    orgId: o.orgId ?? null,
    ownerUserId: o.ownerUserId ?? null,
    name: o.name,
    url: o.url,
    events: Array.isArray(o.events) ? o.events : [],
    enabled: Boolean(o.enabled),
    hasPreviousSecret: Boolean(o.previousSecretBox && o.previousSecretExpiresAt && new Date(o.previousSecretExpiresAt) > new Date()),
    lastDeliveredAt: toIso(o.lastDeliveredAt),
    lastError: o.lastError ?? null,
    createdAt: toIso(o.createdAt),
    updatedAt: toIso(o.updatedAt),
  };
}

function sanitizeDelivery(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    deliveryId: o.deliveryId,
    eventId: o.eventId,
    webhookId: o.webhookId,
    appId: o.appId,
    orgId: o.orgId ?? null,
    eventType: o.eventType,
    payload: o.payload || {},
    status: o.status,
    attempts: Number(o.attempts || 0),
    maxAttempts: Number(o.maxAttempts || 5),
    nextAttemptAt: toIso(o.nextAttemptAt),
    responseStatus: o.responseStatus ?? null,
    responseSnippet: o.responseSnippet ?? null,
    lastError: o.lastError ?? null,
    deliveredAt: toIso(o.deliveredAt),
    isSynthetic: Boolean(o.isSynthetic),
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

function createMemoryWebhookStore() {
  const endpoints = new Map();
  const deliveries = new Map();

  return {
    async listEndpoints(authContext) {
      const f = scopeFilter(authContext);
      return Array.from(endpoints.values())
        .filter((e) => e.appId === f.appId && (e.orgId || null) === f.orgId && (!f.ownerUserId || e.ownerUserId === f.ownerUserId))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map(sanitizeEndpoint);
    },
    async getEndpointRaw(webhookId, authContext = null) {
      const doc = endpoints.get(webhookId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'webhook');
      return doc ? { ...doc } : null;
    },
    async findSubscribedEndpoints(appId, orgId, eventType) {
      return Array.from(endpoints.values()).filter(
        (e) => e.enabled && e.appId === appId && (e.orgId || null) === (orgId || null) && e.events.includes(eventType),
      );
    },
    async createEndpoint(record) {
      const now = new Date().toISOString();
      const doc = { ...record, createdAt: now, updatedAt: now };
      endpoints.set(doc.webhookId, doc);
      return sanitizeEndpoint(doc);
    },
    async updateEndpoint(webhookId, authContext, patch) {
      const doc = endpoints.get(webhookId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'webhook');
      if (!doc) return null;
      Object.assign(doc, patch, { updatedAt: new Date().toISOString() });
      return sanitizeEndpoint(doc);
    },
    async deleteEndpoint(webhookId, authContext) {
      const doc = endpoints.get(webhookId) || null;
      assertResourceAccess(authContext, doc, 'webhook');
      endpoints.delete(webhookId);
      return true;
    },
    async createDelivery(record) {
      const now = new Date().toISOString();
      const doc = { ...record, createdAt: now, updatedAt: now };
      deliveries.set(doc.deliveryId, doc);
      return sanitizeDelivery(doc);
    },
    async getDelivery(deliveryId) {
      const doc = deliveries.get(deliveryId) || null;
      return doc ? sanitizeDelivery(doc) : null;
    },
    async updateDelivery(deliveryId, patch) {
      const doc = deliveries.get(deliveryId);
      if (!doc) return null;
      Object.assign(doc, patch, { updatedAt: new Date().toISOString() });
      return sanitizeDelivery(doc);
    },
    async listDeliveries(webhookId, { limit = 50, offset = 0 } = {}) {
      const matched = Array.from(deliveries.values())
        .filter((d) => d.webhookId === webhookId)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      return { items: matched.slice(offset, offset + limit).map(sanitizeDelivery), total: matched.length, limit, offset };
    },
    async findDueDeliveries(now = new Date(), limit = 25) {
      const nowMs = now.getTime();
      return Array.from(deliveries.values())
        .filter((d) => ['pending', 'retrying'].includes(d.status) && (!d.nextAttemptAt || new Date(d.nextAttemptAt).getTime() <= nowMs))
        .slice(0, limit)
        .map(sanitizeDelivery);
    },
    async claimNextDelivery(workerId, leaseMs = 30000, now = new Date()) {
      const nowMs = now.getTime();
      for (const d of deliveries.values()) {
        if (!['pending', 'retrying'].includes(d.status)) continue;
        if (d.nextAttemptAt && new Date(d.nextAttemptAt).getTime() > nowMs) continue;
        d.status = 'delivering';
        d.leaseOwner = workerId;
        d.leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
        d.updatedAt = now.toISOString();
        return sanitizeDelivery(d);
      }
      return null;
    },
    async reclaimExpiredDeliveryLeases(now = new Date()) {
      const nowMs = now.getTime();
      let count = 0;
      for (const d of deliveries.values()) {
        if (d.status === 'delivering' && d.leaseExpiresAt && new Date(d.leaseExpiresAt).getTime() <= nowMs) {
          d.status = 'retrying';
          d.leaseOwner = null;
          d.leaseExpiresAt = null;
          d.nextAttemptAt = now.toISOString();
          count++;
        }
      }
      return count;
    },
    clear() {
      endpoints.clear();
      deliveries.clear();
    },
  };
}

function createMongoWebhookStore(models = {}) {
  const Endpoints = models.WebhookEndpointModel || WebhookEndpointModel;
  const Deliveries = models.WebhookDeliveryModel || WebhookDeliveryModel;

  return {
    async listEndpoints(authContext) {
      const docs = await Endpoints.find(scopeFilter(authContext)).sort({ createdAt: -1 }).lean();
      return docs.map(sanitizeEndpoint);
    },
    async getEndpointRaw(webhookId, authContext = null) {
      const doc = await Endpoints.findOne({ webhookId }).lean();
      if (authContext) assertResourceAccess(authContext, doc, 'webhook');
      return doc;
    },
    async findSubscribedEndpoints(appId, orgId, eventType) {
      return Endpoints.find({ appId, orgId: orgId || null, enabled: true, events: eventType }).lean();
    },
    async createEndpoint(record) {
      const created = await Endpoints.create(record);
      return sanitizeEndpoint(created);
    },
    async updateEndpoint(webhookId, authContext, patch) {
      const doc = await Endpoints.findOne({ webhookId }).lean();
      if (authContext) assertResourceAccess(authContext, doc, 'webhook');
      if (!doc) return null;
      const updated = await Endpoints.findOneAndUpdate({ webhookId }, { $set: patch }, { new: true }).lean();
      return sanitizeEndpoint(updated);
    },
    async deleteEndpoint(webhookId, authContext) {
      const doc = await Endpoints.findOne({ webhookId }).lean();
      assertResourceAccess(authContext, doc, 'webhook');
      await Endpoints.deleteOne({ webhookId });
      return true;
    },
    async createDelivery(record) {
      const created = await Deliveries.create(record);
      return sanitizeDelivery(created);
    },
    async getDelivery(deliveryId) {
      return sanitizeDelivery(await Deliveries.findOne({ deliveryId }).lean());
    },
    async updateDelivery(deliveryId, patch) {
      const updated = await Deliveries.findOneAndUpdate({ deliveryId }, { $set: patch }, { new: true }).lean();
      return sanitizeDelivery(updated);
    },
    async listDeliveries(webhookId, { limit = 50, offset = 0 } = {}) {
      const [docs, total] = await Promise.all([
        Deliveries.find({ webhookId }).sort({ createdAt: -1 }).skip(offset).limit(limit).lean(),
        Deliveries.countDocuments({ webhookId }),
      ]);
      return { items: docs.map(sanitizeDelivery), total, limit, offset };
    },
    async findDueDeliveries(now = new Date(), limit = 25) {
      const docs = await Deliveries.find({
        status: { $in: ['pending', 'retrying'] },
        nextAttemptAt: { $lte: now },
      })
        .sort({ nextAttemptAt: 1 })
        .limit(limit)
        .lean();
      return docs.map(sanitizeDelivery);
    },
    async claimNextDelivery(workerId, leaseMs = 30000, now = new Date()) {
      const doc = await Deliveries.findOneAndUpdate(
        {
          status: { $in: ['pending', 'retrying'] },
          nextAttemptAt: { $lte: now },
        },
        {
          $set: {
            status: 'delivering',
            leaseOwner: workerId,
            leaseExpiresAt: new Date(now.getTime() + leaseMs),
          },
        },
        { sort: { nextAttemptAt: 1 }, new: true },
      ).lean();
      return sanitizeDelivery(doc);
    },
    async reclaimExpiredDeliveryLeases(now = new Date()) {
      const res = await Deliveries.updateMany(
        { status: 'delivering', leaseExpiresAt: { $lte: now } },
        { $set: { status: 'retrying', leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: now } },
      );
      return res.modifiedCount || 0;
    },
    clear() {},
  };
}

function getDefaultWebhookStore() {
  if (process.env.MONGODB_URI) return createMongoWebhookStore();
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory webhook storage is prohibited.');
  }
  return createMemoryWebhookStore();
}

const defaultWebhookStore = getDefaultWebhookStore();

function createWebhookService(deps = {}) {
  const store = deps.store || defaultWebhookStore;
  const fetchImpl = deps.fetchImpl || null;
  const allowLocalhostInTest = Boolean(deps.allowLocalhostInTest);
  const workerId = deps.workerId || `whwrk_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  let timer = null;

  async function createWebhook(authContext, input = {}) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 100) {
      throw new AuthPolicyError(400, 'invalid_webhook', 'Webhook name (1-100 chars) is required');
    }
    const url = validateWebhookUrlSyntax(input.url, { allowLocalhostInTest });
    const events = Array.isArray(input.events) && input.events.length > 0 ? input.events : WEBHOOK_EVENTS;
    const invalidEvents = events.filter((e) => !WEBHOOK_EVENTS.includes(e));
    if (invalidEvents.length > 0) {
      throw new AuthPolicyError(400, 'invalid_events', `Unsupported webhook event(s): ${invalidEvents.join(', ')}`);
    }

    const secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
    const created = await store.createEndpoint({
      webhookId: `whk_${crypto.randomUUID()}`,
      appId: authContext.appId,
      orgId: authContext.orgId || null,
      ownerUserId: authContext.userId || null,
      name,
      url,
      events: [...new Set(events)],
      secretBox: sealSecret(secret),
      previousSecretBox: null,
      previousSecretExpiresAt: null,
      enabled: input.enabled !== false,
      lastDeliveredAt: null,
      lastError: null,
    });
    return { webhook: created, signingSecret: secret };
  }

  async function rotateSecret(webhookId, authContext) {
    const raw = await store.getEndpointRaw(webhookId, authContext);
    const newSecret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
    const graceUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const updated = await store.updateEndpoint(webhookId, authContext, {
      previousSecretBox: raw.secretBox,
      previousSecretExpiresAt: graceUntil,
      secretBox: sealSecret(newSecret),
    });
    return { webhook: updated, signingSecret: newSecret, previousSecretValidUntil: graceUntil.toISOString() };
  }

  async function deliverOne(delivery) {
    const endpoint = await store.getEndpointRaw(delivery.webhookId);
    if (!endpoint || !endpoint.enabled) {
      return store.updateDelivery(delivery.deliveryId, {
        status: 'dead_letter',
        lastError: 'Webhook endpoint disabled or deleted',
      });
    }

    const nextAttemptNum = Number(delivery.attempts || 0) + 1;
    const timestampSec = Math.floor(Date.now() / 1000);
    const envelope = {
      id: delivery.eventId,
      type: delivery.eventType,
      createdAt: new Date(timestampSec * 1000).toISOString(),
      synthetic: Boolean(delivery.isSynthetic),
      data: minimizePayload(delivery.payload),
    };
    const bodyStr = JSON.stringify(envelope);
    const secret = openSecret(endpoint.secretBox);
    const sigParts = [`t=${timestampSec}`, `v1=${signWebhookPayload(secret, timestampSec, bodyStr)}`];
    if (endpoint.previousSecretBox && endpoint.previousSecretExpiresAt && new Date(endpoint.previousSecretExpiresAt) > new Date()) {
      const prevSecret = openSecret(endpoint.previousSecretBox);
      if (prevSecret) sigParts.push(`v1_prev=${signWebhookPayload(prevSecret, timestampSec, bodyStr)}`);
    }

    try {
      const resolved = await resolveSafeDestinationIp(endpoint.url, { allowLocalhostInTest });
      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'TeleCore-Webhooks/1.0',
        'X-TeleCore-Event-Id': delivery.eventId,
        'X-TeleCore-Event-Type': delivery.eventType,
        'X-TeleCore-Timestamp': String(timestampSec),
        'X-TeleCore-Signature': sigParts.join(','),
      };
      const res = fetchImpl
        ? await fetchImpl(endpoint.url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
            headers,
            body: bodyStr,
          })
        : await postToPinnedAddress(endpoint.url, {
            address: resolved.address,
            family: resolved.family,
            headers,
            body: bodyStr,
            timeoutMs: 8000,
          });
      const snippet = (await res.text().catch(() => '')).slice(0, 300);
      if (res.ok) {
        const nowIso = new Date().toISOString();
        await store.updateEndpoint(endpoint.webhookId, null, { lastDeliveredAt: nowIso, lastError: null });
        return store.updateDelivery(delivery.deliveryId, {
          status: 'delivered',
          attempts: nextAttemptNum,
          responseStatus: res.status,
          responseSnippet: snippet,
          lastError: null,
          deliveredAt: nowIso,
          leaseOwner: null,
          leaseExpiresAt: null,
        });
      }
      throw Object.assign(new Error(`HTTP ${res.status}`), { httpStatus: res.status, snippet });
    } catch (err) {
      const maxAttempts = Number(delivery.maxAttempts || 5);
      const isDead = nextAttemptNum >= maxAttempts;
      const backoffSec = 30 * Math.pow(2, nextAttemptNum - 1);
      await store.updateEndpoint(endpoint.webhookId, null, { lastError: err.message });
      return store.updateDelivery(delivery.deliveryId, {
        status: isDead ? 'dead_letter' : 'retrying',
        attempts: nextAttemptNum,
        responseStatus: err.httpStatus || null,
        responseSnippet: err.snippet || null,
        lastError: err.message,
        nextAttemptAt: isDead ? null : new Date(Date.now() + backoffSec * 1000).toISOString(),
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    }
  }

  async function enqueueEvent(eventType, data = {}, { isSynthetic = false, webhookId = null } = {}) {
    if (!WEBHOOK_EVENTS.includes(eventType)) return [];
    let targets = [];
    if (webhookId) {
      const ep = await store.getEndpointRaw(webhookId);
      if (ep) targets = [ep];
    } else if (data.appId) {
      targets = await store.findSubscribedEndpoints(data.appId, data.orgId || null, eventType);
    }
    const created = [];
    for (const ep of targets) {
      const dlv = await store.createDelivery({
        deliveryId: `dlv_${crypto.randomUUID()}`,
        eventId: `evt_${crypto.randomUUID()}`,
        webhookId: ep.webhookId,
        appId: ep.appId,
        orgId: ep.orgId || null,
        eventType,
        payload: minimizePayload(data),
        status: 'pending',
        attempts: 0,
        maxAttempts: isSynthetic ? 1 : 5,
        nextAttemptAt: new Date().toISOString(),
        isSynthetic,
      });
      created.push(dlv);
    }
    return created;
  }

  async function sendTestWebhook(webhookId, authContext, eventType = 'call.completed') {
    const ep = await store.getEndpointRaw(webhookId, authContext);
    const selectedEvent = WEBHOOK_EVENTS.includes(eventType) ? eventType : 'call.completed';
    const [dlv] = await enqueueEvent(
      selectedEvent,
      {
        appId: ep.appId,
        orgId: ep.orgId,
        voiceSessionId: 'vs_synthetic_test',
        status: 'completed',
        durationSeconds: 42,
        summary: 'Synthetic webhook verification event from TeleAI.',
      },
      { isSynthetic: true, webhookId: ep.webhookId },
    );
    return deliverOne(dlv);
  }

  async function replayDelivery(deliveryId, authContext) {
    const dlv = await store.getDelivery(deliveryId);
    if (!dlv) throw new AuthPolicyError(404, 'not_found', 'Webhook delivery not found');
    await store.getEndpointRaw(dlv.webhookId, authContext); // enforces tenant ownership
    const reset = await store.updateDelivery(deliveryId, {
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date().toISOString(),
      lastError: null,
    });
    return deliverOne(reset);
  }

  async function processPendingDeliveries(now = new Date(), maxBatch = 25) {
    await store.reclaimExpiredDeliveryLeases(now);
    const results = [];
    for (let i = 0; i < maxBatch; i++) {
      const claimed = await store.claimNextDelivery(workerId, 30000, now);
      if (!claimed) break;
      results.push(await deliverOne(claimed));
    }
    return results;
  }

  function start(intervalMs = 5000) {
    if (timer) return;
    timer = setInterval(() => {
      void processPendingDeliveries().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    store,
    createWebhook,
    rotateSecret,
    enqueueEvent,
    deliverOne,
    sendTestWebhook,
    replayDelivery,
    processPendingDeliveries,
    start,
    stop,
    validateWebhookUrlSyntax,
  };
}

const defaultWebhookService = createWebhookService();

module.exports = {
  WEBHOOK_EVENTS,
  validateWebhookUrlSyntax,
  signWebhookPayload,
  minimizePayload,
  createMemoryWebhookStore,
  createMongoWebhookStore,
  defaultWebhookStore,
  createWebhookService,
  defaultWebhookService,
};

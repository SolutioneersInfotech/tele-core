const crypto = require('node:crypto');
const { AuthPolicyError } = require('../auth/authService');
const { isMongoConnected } = require('../db/mongo');
const { redactMetadata } = require('./rbacService');

function logStructured(level, event, meta = {}) {
  if (process.env.NODE_ENV === 'test' && process.env.LOG_IN_TESTS !== 'true') return;
  const entry = {
    ts: new Date().toISOString(),
    level,
    service: 'tele-core',
    event,
    ...redactMetadata(meta),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function createCircuitBreaker({ name, failureThreshold = 5, cooldownMs = 30000 } = {}) {
  let state = 'closed'; // closed | open | half_open
  let failures = 0;
  let openedAt = 0;
  let totalTrips = 0;

  async function execute(fn) {
    if (state === 'open') {
      if (Date.now() - openedAt >= cooldownMs) {
        state = 'half_open';
      } else {
        throw new AuthPolicyError(503, 'circuit_open', `Provider circuit breaker "${name}" is open`);
      }
    }
    try {
      const res = await fn();
      failures = 0;
      state = 'closed';
      return res;
    } catch (err) {
      failures += 1;
      if (failures >= failureThreshold || state === 'half_open') {
        state = 'open';
        openedAt = Date.now();
        totalTrips += 1;
      }
      throw err;
    }
  }

  function status() {
    return { name, state, failures, failureThreshold, cooldownMs, totalTrips };
  }

  return { execute, status };
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function createObservabilityService(deps = {}) {
  const startedAt = Date.now();
  const requestDurations = [];
  const providerLatencies = new Map();
  const providerErrors = new Map();
  const workerHeartbeats = new Map();
  const breakers = new Map();
  let totalRequests = 0;
  let errorRequests = 0;

  function recordRequest(durationMs, statusCode) {
    totalRequests += 1;
    if (statusCode >= 500) errorRequests += 1;
    requestDurations.push(durationMs);
    if (requestDurations.length > 500) requestDurations.shift();
  }

  function recordProviderCall(provider, durationMs, ok = true) {
    if (!providerLatencies.has(provider)) providerLatencies.set(provider, []);
    const arr = providerLatencies.get(provider);
    arr.push(durationMs);
    if (arr.length > 200) arr.shift();
    if (!ok) providerErrors.set(provider, (providerErrors.get(provider) || 0) + 1);
  }

  function heartbeat(workerName, extra = {}) {
    workerHeartbeats.set(workerName, {
      worker: workerName,
      lastSeenAt: new Date().toISOString(),
      ...extra,
    });
  }

  function getBreaker(name, opts = {}) {
    if (!breakers.has(name)) {
      breakers.set(name, createCircuitBreaker({ name, ...opts }));
    }
    return breakers.get(name);
  }

  function middleware() {
    return (req, res, next) => {
      const start = process.hrtime.bigint();
      const correlationId = String(req.headers['x-correlation-id'] || crypto.randomUUID()).slice(0, 128);
      req.correlationId = correlationId;
      res.setHeader('X-Correlation-Id', correlationId);
      // Production security headers
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
      res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), payment=()');
      if (process.env.NODE_ENV === 'production') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      }

      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        recordRequest(ms, res.statusCode);
        if (res.statusCode >= 500) {
          logStructured('error', 'http.request.error', {
            correlationId,
            method: req.method,
            path: req.originalUrl?.split('?')[0],
            statusCode: res.statusCode,
            durationMs: Number(ms.toFixed(2)),
          });
        }
      });
      next();
    };
  }

  async function reconcileOrphanedSessions(sessionStore, maxAgeMs = 30 * 60 * 1000) {
    if (!sessionStore || typeof sessionStore.listSessions !== 'function') return { reconciled: 0 };
    const active = await sessionStore.listSessions({ status: 'active' }, { limit: 100, offset: 0 }).catch(() => ({ items: [] }));
    const cutoff = Date.now() - maxAgeMs;
    let reconciled = 0;
    for (const s of active.items || []) {
      const updated = new Date(s.updatedAt || s.createdAt || 0).getTime();
      if (updated > 0 && updated < cutoff) {
        await sessionStore.terminateSession(s.voiceSessionId, {
          callStatus: 'ended',
          outcome: 'orphaned_reconciled',
        }).catch(() => {});
        reconciled += 1;
      }
    }
    heartbeat('session_reconciler', { reconciled });
    return { reconciled };
  }

  async function getHealthSnapshot(context = {}) {
    const mem = process.memoryUsage();
    const providerStats = {};
    for (const [p, arr] of providerLatencies.entries()) {
      providerStats[p] = {
        samples: arr.length,
        p50Ms: percentile(arr, 50),
        p95Ms: percentile(arr, 95),
        errors: providerErrors.get(p) || 0,
      };
    }

    const activeFilter = { status: 'active' };
    if (context.appId) activeFilter.appId = context.appId;
    if (context.orgId !== undefined) activeFilter.orgId = context.orgId;
    const activeCalls = context.sessionStore
      ? ((await context.sessionStore.listSessions(activeFilter, { limit: 100, offset: 0 }).catch(() => ({ total: 0 }))).total || 0)
      : 0;

    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      nodeVersion: process.version,
      memory: {
        rssMb: Number((mem.rss / 1048576).toFixed(1)),
        heapUsedMb: Number((mem.heapUsed / 1048576).toFixed(1)),
        heapTotalMb: Number((mem.heapTotal / 1048576).toFixed(1)),
      },
      http: {
        totalRequests,
        errorRequests,
        errorRatePct: totalRequests ? Number(((errorRequests / totalRequests) * 100).toFixed(2)) : 0,
        p50Ms: percentile(requestDurations, 50),
        p95Ms: percentile(requestDurations, 95),
      },
      readiness: {
        mongodb: process.env.MONGODB_URI ? (isMongoConnected() ? 'connected' : 'disconnected') : 'memory_mode',
        recordingStorage: process.env.RECORDING_STORAGE_PROVIDER || 'none',
        otelExportConfigured: Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT),
      },
      workload: {
        activeCalls,
        workers: [...workerHeartbeats.values()],
        circuitBreakers: [...breakers.values()].map((b) => b.status()),
      },
      providers: providerStats,
    };
  }

  return {
    logStructured,
    middleware,
    recordRequest,
    recordProviderCall,
    heartbeat,
    getBreaker,
    reconcileOrphanedSessions,
    getHealthSnapshot,
  };
}

module.exports = {
  logStructured,
  createCircuitBreaker,
  createObservabilityService,
};

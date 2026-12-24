const crypto = require('node:crypto');

const DEFAULT_SERVICE_CLIENTS = {
  'svc-hireastra-to-telecore': {
    appId: 'hireastra',
    allowedScopes: ['telecore:calls.read', 'telecore:calls.write'],
  },
  'svc-bizwapp-to-telecore': {
    appId: 'bizwapp',
    allowedScopes: ['telecore:messages.write'],
  },
};

let ephemeralStreamSecret = null;

function getStreamSigningSecret() {
  if (process.env.TELECORE_STREAM_SIGNING_SECRET) {
    return process.env.TELECORE_STREAM_SIGNING_SECRET;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('TELECORE_STREAM_SIGNING_SECRET is required in production.');
  }
  if (!ephemeralStreamSecret) {
    ephemeralStreamSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralStreamSecret;
}

function parseServiceClients() {
  const raw = process.env.AUTH_SERVICE_CLIENTS_JSON;
  if (!raw) {
    return DEFAULT_SERVICE_CLIENTS;
  }
  const parsed = JSON.parse(raw);
  return { ...DEFAULT_SERVICE_CLIENTS, ...parsed };
}

function getAuthConfig() {
  const issuer = (process.env.AUTH_ISSUER || 'https://auth.solutioneers.in').replace(/\/+$/, '');
  const jwksUri = process.env.AUTH_JWKS_URI || `${issuer}/.well-known/jwks.json`;
  const audience = process.env.AUTH_AUDIENCE || 'https://api.tele-core.solutioneers.internal';
  const clientId = process.env.AUTH_CLIENT_ID || 'tele-core-web';
  const allowedUserApps = (process.env.AUTH_ALLOWED_USER_APPS || 'tele-core')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const rawTtl = Number(process.env.WS_SESSION_TOKEN_TTL_SECONDS || 300);
  const wsTokenTtlSeconds = Number.isFinite(rawTtl)
    ? Math.min(Math.max(Math.trunc(rawTtl), 30), 300)
    : 300;

  const corsAllowedOrigins = (
    process.env.CORS_ALLOWED_ORIGINS ||
    'https://teleai.solutioneers.in,http://localhost:3000,http://localhost:5173,http://localhost:4028'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((origin) => {
      try {
        return new URL(origin).origin;
      } catch {
        return origin;
      }
    });

  return {
    issuer,
    jwksUri,
    audience,
    clientId,
    allowedUserApps,
    jwksCacheMaxAgeMs: Number(process.env.AUTH_JWKS_CACHE_MAX_AGE_MS || 600000),
    jwksCooldownMs: Number(process.env.AUTH_JWKS_COOLDOWN_MS || 30000),
    clockToleranceSeconds: Number(process.env.AUTH_CLOCK_TOLERANCE_SECONDS || 5),
    wsTokenTtlSeconds,
    corsAllowedOrigins,
    serviceClients: parseServiceClients(),
    twilioWebhookVerify:
      process.env.NODE_ENV === 'production'
        ? true
        : process.env.TWILIO_WEBHOOK_VERIFY !== 'false',
    twilioWebhookBaseUrl: process.env.TWILIO_WEBHOOK_BASE_URL || '',
  };
}

module.exports = {
  DEFAULT_SERVICE_CLIENTS,
  getAuthConfig,
  getStreamSigningSecret,
};

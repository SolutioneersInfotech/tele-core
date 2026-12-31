const { getAuthConfig } = require('./config');

let sdkPromise = null;

async function loadAuthSdks() {
  if (!sdkPromise) {
    sdkPromise = Promise.all([
      import('@solutioneers/auth-core'),
      import('@solutioneers/auth-server'),
    ]).then(([authCore, authServer]) => ({ authCore, authServer }));
  }
  return sdkPromise;
}

class AuthPolicyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'AuthPolicyError';
    this.status = status;
    this.code = code;
  }
}

function extractBearerToken(authHeader) {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer' || !parts[1]) {
    return null;
  }
  return parts[1];
}

function createAuthService(overrides = {}) {
  let verifierInstance = null;

  async function getVerifier() {
    if (verifierInstance) return verifierInstance;
    const { authCore } = await loadAuthSdks();
    const cfg = getAuthConfig();
    verifierInstance = new authCore.JwksTokenVerifier({
      issuer: overrides.issuer || cfg.issuer,
      audience: overrides.audience || cfg.audience,
      jwksUri: overrides.jwksUri || cfg.jwksUri,
      localJwks: overrides.localJwks,
      cacheMaxAgeMs: cfg.jwksCacheMaxAgeMs,
      cooldownDurationMs: cfg.jwksCooldownMs,
      clockToleranceSeconds: cfg.clockToleranceSeconds,
    });
    return verifierInstance;
  }

  async function verifyAndBuildContext(token, options = {}) {
    const {
      allowedFlows = ['access', 'service'],
      requiredPermissions = [],
      requiredScopes = [],
      allowAdminOverride = true,
    } = options;

    const { authCore } = await loadAuthSdks();
    const cfg = { ...getAuthConfig(), ...overrides };
    const verifier = await getVerifier();

    const claims = await verifier.verifyAccessToken(token);

    if (!allowedFlows.includes(claims.token_use)) {
      throw new AuthPolicyError(
        403,
        'invalid_token_use',
        `Token use '${claims.token_use}' is not permitted for this endpoint`,
      );
    }

    if (claims.token_use === 'access') {
      const isPlatformAdmin = Boolean(claims.is_platform_admin);
      if (!isPlatformAdmin) {
        if (!claims.app || !cfg.allowedUserApps.includes(claims.app)) {
          throw new AuthPolicyError(
            403,
            'forbidden_application',
            'User token does not belong to an authorized Tele-Core application',
          );
        }
      }

      const isAdmin = isPlatformAdmin || authCore.hasRole(claims, 'admin');
      if (requiredPermissions.length > 0 && !(allowAdminOverride && isAdmin)) {
        const missing = requiredPermissions.filter((p) => !authCore.hasPermission(claims, p));
        if (missing.length > 0) {
          throw new AuthPolicyError(
            403,
            'insufficient_permissions',
            `Missing required permission(s): ${missing.join(', ')}`,
          );
        }
      }

      return {
        claims,
        authContext: {
          flow: 'user',
          tokenUse: 'access',
          userId: claims.sub,
          clientId: claims.client_id,
          appId: claims.app || 'tele-core',
          orgId: claims.org_id || null,
          isAdmin,
          isPlatformAdmin,
          roles: claims.roles || [],
          permissions: claims.permissions || [],
          scopes: [],
        },
      };
    }

    // M2M service token flow (token_use === 'service')
    const servicePolicy = cfg.serviceClients[claims.client_id];
    if (!servicePolicy) {
      throw new AuthPolicyError(
        403,
        'unknown_service_client',
        `Service client '${claims.client_id}' is not registered for Tele-Core`,
      );
    }

    const tokenScopes = (claims.scope || '').split(/\s+/).filter(Boolean);
    for (const reqScope of requiredScopes) {
      if (!authCore.hasScope(claims, reqScope) || !servicePolicy.allowedScopes.includes(reqScope)) {
        throw new AuthPolicyError(
          403,
          'insufficient_scope',
          `Service client '${claims.client_id}' lacks required scope '${reqScope}'`,
        );
      }
    }

    return {
      claims,
      authContext: {
        flow: 'service',
        tokenUse: 'service',
        userId: null,
        clientId: claims.client_id,
        appId: servicePolicy.appId,
        orgId: null,
        isAdmin: false,
        isPlatformAdmin: false,
        roles: [],
        permissions: [],
        scopes: tokenScopes,
      },
    };
  }

  function authenticate(options = {}) {
    return async (req, res, next) => {
      const apiKeyHeader = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : null;
      const bearer = extractBearerToken(req.headers.authorization);
      const rawApiKey = apiKeyHeader || (bearer && bearer.startsWith('tc_live_') ? bearer : null);

      if (rawApiKey) {
        try {
          const apiKeySvc = overrides.apiKeyService || require('../services/apiKeyService').defaultApiKeyService;
          const { claims, authContext, rateLimit } = await apiKeySvc.verifyApiKey(rawApiKey, options);
          if (rateLimit) {
            res.setHeader('X-RateLimit-Limit', String(rateLimit.limit));
            res.setHeader('X-RateLimit-Remaining', String(rateLimit.remaining));
            res.setHeader('X-RateLimit-Reset', String(rateLimit.resetAtEpochSeconds));
          }
          req.auth = claims;
          req.authContext = authContext;
          return next();
        } catch (err) {
          if (err instanceof AuthPolicyError) {
            if (err.rateLimit) {
              res.setHeader('X-RateLimit-Limit', String(err.rateLimit.limit));
              res.setHeader('X-RateLimit-Remaining', '0');
              res.setHeader('X-RateLimit-Reset', String(err.rateLimit.resetAtEpochSeconds));
              res.setHeader('Retry-After', String(err.rateLimit.retryAfterSeconds));
            }
            return res.status(err.status).json({ code: err.code, message: err.message });
          }
          return res.status(401).json({ code: 'invalid_api_key', message: 'Invalid or expired API key' });
        }
      }

      if (!bearer) {
        return res.status(401).json({
          code: 'unauthorized',
          message: 'Missing or malformed Bearer token',
        });
      }

      try {
        const { claims, authContext } = await verifyAndBuildContext(bearer, options);
        req.auth = claims;
        req.authContext = authContext;
        return next();
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        if (err && typeof err.status === 'number' && typeof err.code === 'string') {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(401).json({
          code: 'invalid_token',
          message: 'Invalid or expired access token',
        });
      }
    };
  }

  async function getSdkExpressHelpers() {
    const { authServer } = await loadAuthSdks();
    const verifier = await getVerifier();
    return {
      authMiddleware: authServer.createExpressAuthMiddleware(verifier),
      requireRoles: authServer.requireRoles,
      requirePermissions: authServer.requirePermissions,
      requireScopes: authServer.requireScopes,
    };
  }

  return {
    getVerifier,
    verifyAndBuildContext,
    authenticate,
    getSdkExpressHelpers,
  };
}

function assertSessionAccess(authContext, session, opts = {}) {
  if (!authContext) {
    throw new AuthPolicyError(401, 'unauthorized', 'Authentication required');
  }

  if (authContext.flow === 'user' && authContext.isPlatformAdmin) {
    return;
  }

  if (session.appId !== authContext.appId) {
    throw new AuthPolicyError(
      403,
      'cross_app_forbidden',
      'Cross-application session access is prohibited',
    );
  }

  if (authContext.flow === 'service') {
    if (session.createdByClientId && session.createdByClientId !== authContext.clientId) {
      throw new AuthPolicyError(
        403,
        'forbidden_service_client',
        'Service client cannot access a session created by another client',
      );
    }
    if (opts.requestedOrgId !== undefined && (session.orgId || null) !== (opts.requestedOrgId || null)) {
      throw new AuthPolicyError(
        403,
        'cross_tenant_forbidden',
        'Requested organization does not match session tenant',
      );
    }
    return;
  }

  // User flow: strict tenant match including null organization cases
  if ((session.orgId || null) !== (authContext.orgId || null)) {
    throw new AuthPolicyError(
      403,
      'cross_tenant_forbidden',
      'Cross-tenant session access is prohibited',
    );
  }

  if (!authContext.isAdmin) {
    if (!session.ownerUserId || session.ownerUserId !== authContext.userId) {
      throw new AuthPolicyError(
        403,
        'forbidden_resource_owner',
        'You do not own this voice session',
      );
    }
  }
}

function requireGlobalLegacyAdmin(req, res, next) {
  const ctx = req.authContext;
  if (!ctx) {
    return res.status(401).json({ code: 'unauthorized', message: 'Authentication required' });
  }
  if (ctx.flow === 'user' && (ctx.isPlatformAdmin || ctx.isAdmin)) {
    return next();
  }
  return res.status(403).json({
    code: 'forbidden_legacy_resource',
    message: 'Legacy global recordings, uploads, and transcriptions require administrator privileges',
  });
}

const defaultAuthService = createAuthService();

module.exports = {
  AuthPolicyError,
  extractBearerToken,
  createAuthService,
  assertSessionAccess,
  requireGlobalLegacyAdmin,
  defaultAuthService,
  loadAuthSdks,
};

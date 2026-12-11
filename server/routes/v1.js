const express = require('express');
const { getAuthConfig } = require('../auth/config');
const { assertSessionAccess, AuthPolicyError, defaultAuthService } = require('../auth/authService');
const { issueStreamToken } = require('../auth/streamToken');
const { defaultSessionStore, IdempotencyConflictError } = require('../sessions/sessionStore');

function formatSessionDto(session) {
  return {
    voiceSessionId: session.voiceSessionId,
    appId: session.appId,
    orgId: session.orgId,
    ownerUserId: session.ownerUserId,
    externalSessionId: session.externalSessionId,
    language: session.language,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    endedAt: session.endedAt,
  };
}

function resolveWsEndpoint(req) {
  if (process.env.TELECORE_PUBLIC_WS_URL) {
    return process.env.TELECORE_PUBLIC_WS_URL.replace(/\/+$/, '');
  }
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const wsProto = proto === 'https' ? 'wss' : 'ws';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'localhost:8080';
  return `${wsProto}://${host}/ws`;
}

function createV1Router(deps = {}) {
  const authService = deps.authService || defaultAuthService;
  const sessionStore = deps.sessionStore || defaultSessionStore;
  const router = express.Router();

  router.get('/health', (_req, res) => {
    const cfg = getAuthConfig();
    res.json({
      status: 'ok',
      service: 'tele-core',
      version: 'v1',
      auth: {
        issuer: cfg.issuer,
        audience: cfg.audience,
        jwksUri: cfg.jwksUri,
      },
      timestamp: new Date().toISOString(),
    });
  });

  router.post(
    '/sessions',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const headerKey = req.headers['idempotency-key'];
        const idempotencyKey =
          typeof headerKey === 'string' && headerKey.trim()
            ? headerKey.trim()
            : typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
              ? body.idempotencyKey.trim()
              : null;

        if (req.authContext.flow === 'user' && req.authContext.orgId && body.orgId && body.orgId !== req.authContext.orgId) {
          throw new AuthPolicyError(403, 'cross_tenant_forbidden', 'orgId does not match authenticated tenant');
        }

        const effectiveOrgId =
          req.authContext.flow === 'user'
            ? req.authContext.orgId
            : typeof body.orgId === 'string' && body.orgId.trim()
              ? body.orgId.trim()
              : null;

        const effectiveOwnerUserId =
          req.authContext.flow === 'user'
            ? req.authContext.userId
            : typeof body.subjectUserId === 'string' && body.subjectUserId.trim()
              ? body.subjectUserId.trim()
              : null;

        const { session, idempotentReplay } = sessionStore.createSession({
          appId: req.authContext.appId,
          orgId: effectiveOrgId,
          ownerUserId: effectiveOwnerUserId,
          createdByClientId: req.authContext.clientId,
          externalSessionId: typeof body.externalSessionId === 'string' ? body.externalSessionId : null,
          language: typeof body.language === 'string' && body.language.trim() ? body.language.trim() : 'en-IN',
          metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
          idempotencyKey,
        });

        return res.status(idempotentReplay ? 200 : 201).json({
          ...formatSessionDto(session),
          idempotentReplay,
        });
      } catch (err) {
        if (err instanceof IdempotencyConflictError || err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Failed to create voice session' });
      }
    },
  );

  router.post(
    '/sessions/:sessionId/credentials',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    (req, res) => {
      try {
        const session = sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }

        assertSessionAccess(req.authContext, session);

        if (session.status === 'ended') {
          return res.status(409).json({ code: 'session_ended', message: 'Cannot issue credentials for an ended session' });
        }

        const { token, expiresAt, expiresIn } = issueStreamToken({
          sessionId: session.voiceSessionId,
          appId: session.appId,
          orgId: session.orgId,
          ownerUserId: session.ownerUserId,
        });

        const baseWsUrl = resolveWsEndpoint(req);
        const separator = baseWsUrl.includes('?') ? '&' : '?';

        return res.json({
          voiceSessionId: session.voiceSessionId,
          token,
          expiresAt,
          expiresIn,
          endpointUrl: `${baseWsUrl}${separator}token=${encodeURIComponent(token)}`,
        });
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Failed to issue stream credentials' });
      }
    },
  );

  router.get(
    '/sessions/:sessionId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    (req, res) => {
      try {
        const session = sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }

        assertSessionAccess(req.authContext, session);
        return res.json(formatSessionDto(session));
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Failed to fetch voice session' });
      }
    },
  );

  router.post(
    '/sessions/:sessionId/terminate',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    (req, res) => {
      try {
        const session = sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }

        assertSessionAccess(req.authContext, session);
        const updated = sessionStore.terminateSession(session.voiceSessionId);
        return res.json(formatSessionDto(updated));
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Failed to terminate voice session' });
      }
    },
  );

  router.post(
    '/messages',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:messages.write'],
      requiredScopes: ['telecore:messages.write'],
    }),
    (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof body.to !== 'string' || !body.to.trim()) {
          return res.status(400).json({ code: 'validation_error', message: 'Recipient "to" is required' });
        }
        if (req.authContext.flow === 'user' && req.authContext.orgId && body.orgId && body.orgId !== req.authContext.orgId) {
          return res.status(403).json({ code: 'cross_tenant_forbidden', message: 'orgId does not match authenticated tenant' });
        }

        const effectiveOrgId =
          req.authContext.flow === 'user'
            ? req.authContext.orgId
            : typeof body.orgId === 'string' && body.orgId.trim()
              ? body.orgId.trim()
              : null;

        const record = sessionStore.recordMessage({
          appId: req.authContext.appId,
          orgId: effectiveOrgId,
          createdByClientId: req.authContext.clientId,
          to: body.to.trim(),
          channel: typeof body.channel === 'string' ? body.channel : 'voice',
          template: body.template || null,
          metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
        });

        return res.status(202).json(record);
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Failed to accept message dispatch' });
      }
    },
  );

  return router;
}

module.exports = {
  createV1Router,
};

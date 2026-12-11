const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { getAuthConfig } = require('../auth/config');
const { assertSessionAccess, AuthPolicyError, defaultAuthService } = require('../auth/authService');
const { issueStreamToken } = require('../auth/streamToken');
const { defaultSessionStore, IdempotencyConflictError } = require('../sessions/sessionStore');

const OPENAPI_PATH = path.join(__dirname, '..', '..', 'docs', 'openapi.json');

function formatSessionDto(session) {
  return {
    voiceSessionId: session.voiceSessionId,
    appId: session.appId,
    orgId: session.orgId,
    subjectUserId: session.subjectUserId ?? session.ownerUserId ?? null,
    externalSessionId: session.externalSessionId,
    interviewSessionId: session.interviewSessionId ?? null,
    targetRole: session.targetRole ?? null,
    language: session.language,
    consentGranted: Boolean(session.consentGranted),
    metadata: session.metadata || {},
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    endedAt: session.endedAt,
  };
}

function validateCreateSessionBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AuthPolicyError(400, 'validation_error', 'Request body must be a JSON object');
  }

  if (body.consentGranted !== true) {
    throw new AuthPolicyError(
      400,
      'consent_required',
      'Explicit consentGranted=true is required before creating a voice session',
    );
  }

  const language = body.language === undefined ? 'en-IN' : body.language;
  if (typeof language !== 'string' || !language.trim() || language.trim().length > 32) {
    throw new AuthPolicyError(400, 'validation_error', 'language must be a non-empty string (max 32 chars)');
  }

  if (body.subjectUserId !== undefined && body.subjectUserId !== null) {
    if (typeof body.subjectUserId !== 'string' || !body.subjectUserId.trim() || body.subjectUserId.length > 128) {
      throw new AuthPolicyError(400, 'validation_error', 'subjectUserId must be a non-empty string (max 128 chars)');
    }
  }

  if (body.externalSessionId !== undefined && body.externalSessionId !== null) {
    if (typeof body.externalSessionId !== 'string' || body.externalSessionId.length > 128) {
      throw new AuthPolicyError(400, 'validation_error', 'externalSessionId must be a string (max 128 chars)');
    }
  }

  if (body.interviewSessionId !== undefined && body.interviewSessionId !== null) {
    if (typeof body.interviewSessionId !== 'string' || body.interviewSessionId.length > 128) {
      throw new AuthPolicyError(400, 'validation_error', 'interviewSessionId must be a string (max 128 chars)');
    }
  }

  if (body.targetRole !== undefined && body.targetRole !== null) {
    if (typeof body.targetRole !== 'string' || !body.targetRole.trim() || body.targetRole.length > 160) {
      throw new AuthPolicyError(400, 'validation_error', 'targetRole must be a non-empty string (max 160 chars)');
    }
  }

  if (body.metadata !== undefined && (typeof body.metadata !== 'object' || body.metadata === null || Array.isArray(body.metadata))) {
    throw new AuthPolicyError(400, 'validation_error', 'metadata must be a plain JSON object');
  }

  const rawMeta = body.metadata || {};
  const interviewSessionId =
    (typeof body.interviewSessionId === 'string' && body.interviewSessionId.trim()) ||
    (typeof rawMeta.interviewSessionId === 'string' && rawMeta.interviewSessionId.trim()) ||
    null;
  const targetRole =
    (typeof body.targetRole === 'string' && body.targetRole.trim()) ||
    (typeof rawMeta.targetRole === 'string' && rawMeta.targetRole.trim()) ||
    null;

  if (rawMeta.interviewContext !== undefined && typeof rawMeta.interviewContext !== 'string' && (typeof rawMeta.interviewContext !== 'object' || rawMeta.interviewContext === null)) {
    throw new AuthPolicyError(400, 'validation_error', 'metadata.interviewContext must be a string or object');
  }

  return {
    language: language.trim(),
    subjectUserId: typeof body.subjectUserId === 'string' ? body.subjectUserId.trim() : null,
    externalSessionId: typeof body.externalSessionId === 'string' ? body.externalSessionId.trim() : null,
    interviewSessionId,
    targetRole,
    consentGranted: true,
    metadata: {
      ...rawMeta,
      ...(interviewSessionId ? { interviewSessionId } : {}),
      ...(targetRole ? { targetRole } : {}),
    },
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

  router.get('/openapi.json', (_req, res) => {
    try {
      const spec = JSON.parse(fs.readFileSync(OPENAPI_PATH, 'utf8'));
      return res.json(spec);
    } catch {
      return res.status(500).json({ code: 'openapi_unavailable', message: 'OpenAPI specification not found' });
    }
  });

  router.post(
    '/sessions',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const validated = validateCreateSessionBody(body);

        const headerKey = req.headers['idempotency-key'];
        const idempotencyKey =
          typeof headerKey === 'string' && headerKey.trim()
            ? headerKey.trim()
            : typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
              ? body.idempotencyKey.trim()
              : null;

        if (req.authContext.flow === 'user' && body.orgId !== undefined && (body.orgId || null) !== (req.authContext.orgId || null)) {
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
            : validated.subjectUserId;

        const effectiveSubjectUserId =
          req.authContext.flow === 'user'
            ? (req.authContext.isAdmin && validated.subjectUserId ? validated.subjectUserId : req.authContext.userId)
            : validated.subjectUserId;

        const { session, idempotentReplay } = await sessionStore.createSession({
          appId: req.authContext.appId,
          orgId: effectiveOrgId,
          ownerUserId: effectiveOwnerUserId,
          subjectUserId: effectiveSubjectUserId,
          createdByClientId: req.authContext.clientId,
          externalSessionId: validated.externalSessionId,
          interviewSessionId: validated.interviewSessionId,
          targetRole: validated.targetRole,
          language: validated.language,
          consentGranted: validated.consentGranted,
          metadata: validated.metadata,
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
    async (req, res) => {
      try {
        const session = await sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }

        const requestedOrgId = req.query.orgId ?? req.body?.orgId;
        assertSessionAccess(req.authContext, session, { requestedOrgId });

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
    async (req, res) => {
      try {
        const session = await sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }

        const requestedOrgId = req.query.orgId;
        assertSessionAccess(req.authContext, session, { requestedOrgId });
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
    async (req, res) => {
      try {
        const session = await sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }

        const requestedOrgId = req.query.orgId ?? req.body?.orgId;
        assertSessionAccess(req.authContext, session, { requestedOrgId });
        const updated = await sessionStore.terminateSession(session.voiceSessionId);
        return res.json(formatSessionDto(updated));
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Failed to terminate voice session' });
      }
    },
  );

  // Unsupported capabilities return explicit 501 Not Implemented rather than fake success
  router.get(
    '/sessions/:sessionId/transcript',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const session = await sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }
        assertSessionAccess(req.authContext, session);
        return res.status(501).json({
          code: 'not_implemented',
          message: 'Per-session structured transcript retrieval is not yet implemented in Tele-Core v1.',
        });
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Internal server error' });
      }
    },
  );

  router.get(
    '/sessions/:sessionId/recording',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const session = await sessionStore.getSession(req.params.sessionId);
        if (!session) {
          return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
        }
        assertSessionAccess(req.authContext, session);
        return res.status(501).json({
          code: 'not_implemented',
          message: 'Per-session signed recording URLs are not yet implemented in Tele-Core v1.',
        });
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Internal server error' });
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
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof body.to !== 'string' || !body.to.trim()) {
          return res.status(400).json({ code: 'validation_error', message: 'Recipient "to" is required' });
        }
        if (req.authContext.flow === 'user' && body.orgId !== undefined && (body.orgId || null) !== (req.authContext.orgId || null)) {
          return res.status(403).json({ code: 'cross_tenant_forbidden', message: 'orgId does not match authenticated tenant' });
        }

        const effectiveOrgId =
          req.authContext.flow === 'user'
            ? req.authContext.orgId
            : typeof body.orgId === 'string' && body.orgId.trim()
              ? body.orgId.trim()
              : null;

        const record = await sessionStore.recordMessage({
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

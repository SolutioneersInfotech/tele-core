const agentConfig = require('../services/agentConfig');
const { phoneProviders, callbackReady } = require('../services/phoneProviders');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { getAuthConfig } = require('../auth/config');
const { assertSessionAccess, AuthPolicyError, defaultAuthService } = require('../auth/authService');
const { issueStreamToken } = require('../auth/streamToken');
const { defaultSessionStore, IdempotencyConflictError } = require('../sessions/sessionStore');
const { defaultSaasStore, getQuotaConfig } = require('../services/saasStore');
const { defaultTtsService } = require('../tts/index');
const { defaultTelephonyService, isValidE164, resolvePublicBaseUrl, isTwilioConfigured } = require('../services/telephonyService');
const { isMongoConnected } = require('../db/mongo');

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
    direction: session.direction || 'browser',
    agentId: session.agentId ?? null,
    agentVersion: session.agentVersion ?? null,
    contactId: session.contactId ?? null,
    templateId: session.templateId ?? null,
    campaignId: session.campaignId ?? null,
    recipientId: session.recipientId ?? null,
    toNumber: session.toNumber ?? null,
    providerCallSid: session.providerCallSid ?? null,
    carrier: session.carrier, carrierCost: session.carrierCost,
    isTestCall: Boolean(session.isTestCall),
    callStatus: session.callStatus || session.status || 'created',
    status: session.status,
    outcome: session.outcome ?? null,
    failureReason: session.failureReason ?? null,
    durationSeconds: Number(session.durationSeconds || 0),
    maxDurationSeconds: session.maxDurationSeconds,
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
    agentId: typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : null,
    templateId: typeof body.templateId === 'string' && body.templateId.trim() ? body.templateId.trim() : null,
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

function getProviderStatuses(ttsService) {
  const googleConfigured = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON);
  const sarvamConfigured = Boolean(process.env.SARVAM_API_KEY);
  const elevenEnabled = process.env.ELEVENLABS_ENABLED === 'true';
  const elevenConfigured = elevenEnabled && Boolean(process.env.ELEVENLABS_API_KEY && process.env.ELEVENLABS_VOICE_ID);

  return {
    defaultTtsProvider: process.env.TTS_DEFAULT_PROVIDER || 'google',
    tts: {
      google: {
        enabled: true,
        configured: googleConfigured,
        capabilities: ttsService.providers.get('google')?.getCapabilities() || {},
      },
      sarvam: {
        enabled: true,
        configured: sarvamConfigured,
        capabilities: ttsService.providers.get('sarvam')?.getCapabilities() || {},
      },
      elevenlabs: {
        enabled: elevenEnabled,
        configured: elevenConfigured,
        capabilities: ttsService.providers.get('elevenlabs')?.getCapabilities() || {},
      },
    },
    telephony: {
      twilioConfigured: isTwilioConfigured(),
      supported: phoneProviders.ids(),
      callbackConfigured: callbackReady(),
      vaultConfigured: require('../services/phoneVault').encryptionReady() && isMongoConnected(),
    },
    llm: {
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      model: require('../engine/conversationEngine').configuredModel(),
    },
    storage: {
      mongoConfigured: Boolean(process.env.MONGODB_URI),
      mongoConnected: isMongoConnected(),
    },
  };
}

function handleRouteError(res, err, fallbackMessage) {
  if (err instanceof IdempotencyConflictError || err instanceof AuthPolicyError) {
    return res.status(err.status).json({ code: err.code, message: err.message });
  }
  if (err && typeof err.status === 'number' && typeof err.code === 'string') {
    return res.status(err.status).json({ code: err.code, message: err.message });
  }
  return res.status(500).json({ code: 'internal_error', message: fallbackMessage });
}

function resolveRbacDomain(reqPath) {
  const p = String(reqPath || '').toLowerCase();
  if (p.startsWith('/agents')) return 'agents';
  if (p.startsWith('/contacts')) return 'contacts';
  if (p.startsWith('/campaigns')) return 'campaigns';
  if (p.startsWith('/inbound')) return 'inbound';
  if (p.startsWith('/leads')) return 'leads';
  if (p.startsWith('/analytics')) return 'analytics';
  if (p.startsWith('/billing')) return 'billing';
  if (p.startsWith('/integrations')) return 'integrations';
  if (p.startsWith('/workflows')) return 'automations';
  if (p.startsWith('/webhooks')) return 'webhooks';
  if (p.startsWith('/api-keys')) return 'api_keys';
  if (p.startsWith('/recordings')) return 'recordings';
  return null;
}

function createV1Router(deps = {}) {
  const rawAuthService = deps.authService || defaultAuthService;
  const rbacService = deps.rbacService || null;
  const authService = rbacService
    ? {
        ...rawAuthService,
        authenticate: (opts) => {
          const base = rawAuthService.authenticate(opts);
          return (req, res, next) =>
            base(req, res, async (err) => {
              if (err) return next(err);
              if (req.authContext?.flow !== 'user') return next();
              try {
                if (deps.betaFeedbackService && typeof deps.betaFeedbackService.assertBetaOrgAllowed === 'function') {
                  await deps.betaFeedbackService.assertBetaOrgAllowed(req.authContext);
                }
                const access = await rbacService.getEffectiveAccess(req.authContext);
                if (access.status !== 'active') {
                  return res.status(403).json({ code: 'member_suspended', message: 'Organization membership is suspended or removed.' });
                }
                const domain = resolveRbacDomain(req.path);
                if (domain && access.explicitMember) {
                  const mode = ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? 'read' : 'write';
                  const needed = `${domain}:${mode}`;
                  if (!access.permissions.includes(needed)) {
                    return res.status(403).json({ code: 'insufficient_org_permission', message: `Missing required permission: ${needed}` });
                  }
                }
                return next();
              } catch (rbacErr) {
                return next(rbacErr);
              }
            });
        },
      }
    : rawAuthService;
  const sessionStore = deps.sessionStore || defaultSessionStore;
  const saasStore = deps.saasStore || defaultSaasStore;
  const ttsService = deps.ttsService || defaultTtsService;
  const telephonyService = deps.telephonyService || defaultTelephonyService;
  const router = express.Router();
  const vault = deps.phoneVault || deps.vault || require('../services/phoneVault').phoneVault;
  require('./phoneSetup').mountPhoneSetup(router, authService, vault);

  const { mountRecordingRoutes } = require('./recordings');
  mountRecordingRoutes(router, {
    authService,
    sessionStore,
    recordingService: deps.recordingService,
    handleRouteError,
  });

  const { mountIntelligenceRoutes } = require('./intelligence');
  mountIntelligenceRoutes(router, {
    authService,
    sessionStore,
    saasStore,
    campaignStore: deps.campaignStore,
    intelligenceService: deps.intelligenceService,
    handleRouteError,
  });

  // --- Health, Readiness, OpenAPI & Identity ---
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

  router.get('/ready', (_req, res) => {
    const cfg = getAuthConfig();
    const mongoRequired = Boolean(process.env.MONGODB_URI) || process.env.NODE_ENV === 'production';
    const mongoOk = process.env.MONGODB_URI ? isMongoConnected() : !mongoRequired;
    const streamSecretOk =
      process.env.NODE_ENV !== 'production' || Boolean(process.env.TELECORE_STREAM_SIGNING_SECRET);
    const authOk = Boolean(cfg.issuer && cfg.audience && cfg.jwksUri);
    const providers = getProviderStatuses(ttsService);

    const ready = mongoOk && streamSecretOk && authOk;
    return res.status(ready ? 200 : 503).json({
      ready,
      checks: {
        mongodb: process.env.MONGODB_URI
          ? mongoOk
            ? 'connected'
            : 'disconnected'
          : process.env.NODE_ENV === 'production'
            ? 'missing_required_uri'
            : 'in_memory_dev',
        auth: authOk ? 'configured' : 'missing_config',
        streamSigningSecret: streamSecretOk ? 'configured' : 'missing',
      },
      auth: {
        issuer: cfg.issuer,
        audience: cfg.audience,
        jwksUri: cfg.jwksUri,
      },
      providers,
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

  router.get(
    '/me',
    authService.authenticate({ allowedFlows: ['access', 'service'] }),
    (req, res) => {
      res.json({
        flow: req.authContext.flow,
        userId: req.authContext.userId,
        clientId: req.authContext.clientId,
        appId: req.authContext.appId,
        orgId: req.authContext.orgId,
        roles: req.authContext.roles,
        permissions: req.authContext.permissions,
        scopes: req.authContext.scopes,
        email: req.auth.email || null,
      });
    },
  );

  router.get(
    '/tts/providers',
    authService.authenticate({ allowedFlows: ['access', 'service'] }),
    async (_req, res) => {
      const voices = await ttsService.listVoices();
      res.json({
        ...getProviderStatuses(ttsService),
        voices,
      });
    },
  );

  // --- Dashboard Summary ---
  router.get(
    '/dashboard/summary',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const filter = {
          appId: req.authContext.appId,
          orgId: req.authContext.orgId || null,
        };
        if (req.authContext.flow === 'user' && !req.authContext.isAdmin) {
          filter.ownerUserId = req.authContext.userId;
        }

        const [{ items }, counts, usage, agents, contacts, templates] = await Promise.all([
          sessionStore.listSessions(filter, { limit: 10, offset: 0 }),
          sessionStore.phoneMetrics(filter),
          saasStore.getUsageSummary(req.authContext.appId, req.authContext.orgId),
          saasStore.listAgents(req.authContext),
          saasStore.listContacts(req.authContext),
          saasStore.listTemplates(req.authContext),
        ]);

        const savedPhones = req.authContext.flow === 'user' && vault.accounts
          ? await vault.accounts(req.authContext).catch(() => []) : [];
        const connected = [...new Set([...savedPhones.map(a => a.provider), ...(isTwilioConfigured() ? ['twilio'] : [])])];
        const { totalCalls: total = 0, completedCalls = 0, failedCalls = 0, activeCalls = 0, seconds = 0 } = counts;
        const successRate = total ? Number(((completedCalls / total) * 100).toFixed(1)) : 0;
        const avgDurationSeconds = total ? Math.round(seconds / total) : 0;

        res.json({
          metrics: {
            totalCalls: total,
            completedCalls,
            failedCalls,
            activeCalls,
            successRate,
            avgDurationSeconds,
            agentsCount: agents.length,
            contactsCount: contacts.length,
            templatesCount: templates.length,
          },
          usage,
          recentCalls: items.slice(0, 10).map(formatSessionDto),
          providers: {
            ...getProviderStatuses(ttsService),
            telephony: { twilioConfigured: connected.includes('twilio'), connected },
          },
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to build dashboard summary');
      }
    },
  );

  // --- Agents CRUD ---
  router.get(
    '/agents',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const items = await saasStore.listAgents(req.authContext);
        res.json({ items });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to list agents');
      }
    },
  );

  router.post(
    '/agents',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof body.name !== 'string' || !body.name.trim()) {
          throw new AuthPolicyError(400, 'validation_error', 'Agent name is required');
        }
        if (typeof body.systemPrompt !== 'string' || !body.systemPrompt.trim()) {
          throw new AuthPolicyError(400, 'validation_error', 'Agent systemPrompt is required');
        }
        const provider = body.ttsProvider || 'google';
        if (!['google', 'sarvam', 'elevenlabs'].includes(provider)) {
          throw new AuthPolicyError(400, 'validation_error', 'ttsProvider must be google, sarvam, or elevenlabs');
        }
        if (provider === 'elevenlabs' && process.env.ELEVENLABS_ENABLED !== 'true') {
          throw new AuthPolicyError(400, 'provider_disabled', 'ElevenLabs is disabled by default (ELEVENLABS_ENABLED=true required)');
        }
        const agent = await saasStore.createAgent(req.authContext, {
          ...agentConfig.validate(body),
          name: body.name.trim(),
          useCase: body.useCase,
          systemPrompt: body.systemPrompt.trim(),
          greeting: typeof body.greeting === 'string' ? body.greeting.trim() : undefined,
          language: typeof body.language === 'string' ? body.language.trim() : 'en-IN',
          ttsProvider: provider,
          voiceId: typeof body.voiceId === 'string' ? body.voiceId.trim() : null,
          modelTier: typeof body.modelTier === 'string' ? body.modelTier.trim() : null,
          objectives: Array.isArray(body.objectives) ? body.objectives.map(String) : [],
          maxTurns: body.maxTurns,
        });
        return res.status(201).json(agent);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to create agent');
      }
    },
  );

  router.get(
    '/agents/:agentId/versions',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const agent = await saasStore.agentHistory(req.params.agentId, req.authContext);
        res.json({ items: agent });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to fetch agent');
      }
    },
  );

  router.get(
    '/agents/:agentId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const agent = await saasStore.getAgent(req.params.agentId, req.authContext);
        res.json(agent);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to fetch agent');
      }
    },
  );

  router.put(
    '/agents/:agentId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (body.ttsProvider === 'elevenlabs' && process.env.ELEVENLABS_ENABLED !== 'true') {
          throw new AuthPolicyError(400, 'provider_disabled', 'ElevenLabs is disabled by default');
        }
        const safePatch = agentConfig.validate(body);
        if (!Object.keys(safePatch).length) throw new AuthPolicyError(400, 'validation_error', 'No agent changes');
        const updated = await saasStore.updateAgent(req.params.agentId, req.authContext, safePatch, body.expectedVersion);
        res.json(updated);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to update agent');
      }
    },
  );

  router.delete(
    '/agents/:agentId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        await saasStore.deleteAgent(req.params.agentId, req.authContext);
        res.status(204).send();
      } catch (err) {
        return handleRouteError(res, err, 'Failed to delete agent');
      }
    },
  );

  // --- Contacts CRUD ---
  router.get(
    '/contacts',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const all = await saasStore.listContacts(req.authContext);
        const total = all.length;
        const limit = req.query.limit !== undefined ? Math.min(500, Math.max(1, Number(req.query.limit) || 50)) : total || 50;
        const offset = req.query.offset !== undefined ? Math.max(0, Number(req.query.offset) || 0) : 0;
        const items = all.slice(offset, offset + limit);
        res.json({ items, total, limit, offset });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to list contacts');
      }
    },
  );

  router.post(
    '/contacts',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof body.name !== 'string' || !body.name.trim()) {
          throw new AuthPolicyError(400, 'validation_error', 'Contact name is required');
        }
        if (!isValidE164(body.phone)) {
          throw new AuthPolicyError(400, 'validation_error', 'Valid E.164 phone number (e.g. +919876543210) is required');
        }
        const contact = await saasStore.createContact(req.authContext, {
          name: body.name.trim(),
          phone: body.phone.trim(),
          email: typeof body.email === 'string' ? body.email.trim() : null,
          company: typeof body.company === 'string' ? body.company.trim() : null,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          consentStatus: body.consentStatus || 'pending',
          optedOut: Boolean(body.optedOut),
          metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
        });
        res.status(201).json(contact);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to create contact');
      }
    },
  );

  router.get(
    '/contacts/:contactId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const contact = await saasStore.getContact(req.params.contactId, req.authContext);
        res.json(contact);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to fetch contact');
      }
    },
  );

  router.put(
    '/contacts/:contactId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (body.phone !== undefined && !isValidE164(body.phone)) {
          throw new AuthPolicyError(400, 'validation_error', 'Valid E.164 phone number is required');
        }
        const safePatch = {};
        for (const key of ['name', 'phone', 'email', 'company', 'tags', 'consentStatus', 'optedOut', 'metadata']) {
          if (body[key] !== undefined) safePatch[key] = body[key];
        }
        const updated = await saasStore.updateContact(req.params.contactId, req.authContext, safePatch);
        res.json(updated);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to update contact');
      }
    },
  );

  router.delete(
    '/contacts/:contactId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        await saasStore.deleteContact(req.params.contactId, req.authContext);
        res.status(204).send();
      } catch (err) {
        return handleRouteError(res, err, 'Failed to delete contact');
      }
    },
  );

  // --- Call Templates CRUD ---
  router.get(
    '/templates',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const items = await saasStore.listTemplates(req.authContext);
        res.json({ items });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to list templates');
      }
    },
  );

  router.post(
    '/templates',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (typeof body.title !== 'string' || !body.title.trim()) {
          throw new AuthPolicyError(400, 'validation_error', 'Template title is required');
        }
        const template = await saasStore.createTemplate(req.authContext, {
          title: body.title.trim(),
          type: body.type,
          description: typeof body.description === 'string' ? body.description : '',
          callContext: typeof body.callContext === 'string' ? body.callContext : '',
          questions: Array.isArray(body.questions) ? body.questions.map(String) : [],
          desiredOutcome: typeof body.desiredOutcome === 'string' ? body.desiredOutcome : '',
          agentId: typeof body.agentId === 'string' ? body.agentId : null,
        });
        res.status(201).json(template);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to create template');
      }
    },
  );

  router.get(
    '/templates/:templateId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const template = await saasStore.getTemplate(req.params.templateId, req.authContext);
        res.json(template);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to fetch template');
      }
    },
  );

  router.put(
    '/templates/:templateId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const safePatch = {};
        for (const key of ['title', 'type', 'description', 'callContext', 'questions', 'desiredOutcome', 'agentId']) {
          if (body[key] !== undefined) safePatch[key] = body[key];
        }
        const updated = await saasStore.updateTemplate(req.params.templateId, req.authContext, safePatch);
        res.json(updated);
      } catch (err) {
        return handleRouteError(res, err, 'Failed to update template');
      }
    },
  );

  router.delete(
    '/templates/:templateId',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    async (req, res) => {
      try {
        await saasStore.deleteTemplate(req.params.templateId, req.authContext);
        res.status(204).send();
      } catch (err) {
        return handleRouteError(res, err, 'Failed to delete template');
      }
    },
  );

  // --- Individual & Test Outbound Calls ---
  async function handleCreateOutboundCall(req, res, forceTestCall = false) {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const headerKey = req.headers['idempotency-key'];
      const idempotencyKey =
        typeof headerKey === 'string' && headerKey.trim()
          ? headerKey.trim()
          : typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
            ? body.idempotencyKey.trim()
            : null;

      let agent = null;
      if (body.agentId) {
        agent = await saasStore.getAgent(body.agentId, req.authContext);
      }

      let template = null;
      if (body.templateId) {
        template = await saasStore.getTemplate(body.templateId, req.authContext);
      }

      let contact = null;
      let toNumber = typeof body.to === 'string' ? body.to.trim() : null;

      if (body.contactId) {
        contact = await saasStore.getContact(body.contactId, req.authContext);
        toNumber = contact.phone;
        if (body.expectedPhone !== undefined && body.expectedPhone !== toNumber) {
          throw new AuthPolicyError(409, 'contact_changed', 'Contact number changed. Review the number before dialing.');
        }
        if (contact.optedOut) {
          throw new AuthPolicyError(403, 'contact_opted_out', 'Cannot call a contact who has opted out');
        }
        if (contact.consentStatus !== 'granted') {
          throw new AuthPolicyError(403, 'consent_required', 'Contact consentStatus must be "granted" before calling');
        }
      } else {
        if (!isValidE164(toNumber)) {
          throw new AuthPolicyError(400, 'validation_error', 'Valid E.164 "to" phone number or contactId is required');
        }
        if (body.consentGranted !== true) {
          throw new AuthPolicyError(400, 'consent_required', 'Explicit consentGranted=true is required before initiating an outbound call');
        }
      }
      {
        // Recheck duplicate contacts with the same number for both dialing paths.
        const allContacts = await saasStore.listContacts({ ...req.authContext, isAdmin: true });
        const optedOutMatch = allContacts.find((c) => c.phone === toNumber && c.optedOut);
        if (optedOutMatch) {
          throw new AuthPolicyError(403, 'contact_opted_out', 'This phone number has opted out of calls');
        }
      }

      // Duplicate active call prevention
      const alreadyActive = await sessionStore.hasActiveCallTo(
        req.authContext.appId,
        req.authContext.orgId,
        toNumber,
      );
      if (alreadyActive && !idempotencyKey) {
        throw new AuthPolicyError(409, 'duplicate_active_call', 'An active call to this phone number is already in progress');
      }

      const quotaCfg = getQuotaConfig();
      const maxDurationSeconds = Math.min(
        Number(body.maxDurationSeconds || quotaCfg.maxCallDurationSeconds),
        quotaCfg.maxCallDurationSeconds,
      );

      if (!Number.isInteger(maxDurationSeconds) || maxDurationSeconds < 1) {
        throw new AuthPolicyError(400, 'invalid_duration', 'Please choose a valid call duration.');
      }
      const credentials = await vault.resolve(req.authContext, body.providerRef);
      try { require('../exotelMedia').preflight(credentials,agent); }
      catch (error) { throw new AuthPolicyError(409,'voicebot_unavailable',error.message); }
      const adapter = phoneProviders.resolve(credentials?.provider);
      if (!credentials && !adapter.configured()) {
        throw new AuthPolicyError(503, 'telephony_unconfigured', 'No Telephony Provider configured');
      }
      const publicBase = resolvePublicBaseUrl(req);
      if (process.env.NODE_ENV === 'production' && !callbackReady()) {
        throw new AuthPolicyError(503, 'callback_unavailable', 'An administrator must configure the public HTTPS callback address.');
      }
      const refund = () => saasStore.releaseCallSlot(req.authContext.appId, req.authContext.orgId, 0, true);
      // Reserve call quota & concurrency slot
      await saasStore.checkAndReserveCallQuota(req.authContext.appId, req.authContext.orgId);

      const { session, idempotentReplay } = await sessionStore.createSession({
        appId: req.authContext.appId,
        orgId: req.authContext.orgId,
        ownerUserId: req.authContext.userId,
        subjectUserId: contact?.contactId || req.authContext.userId,
        createdByClientId: req.authContext.clientId,
        privateProvider: Boolean(credentials),
        carrier: adapter.id,
        direction: 'outbound',
        agentId: agent?.agentId || null,
        agentVersion: agent?.version || null,
        contactId: contact?.contactId || null,
        templateId: template?.templateId || null,
        toNumber,
        isTestCall: forceTestCall || Boolean(body.isTestCall),
        callStatus: 'queued',
        status: 'created',
        language: agent?.language || (typeof body.language === 'string' ? body.language : 'en-IN'),
        consentGranted: true,
        maxDurationSeconds,
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
        idempotencyKey,
      }).catch(async err => { await refund(); throw err; });

      if (idempotentReplay) {
        await refund();
        return res.status(200).json({ ...formatSessionDto(session), idempotentReplay: true });
      }

      let callResult;
      try {
        if (credentials) await vault.bind(session.voiceSessionId, credentials, maxDurationSeconds);
        callResult = await adapter.dial(telephonyService, {
          credentials,
          to: toNumber,
          publicBase,
          id: session.voiceSessionId,
          timeLimit: maxDurationSeconds,
        });

        const updated = await sessionStore.updateSession(session.voiceSessionId, {
          providerCallSid: callResult.providerCallSid,
          fromNumber: callResult.from,
          callStatus: callResult.status || 'initiated',
          status: 'active',
        });

        if (deps.onEvent) {
          deps.onEvent('call.initiated', {
            appId: updated.appId,
            orgId: updated.orgId,
            voiceSessionId: updated.voiceSessionId,
            providerCallSid: updated.providerCallSid,
            toNumber: updated.toNumber,
          });
        }

        return res.status(201).json({ ...formatSessionDto(updated), idempotentReplay: false });
      } catch (dialErr) {
        if (callResult) return res.status(502).json({ code: 'call_pending', message: 'Provider accepted this call. Check history before retrying.' });
        const message = adapter.failureMessage(dialErr);
        await sessionStore.terminateSession(session.voiceSessionId, {
          callStatus: 'failed',
          failureReason: message,
          outcome: 'dial_failed',
        });
        await refund();
        return res.status(502).json({
          code: 'call_initiation_failed',
          message,
          voiceSessionId: session.voiceSessionId,
        });
      }
    } catch (err) {
      return handleRouteError(res, err, 'Failed to initiate outbound call');
    }
  }

  router.post(
    '/calls',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    (req, res) => handleCreateOutboundCall(req, res, false),
  );

  router.post(
    '/calls/test',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    (req, res) => handleCreateOutboundCall(req, res, true),
  );

  // --- Sessions & Transcripts ---
  router.get(
    '/sessions',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    async (req, res) => {
      try {
        const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 100);
        const offset = Math.max(Number(req.query.offset || 0), 0);
        const filter = {
          appId: req.authContext.appId,
          orgId: req.authContext.orgId || null,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          callStatus: typeof req.query.callStatus === 'string' ? req.query.callStatus : undefined,
          direction: typeof req.query.direction === 'string' ? req.query.direction : undefined,
          agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
        };
        if (req.authContext.flow === 'user' && !req.authContext.isAdmin) {
          filter.ownerUserId = req.authContext.userId;
        }
        const result = await sessionStore.listSessions(filter, { limit, offset });
        res.json({
          items: result.items.map(formatSessionDto),
          total: result.total,
          limit: result.limit,
          offset: result.offset,
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to list sessions');
      }
    },
  );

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
          agentId: validated.agentId,
          templateId: validated.templateId,
          direction: 'browser',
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
        return handleRouteError(res, err, 'Failed to create voice session');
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
        return handleRouteError(res, err, 'Failed to issue stream credentials');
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
        if (req.query.refreshCost === '1' && session.status === 'ended' && session.carrier && !session.carrierCost) {
          const c = session.privateProvider ? await vault.callback(session.voiceSessionId) :
            {provider:'twilio',accountSid:process.env.TWILIO_ACCOUNT_SID,authToken:process.env.TWILIO_AUTH_TOKEN};
          if (c) {
            const id = session.carrier === 'plivo' ? session.carrierLeg : session.providerCallSid;
            const row = await require('../services/carriers').detail({...c,provider:session.carrier},id).catch(()=>null);
            if (row?.carrierCost) {
              session.carrierCost = row.carrierCost;
              await sessionStore.updateSession(session.voiceSessionId,{carrierCost:row.carrierCost});
            }
          }
        }
        return res.json(formatSessionDto(session));
      } catch (err) {
        return handleRouteError(res, err, 'Failed to fetch voice session');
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
        if (session.direction === 'outbound' && updated?.justEnded) {
          await saasStore.releaseCallSlot(session.appId, session.orgId, session.durationSeconds || 0);
        }
        if (updated?.justEnded && deps.billingService && (updated.durationSeconds || 0) > 0) {
          void deps.billingService.recordUsage({
            appId: updated.appId,
            orgId: updated.orgId,
            idempotencyKey: `call:${updated.voiceSessionId}:minutes`,
            metric: updated.direction === 'inbound' ? 'inbound_minutes' : 'outbound_minutes',
            quantity: Number(((updated.durationSeconds || 0) / 60).toFixed(2)),
            referenceId: updated.voiceSessionId,
          }).catch(() => {});
        }
        if (updated?.justEnded && deps.intelligenceService) {
          void deps.intelligenceService.processSessionIntelligence(updated).catch(() => {});
        }
        if (updated?.justEnded && deps.onEvent) {
          deps.onEvent(updated.callStatus === 'completed' ? 'call.completed' : 'call.failed', {
            appId: updated.appId,
            orgId: updated.orgId,
            voiceSessionId: updated.voiceSessionId,
            callStatus: updated.callStatus,
            durationSeconds: updated.durationSeconds || 0,
          });
          deps.onEvent('transcript.ready', {
            appId: updated.appId,
            orgId: updated.orgId,
            voiceSessionId: updated.voiceSessionId,
          });
        }
        return res.json(formatSessionDto(updated));
      } catch (err) {
        return handleRouteError(res, err, 'Failed to terminate voice session');
      }
    },
  );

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
        assertSessionAccess(req.authContext, session, { requestedOrgId: req.query.orgId });

        const turns = await saasStore.getTurns(session.voiceSessionId);
        return res.json({
          voiceSessionId: session.voiceSessionId,
          status: session.status,
          callStatus: session.callStatus,
          outcome: session.outcome,
          durationSeconds: session.durationSeconds || 0,
          turns,
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to fetch session transcript');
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
        assertSessionAccess(req.authContext, session, { requestedOrgId: req.query.orgId });
        return res.status(501).json({
          code: 'recording_disabled',
          message: 'Call recordings are disabled until private encrypted storage and explicit recording consent controls are enabled.',
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to check recording status');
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
        return handleRouteError(res, err, 'Failed to accept message dispatch');
      }
    },
  );

  const { mountCampaignRoutes } = require('./campaigns');
  mountCampaignRoutes(router, {
    authService,
    saasStore,
    sessionStore,
    campaignStore: deps.campaignStore,
    campaignWorker: deps.campaignWorker,
    vault,
    handleRouteError,
  });

  const { mountDeveloperRoutes } = require('./developer');
  mountDeveloperRoutes(router, {
    authService,
    apiKeyService: deps.apiKeyService,
    webhookService: deps.webhookService,
    handleRouteError,
  });

  const { mountInboundV1Routes } = require('./inbound');
  mountInboundV1Routes(router, {
    authService,
    saasStore,
    sessionStore,
    inboundService: deps.inboundService,
    handleRouteError,
  });

  const { mountBillingV1Routes } = require('./billing');
  mountBillingV1Routes(router, {
    authService,
    billingService: deps.billingService,
    handleRouteError,
  });

  const { mountIntegrationRoutes } = require('./integrations');
  mountIntegrationRoutes(router, {
    authService,
    integrationService: deps.integrationService,
    handleRouteError,
  });

  const { mountWorkflowRoutes } = require('./workflows');
  mountWorkflowRoutes(router, {
    authService,
    workflowService: deps.workflowService,
    handleRouteError,
  });

  const { mountRbacRoutes } = require('./rbac');
  mountRbacRoutes(router, {
    authService,
    rbacService: deps.rbacService,
    handleRouteError,
  });

  const { mountSystemRoutes } = require('./system');
  mountSystemRoutes(router, {
    authService,
    observabilityService: deps.observabilityService,
    rbacService: deps.rbacService,
    saasStore,
    sessionStore,
    intelligenceService: deps.intelligenceService,
    handleRouteError,
  });

  const { mountOnboardingRoutes } = require('./onboarding');
  mountOnboardingRoutes(router, {
    authService,
    onboardingService: deps.onboardingService,
    handleRouteError,
  });

  const { mountReadinessRoutes } = require('./readiness');
  mountReadinessRoutes(router, {
    authService,
    readinessService: deps.readinessService,
    rbacService: deps.rbacService,
    handleRouteError,
  });

  const { mountBetaFeedbackRoutes } = require('./betaFeedback');
  mountBetaFeedbackRoutes(router, {
    authService,
    betaFeedbackService: deps.betaFeedbackService,
    rbacService: deps.rbacService,
    handleRouteError,
  });

  return router;
}

module.exports = {
  createV1Router,
};

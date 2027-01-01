const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sttLogic = require('./sttlogic');
const { defaultAuthService, requireGlobalLegacyAdmin } = require('./auth/authService');
const { getAuthConfig } = require('./auth/config');
const { verifyMediaSignature } = require('./auth/mediaToken');
const { createLegacyApiRouter } = require('./routes');
const { createV1Router } = require('./routes/v1');
const { defaultSessionStore } = require('./sessions/sessionStore');
const { defaultSaasStore } = require('./services/saasStore');
const { defaultTtsService } = require('./tts/index');
const { defaultTelephonyService } = require('./services/telephonyService');
const { defaultCampaignStore } = require('./services/campaignStore');
const { createCampaignWorker } = require('./services/campaignWorker');
const { defaultIntelligenceStore, createCallIntelligenceService } = require('./services/callIntelligence');
const { defaultApiKeyService } = require('./services/apiKeyService');
const { defaultWebhookService } = require('./services/webhookService');
const { defaultInboundStore, createInboundService } = require('./services/inboundService');
const { defaultRecordingStore, createRecordingService } = require('./services/recordingService');
const { defaultBillingStore, createBillingService } = require('./services/billingService');
const { mountBillingWebhookRoute } = require('./routes/billing');
const { createIntegrationService } = require('./services/integrationService');
const { createWorkflowService } = require('./services/workflowService');
const { createRbacService } = require('./services/rbacService');
const { createObservabilityService } = require('./services/observabilityService');
const { createOnboardingService } = require('./services/onboardingService');
const { createReadinessService } = require('./services/readinessService');
const { createBetaFeedbackService } = require('./services/betaFeedbackService');
const { phoneVault } = require('./services/phoneVault');

function createApp(deps = {}) {
  const authService = deps.authService || defaultAuthService;
  const sessionStore = deps.sessionStore || defaultSessionStore;
  const saasStore = deps.saasStore || defaultSaasStore;
  const ttsService = deps.ttsService || defaultTtsService;
  const telephonyService = deps.telephonyService || defaultTelephonyService;
  const campaignStore = deps.campaignStore || defaultCampaignStore;
  const intelligenceStore = deps.intelligenceStore || defaultIntelligenceStore;
  const apiKeyService = deps.apiKeyService || defaultApiKeyService;
  const webhookService = deps.webhookService || defaultWebhookService;
  const inboundStore = deps.inboundStore || defaultInboundStore;
  const recordingService =
    deps.recordingService ||
    createRecordingService({
      store: deps.recordingStore || defaultRecordingStore,
      storage: deps.recordingStorage,
    });
  const billingService =
    deps.billingService ||
    createBillingService({
      store: deps.billingStore || defaultBillingStore,
    });
  const integrationService =
    deps.integrationService ||
    createIntegrationService({
      store: deps.integrationStore,
      saasStore,
      intelligenceStore,
    });
  const workflowService =
    deps.workflowService ||
    createWorkflowService({
      store: deps.workflowStore,
      saasStore,
      intelligenceStore,
      integrationService,
      webhookService,
    });
  const rbacService = deps.rbacService || createRbacService({ store: deps.rbacStore });
  const observabilityService = deps.observabilityService || createObservabilityService();
  const vault = deps.phoneVault || deps.vault || phoneVault;
  const betaFeedbackService =
    deps.betaFeedbackService || createBetaFeedbackService({ store: deps.betaFeedbackStore });
  const emitEvent = (eventType, payload) => {
    if (deps.onEvent) deps.onEvent(eventType, payload);
    void webhookService.enqueueEvent(eventType, payload).catch(() => {});
    if (payload?.appId) {
      void workflowService
        .dispatchEvent({ appId: payload.appId, orgId: payload.orgId || null }, eventType, payload)
        .catch(() => {});
    }
  };
  const intelligenceService =
    deps.intelligenceService ||
    createCallIntelligenceService({
      intelligenceStore,
      saasStore,
      campaignStore,
      onEvent: emitEvent,
    });
  const inboundService =
    deps.inboundService ||
    createInboundService({
      store: inboundStore,
      saasStore,
      sessionStore,
      intelligenceService,
    });
  const onboardingService =
    deps.onboardingService ||
    createOnboardingService({ store: deps.onboardingStore, saasStore, sessionStore, vault });
  const readinessService =
    deps.readinessService ||
    createReadinessService({
      ttsService,
      vault,
      integrationService,
      inboundService,
      recordingService,
      billingService,
      observabilityService,
    });
  const campaignWorker =
    deps.campaignWorker ||
    createCampaignWorker({
      campaignStore,
      saasStore,
      sessionStore,
      telephonyService,
      vault,
      phoneProviders: deps.phoneProviders,
      onEvent: emitEvent,
    });
  const app = express();
  app.locals.exotel = {store: sessionStore, saas: saasStore, vault, onEvent: emitEvent};
  app.use(observabilityService.middleware());
  // Mount raw-body Razorpay webhook route BEFORE express.json() so raw payload bytes are preserved for HMAC verification
  mountBillingWebhookRoute(app, { billingService });

  const allowedOrigins = new Set(getAuthConfig().corsAllowedOrigins);

  app.use(
    cors({
      origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOrigins.has(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
      },
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Correlation-Id'],
      credentials: true,
    }),
  );

  app.use('/api/v1/sessions/:sessionId/recording/ingest', express.json({ limit: '35mb' }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  const ttsAudioDir = path.join(__dirname, 'public', 'tts-audio');
  app.get('/tts-audio/:filename', (req, res) => {
    const { filename } = req.params;
    const check = verifyMediaSignature(filename, req.query.exp, req.query.sig);
    if (!check.valid) {
      return res.status(403).json({ code: 'forbidden_media', message: 'Invalid or expired TTS media signature' });
    }
    const filePath = path.join(ttsAudioDir, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ code: 'not_found', message: 'TTS audio file not found' });
    }
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (filename.endsWith('.xml')) {
      res.setHeader('Content-Type', 'application/xml');
    } else if (filename.endsWith('.wav')) {
      res.setHeader('Content-Type', 'audio/wav');
    } else {
      res.setHeader('Content-Type', 'audio/mpeg');
    }
    return res.sendFile(filePath);
  });

  const uploadsDir = path.join(__dirname, 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  app.use(
    '/uploads',
    authService.authenticate({
      allowedFlows: ['access'],
      requiredPermissions: ['telecore:calls.read'],
    }),
    requireGlobalLegacyAdmin,
    express.static(uploadsDir),
  );

  const storage = multer.diskStorage({
    destination: function (_req, _file, cb) {
      cb(null, uploadsDir);
    },
    filename: function (_req, file, cb) {
      const originalName = path.parse(file.originalname).name;
      const ext = path.extname(file.originalname);
      const timestamp = Date.now();
      cb(null, `${originalName}-${timestamp}${ext}`);
    },
  });
  const upload = multer({ storage });

  app.get('/', (_req, res) => {
    res.json({
      message: 'Tele-core API is running...',
      status: 'active',
      timestamp: new Date().toISOString(),
    });
  });

  app.post(
    '/api/audio',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    upload.single('audio'),
    sttLogic.handleAudioUpload,
  );

  app.get(
    '/api/transcriptions',
    authService.authenticate({
      allowedFlows: ['access'],
      requiredPermissions: ['telecore:calls.read'],
    }),
    requireGlobalLegacyAdmin,
    sttLogic.getTranscriptions,
  );

  app.use(
    '/api/v1',
    createV1Router({ authService, sessionStore, saasStore, ttsService, telephonyService, campaignStore, campaignWorker, intelligenceService, apiKeyService, webhookService, inboundService, recordingService, billingService, integrationService, workflowService, rbacService, observabilityService, onboardingService, readinessService, betaFeedbackService, onEvent: emitEvent, vault }),
  );
  app.use(
    '/api',
    createLegacyApiRouter({
      authService,
      sessionStore,
      saasStore,
      ttsService,
      campaignWorker,
      intelligenceService,
      inboundService,
      billingService,
      vault,
      onEvent: emitEvent,
      conversationEngine: deps.conversationEngine,
    }),
  );

  app.campaignWorker = campaignWorker;
  app.intelligenceService = intelligenceService;
  app.webhookService = webhookService;
  app.recordingService = recordingService;
  app.workflowService = workflowService;
  app.rbacService = rbacService;
  app.observabilityService = observabilityService;
  return app;
}

const defaultApp = createApp();
defaultApp.createApp = createApp;

module.exports = defaultApp;

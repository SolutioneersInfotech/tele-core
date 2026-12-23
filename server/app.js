const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sttLogic = require('./sttlogic');
const { defaultAuthService, requireGlobalLegacyAdmin } = require('./auth/authService');
const { getAuthConfig } = require('./auth/config');
const { createLegacyApiRouter } = require('./routes');
const { createV1Router } = require('./routes/v1');
const { defaultSessionStore } = require('./sessions/sessionStore');
const { defaultSaasStore } = require('./services/saasStore');
const { defaultTtsService } = require('./tts/index');
const { defaultTelephonyService } = require('./services/telephonyService');

function createApp(deps = {}) {
  const authService = deps.authService || defaultAuthService;
  const sessionStore = deps.sessionStore || defaultSessionStore;
  const saasStore = deps.saasStore || defaultSaasStore;
  const ttsService = deps.ttsService || defaultTtsService;
  const telephonyService = deps.telephonyService || defaultTelephonyService;
  const app = express();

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

  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  app.use('/tts-audio', (req, res, next) => {
    if (req.url.endsWith('.xml')) {
      res.setHeader('Content-Type', 'application/xml');
    }
    next();
  }, express.static(path.join(__dirname, 'public/tts-audio')));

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
    createV1Router({ authService, sessionStore, saasStore, ttsService, telephonyService }),
  );
  app.use(
    '/api',
    createLegacyApiRouter({
      authService,
      sessionStore,
      saasStore,
      ttsService,
      conversationEngine: deps.conversationEngine,
    }),
  );

  return app;
}

const defaultApp = createApp();
defaultApp.createApp = createApp;

module.exports = defaultApp;

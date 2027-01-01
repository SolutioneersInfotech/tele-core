const http = require('http');
const { WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');
const { createApp } = require('./server/app');
const { transcribeAudioBase64 } = require('./server/sttlogic');
const { getLog } = require('./server/memory');
const { defaultAuthService } = require('./server/auth/authService');
const { verifyStreamToken, StreamTokenError } = require('./server/auth/streamToken');
const { defaultSessionStore } = require('./server/sessions/sessionStore');
const { defaultSaasStore } = require('./server/services/saasStore');
const { defaultTtsService } = require('./server/tts/index');
const { createConversationEngine } = require('./server/engine/conversationEngine');
const { connectMongo } = require('./server/db/mongo');

const PORT = process.env.PORT || 8080;

function extractWsStreamToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const parts = authHeader.trim().split(/\s+/);
    if (parts.length === 2 && parts[0].toLowerCase() === 'bearer' && parts[1]) {
      return parts[1];
    }
  }

  const protocols = req.headers['sec-websocket-protocol'];
  if (typeof protocols === 'string') {
    for (const proto of protocols.split(',').map((s) => s.trim())) {
      if (proto.startsWith('bearer.')) {
        return proto.slice('bearer.'.length);
      }
    }
  }

  try {
    const url = new URL(req.url, 'http://localhost');
    const qToken = url.searchParams.get('token');
    if (qToken) return qToken;
  } catch {
    // ignore malformed URL
  }

  return null;
}

function rejectUpgrade(socket, statusCode, statusText, code, message) {
  const body = JSON.stringify({ code, message });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
  socket.destroy();
}

function createTeleCoreServer(deps = {}) {
  const authService = deps.authService || defaultAuthService;
  const sessionStore = deps.sessionStore || defaultSessionStore;
  const saasStore = deps.saasStore || defaultSaasStore;
  const ttsService = deps.ttsService || defaultTtsService;
  const conversationEngine =
    deps.conversationEngine ||
    createConversationEngine({ sessionStore, saasStore, ttsService, llmGenerate: deps.llmGenerate });
  const voiceEngine = deps.voiceEngine || transcribeAudioBase64;
  const app = createApp({
    authService,
    sessionStore,
    saasStore,
    ttsService,
    telephonyService: deps.telephonyService,
    campaignStore: deps.campaignStore,
    campaignWorker: deps.campaignWorker,
    intelligenceStore: deps.intelligenceStore,
    intelligenceService: deps.intelligenceService,
    apiKeyService: deps.apiKeyService,
    webhookService: deps.webhookService,
    inboundStore: deps.inboundStore,
    inboundService: deps.inboundService,
    recordingStore: deps.recordingStore,
    recordingStorage: deps.recordingStorage,
    recordingService: deps.recordingService,
    billingStore: deps.billingStore,
    billingService: deps.billingService,
    integrationStore: deps.integrationStore,
    integrationService: deps.integrationService,
    workflowStore: deps.workflowStore,
    workflowService: deps.workflowService,
    rbacStore: deps.rbacStore,
    rbacService: deps.rbacService,
    onboardingStore: deps.onboardingStore,
    betaFeedbackStore: deps.betaFeedbackStore,
    vault: deps.vault,
    phoneProviders: deps.phoneProviders,
    conversationEngine,
  });

  const uploadsDir = path.join(__dirname, 'uploads');
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  const browserWss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  const exotelUpgrade = require('./server/exotelMedia').upgradeHandler({...app.locals.exotel, engine:conversationEngine});
  const relayUpgrade = require('./server/phoneRelay').createRelayUpgrade(sessionStore, saasStore, conversationEngine);
  server.on('upgrade', async (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return rejectUpgrade(socket, 400, 'Bad Request', 'bad_request', 'Invalid WebSocket URL');
    }

    if (pathname === '/exotel/voicebot') return exotelUpgrade(req, socket, head);
    if (pathname.startsWith('/phone-relay/')) return relayUpgrade(req, socket, head);
    if (pathname !== '/ws') {
      return rejectUpgrade(socket, 404, 'Not Found', 'not_found', 'WebSocket path not found');
    }

    const token = extractWsStreamToken(req);
    let claims;
    try {
      claims = verifyStreamToken(token);
    } catch (err) {
      const status = err instanceof StreamTokenError ? err.status : 401;
      const code = err instanceof StreamTokenError ? err.code : 'invalid_stream_token';
      const statusText = status === 403 ? 'Forbidden' : 'Unauthorized';
      return rejectUpgrade(socket, status, statusText, code, err.message);
    }

    let session;
    try {
      session = await sessionStore.getSession(claims.sid);
    } catch {
      return rejectUpgrade(socket, 500, 'Internal Server Error', 'session_lookup_failed', 'Failed to verify session');
    }

    if (!session) {
      return rejectUpgrade(socket, 404, 'Not Found', 'session_not_found', 'Voice session not found');
    }
    if (session.appId !== claims.app) {
      return rejectUpgrade(socket, 403, 'Forbidden', 'cross_app_forbidden', 'Session application mismatch');
    }
    if ((session.orgId || null) !== (claims.org || null)) {
      return rejectUpgrade(socket, 403, 'Forbidden', 'cross_tenant_forbidden', 'Session tenant mismatch');
    }
    if ((session.ownerUserId || null) !== (claims.sub || null)) {
      return rejectUpgrade(socket, 403, 'Forbidden', 'forbidden_resource_owner', 'Session owner mismatch');
    }
    if (session.status === 'ended') {
      return rejectUpgrade(socket, 403, 'Forbidden', 'session_ended', 'Voice session has ended');
    }

    const protocol = req.headers['sec-websocket-protocol']?.split(',')[0].trim();
    const transport = protocol === 'telecore.browser.v1' ? browserWss : wss;
    transport.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { session, claims });
    });
  });

  const browserChannel = require('./server/browserChannel').createBrowserChannel({
    sessionStore, saasStore, conversationEngine, intelligenceService: app.intelligenceService,
  });
  wss.on('connection', (ws, _req, context) => {
    const session = context.session;
    if (ws.protocol === 'telecore.browser.v1') return browserChannel(ws, session);
    const sessionId = session.voiceSessionId;
    const sessionContext = {
      voiceSessionId: session.voiceSessionId,
      interviewSessionId: session.interviewSessionId,
      targetRole: session.targetRole,
      language: session.language,
      ...(session.metadata || {}),
    };
    sessionStore.registerSocket(sessionId, ws);
    console.log(`🔗 WebSocket connected [${sessionId}] (app=${session.appId})`);

    ws.on('message', async (message) => {
      try {
        const data = JSON.parse(message);
        if (data.type === 'audio') {
          console.log(`📥 Received audio message [${sessionId}]`);
        } else {
          console.log(`📥 Received message [${sessionId}]:`, data);
        }

        if (data.type === 'audio') {
          const result = await voiceEngine(data.audioData, sessionId, sessionContext);
          ws.send(
            JSON.stringify({
              type: 'bot_response',
              ...result,
            }),
          );
        } else if (data.type === 'text' && typeof data.text === 'string') {
          const scope = { flow: 'user', appId: session.appId, orgId: session.orgId, userId: session.ownerUserId };
          const agent = session.agentId ? await saasStore.getAgent(session.agentId, scope) : null;
          const template = session.templateId ? await saasStore.getTemplate(session.templateId, scope) : null;
          const turn = await conversationEngine.processTurn({
            session,
            userText: data.text,
            agent,
            template,
          });
          ws.send(
            JSON.stringify({
              type: 'bot_response',
              success: true,
              intent: turn.intent,
              entities: turn.entities,
              reply: turn.reply,
              action: turn.action,
              outcome: turn.outcome,
              audioBase64: turn.tts?.audioBuffer ? turn.tts.audioBuffer.toString('base64') : '',
            }),
          );
          if (turn.action === 'hangup') {
            await sessionStore.terminateSession(sessionId, {
              callStatus: 'completed',
              outcome: turn.outcome || 'completed',
            });
          }
        }
      } catch (err) {
        console.error('❌ WebSocket error:', err.message);
        ws.send(JSON.stringify({ type: 'error', message: err.message }));
      }
    });

    ws.on('close', () => {
      sessionStore.unregisterSocket(sessionId, ws);
      console.log(`❌ WebSocket disconnected [${sessionId}]`);

      try {
        const fullLog = getLog(sessionId);

        const logEntries = fullLog.filter(
          (entry) => entry.role === 'log' && entry.content && typeof entry.content === 'object',
        );

        if (!logEntries.length) return;

        const convoLogPath = path.join(uploadsDir, `conversation_${sessionId}.log`);

        const blocks = logEntries.map((entry, i) => {
          const date = new Date().toLocaleString();
          const user = entry.content.transcription || 'No transcription available.';
          const nlu = JSON.stringify(
            {
              intent: entry.content.intent || 'unknown',
              entities: entry.content.entities || {},
            },
            null,
            2,
          );
          const reply = entry.content.reply || 'No reply generated.';

          return `
Convo ${i + 1}
==================
Date: ${date}

User said:
----------
${user}

NLU Output:
-----------
${nlu}

Bot Reply:
----------
${reply}

-----------------------------------------------\n`;
        });

        fs.writeFileSync(convoLogPath, blocks.join('\n'), 'utf8');
        console.log(`📁 Log saved at: ${convoLogPath}`);
      } catch (logErr) {
        console.error(`❌ Failed to save conversation log [${sessionId}]:`, logErr.message);
      }
    });
  });

  return { app, server, wss, sessionStore, authService, campaignWorker: app.campaignWorker, webhookService: app.webhookService, recordingService: app.recordingService, workflowService: app.workflowService, observabilityService: app.observabilityService };
}

if (require.main === module) {
  connectMongo()
    .then((connected) => {
      if (connected) {
        console.log('🗄️ MongoDB connected for durable session & idempotency storage');
      }
      const { server, wss, campaignWorker, webhookService, recordingService, workflowService, observabilityService } = createTeleCoreServer();
      let wfHandle = null;
      if (process.env.CAMPAIGN_WORKER_ENABLED !== 'false') {
        campaignWorker.start();
        observabilityService.heartbeat('campaign_worker', { state: 'started' });
      }
      if (process.env.WEBHOOK_WORKER_ENABLED !== 'false') {
        webhookService.start();
        observabilityService.heartbeat('webhook_worker', { state: 'started' });
      }
      if (process.env.RECORDING_RETENTION_WORKER_ENABLED !== 'false') {
        recordingService.startRetentionWorker();
        observabilityService.heartbeat('recording_retention_worker', { state: 'started' });
      }
      if (process.env.WORKFLOW_WORKER_ENABLED !== 'false' && workflowService) {
        wfHandle = workflowService.startWorker();
        observabilityService.heartbeat('workflow_worker', { state: 'started' });
      }

      // Graceful shutdown handler (TC-12)
      let shuttingDown = false;
      const gracefulShutdown = async (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        observabilityService.logStructured('info', 'server.shutdown.start', { signal });
        const forceExit = setTimeout(() => process.exit(1), 15000);
        if (typeof forceExit.unref === 'function') forceExit.unref();
        try {
          if (typeof campaignWorker.stop === 'function') await Promise.resolve(campaignWorker.stop());
          if (typeof webhookService.stop === 'function') await Promise.resolve(webhookService.stop());
          if (recordingService && typeof recordingService.stopRetentionWorker === 'function') {
            await Promise.resolve(recordingService.stopRetentionWorker());
          }
          if (wfHandle && typeof wfHandle.stop === 'function') await Promise.resolve(wfHandle.stop());
          wss.clients.forEach((ws) => ws.close(1001, 'Server shutting down'));
          await new Promise((resolve) => server.close(resolve));
          // Brief drain window for any in-flight tick promises before disconnecting MongoDB
          await new Promise((resolve) => setTimeout(resolve, 250));
          const mongoose = require('mongoose');
          if (mongoose.connection.readyState === 1) await mongoose.disconnect();
        } catch (err) {
          observabilityService.logStructured('error', 'server.shutdown.error', { message: err?.message });
        } finally {
          process.exit(0);
        }
      };
      process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
      process.on('SIGINT', () => gracefulShutdown('SIGINT'));
      server.listen(PORT, '0.0.0.0', () => {
        const RAILWAY_STATIC_URL = process.env.RAILWAY_STATIC_URL;
        const RAILWAY_PUBLIC_DOMAIN = process.env.RAILWAY_PUBLIC_DOMAIN;

        let serverUrl;
        if (RAILWAY_STATIC_URL) {
          serverUrl = RAILWAY_STATIC_URL;
        } else if (RAILWAY_PUBLIC_DOMAIN) {
          serverUrl = `https://${RAILWAY_PUBLIC_DOMAIN}`;
        } else {
          serverUrl = `http://localhost:${PORT}`;
        }

        console.log(`✅ Server is running on ${serverUrl}`);
        console.log(`📡 WebSocket ready at ${serverUrl.replace('http', 'ws')}/ws`);
        console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
        console.log(`📦 Port: ${PORT}`);
      });
    })
    .catch((err) => {
      console.error('❌ Failed to start Tele-Core:', err.message);
      process.exit(1);
    });
}

module.exports = {
  createTeleCoreServer,
  extractWsStreamToken,
};

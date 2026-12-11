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
  const app = createApp({ authService, sessionStore });

  const uploadsDir = path.join(__dirname, 'uploads');
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return rejectUpgrade(socket, 400, 'Bad Request', 'bad_request', 'Invalid WebSocket URL');
    }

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

    const session = sessionStore.getSession(claims.sid);
    if (!session) {
      return rejectUpgrade(socket, 404, 'Not Found', 'session_not_found', 'Voice session not found');
    }
    if (session.appId !== claims.app) {
      return rejectUpgrade(socket, 403, 'Forbidden', 'cross_app_forbidden', 'Session application mismatch');
    }
    if (session.status === 'ended') {
      return rejectUpgrade(socket, 403, 'Forbidden', 'session_ended', 'Voice session has ended');
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, { session, claims });
    });
  });

  wss.on('connection', (ws, _req, context) => {
    const sessionId = context.session.voiceSessionId;
    sessionStore.registerSocket(sessionId, ws);
    console.log(`🔗 WebSocket connected [${sessionId}] (app=${context.session.appId})`);

    ws.on('message', async (message) => {
      try {
        const data = JSON.parse(message);
        if (data.type === 'audio') {
          console.log(`📥 Received audio message [${sessionId}]`);
        } else {
          console.log(`📥 Received message [${sessionId}]:`, data);
        }

        if (data.type === 'audio') {
          const result = await transcribeAudioBase64(data.audioData, sessionId);
          ws.send(
            JSON.stringify({
              type: 'bot_response',
              ...result,
            }),
          );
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

  return { app, server, wss, sessionStore, authService };
}

if (require.main === module) {
  const { server } = createTeleCoreServer();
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
}

module.exports = {
  createTeleCoreServer,
  extractWsStreamToken,
};

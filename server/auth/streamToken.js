const crypto = require('node:crypto');
const { getAuthConfig, getStreamSigningSecret } = require('./config');

class StreamTokenError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'StreamTokenError';
    this.status = status;
    this.code = code;
  }
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  return Buffer.from(b64, 'base64').toString('utf8');
}

function signPayload(encodedHeader, encodedPayload, secret) {
  return base64UrlEncode(
    crypto.createHmac('sha256', secret).update(`${encodedHeader}.${encodedPayload}`).digest(),
  );
}

function issueStreamToken({ sessionId, appId, orgId = null, ownerUserId = null, ttlSeconds }) {
  const cfg = getAuthConfig();
  const effectiveTtl = ttlSeconds ?? cfg.wsTokenTtlSeconds;
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + effectiveTtl;

  const header = { alg: 'HS256', typ: 'tc-stream+jwt' };
  const payload = {
    jti: crypto.randomUUID(),
    sid: sessionId,
    app: appId,
    org: orgId,
    sub: ownerUserId,
    token_use: 'ws_stream',
    iat: nowSec,
    exp: expSec,
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = signPayload(encodedHeader, encodedPayload, getStreamSigningSecret());

  return {
    token: `${encodedHeader}.${encodedPayload}.${signature}`,
    expiresAt: new Date(expSec * 1000).toISOString(),
    expiresIn: effectiveTtl,
  };
}

function verifyStreamToken(token) {
  if (!token || typeof token !== 'string') {
    throw new StreamTokenError(401, 'missing_stream_token', 'Missing WebSocket stream token');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new StreamTokenError(401, 'invalid_stream_token', 'Malformed WebSocket stream token');
  }

  const [encodedHeader, encodedPayload, providedSig] = parts;
  const expectedSig = signPayload(encodedHeader, encodedPayload, getStreamSigningSecret());

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    throw new StreamTokenError(401, 'invalid_stream_signature', 'Invalid WebSocket stream token signature');
  }

  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader));
    payload = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    throw new StreamTokenError(401, 'invalid_stream_token', 'Unparseable WebSocket stream token');
  }

  if (header.alg !== 'HS256' || header.typ !== 'tc-stream+jwt') {
    throw new StreamTokenError(401, 'invalid_stream_token', 'Unsupported WebSocket stream token header');
  }

  if (payload.token_use !== 'ws_stream' || typeof payload.sid !== 'string' || !payload.sid) {
    throw new StreamTokenError(401, 'invalid_stream_claims', 'Invalid WebSocket stream token claims');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new StreamTokenError(401, 'expired_stream_token', 'WebSocket stream token has expired');
  }

  return payload;
}

module.exports = {
  StreamTokenError,
  issueStreamToken,
  verifyStreamToken,
};

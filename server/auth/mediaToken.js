const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getStreamSigningSecret } = require('./config');

const SAFE_MEDIA_FILENAME = /^[a-zA-Z0-9_-]+\.(mp3|wav|xml)$/;

function signMediaPath(filename, ttlSeconds = 300) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = crypto
    .createHmac('sha256', getStreamSigningSecret())
    .update(`${filename}:${exp}`)
    .digest('hex');
  return { exp, sig };
}

function verifyMediaSignature(filename, expParam, sigParam) {
  if (!SAFE_MEDIA_FILENAME.test(filename)) {
    return { valid: false, reason: 'invalid_filename' };
  }
  const exp = Number(expParam);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return { valid: false, reason: 'expired' };
  }
  if (typeof sigParam !== 'string' || !sigParam) {
    return { valid: false, reason: 'missing_signature' };
  }
  const expected = crypto
    .createHmac('sha256', getStreamSigningSecret())
    .update(`${filename}:${exp}`)
    .digest('hex');
  const providedBuf = Buffer.from(sigParam, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'invalid_signature' };
  }
  return { valid: true };
}

function cleanupExpiredMedia(dirPath, maxAgeMs = 15 * 60 * 1000) {
  try {
    if (!fs.existsSync(dirPath)) return;
    const now = Date.now();
    for (const file of fs.readdirSync(dirPath)) {
      if (!SAFE_MEDIA_FILENAME.test(file)) continue;
      const full = path.join(dirPath, file);
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.unlinkSync(full);
      }
    }
  } catch {
    // best-effort cleanup
  }
}

module.exports = {
  SAFE_MEDIA_FILENAME,
  signMediaPath,
  verifyMediaSignature,
  cleanupExpiredMedia,
};

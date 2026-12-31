const crypto = require('node:crypto');

function deriveMediaKey() {
  const root =
    process.env.RECORDING_ENCRYPTION_KEY ||
    process.env.TELECORE_STREAM_SIGNING_SECRET ||
    'dev-only-recording-enc-key-min-32-bytes!';
  return crypto.hkdfSync('sha256', root, 'telecore', 'recording-media-v1', 32);
}

function encryptBuffer(buf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveMediaKey(), iv);
  const enc = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

function decryptBuffer(box) {
  const iv = box.subarray(0, 12);
  const tag = box.subarray(12, 28);
  const data = box.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveMediaKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function signAwsV4({ method, url, region, service = 's3', accessKeyId, secretAccessKey, payloadHash, extraHeaders = {} }) {
  const parsed = new URL(url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const headers = {
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...extraHeaders,
  };
  const sortedKeys = Object.keys(headers).map((k) => k.toLowerCase()).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${String(headers[k] ?? headers[Object.keys(headers).find((ok) => ok.toLowerCase() === k)]).trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [
    method,
    parsed.pathname,
    parsed.search ? parsed.search.slice(1) : '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function createS3CompatibleStorage(config = {}) {
  const provider = config.provider || process.env.RECORDING_STORAGE_PROVIDER || 'r2';
  const bucket = config.bucket || process.env.RECORDING_S3_BUCKET || '';
  const region = config.region || process.env.RECORDING_S3_REGION || (provider === 'r2' ? 'auto' : 'ap-south-1');
  const endpoint = (config.endpoint || process.env.RECORDING_S3_ENDPOINT || (bucket ? `https://${bucket}.s3.${region}.amazonaws.com` : '')).replace(/\/+$/, '');
  const accessKeyId = config.accessKeyId || process.env.RECORDING_S3_ACCESS_KEY_ID || '';
  const secretAccessKey = config.secretAccessKey || process.env.RECORDING_S3_SECRET_ACCESS_KEY || '';
  const fetchImpl = config.fetchImpl || fetch;

  function isConfigured() {
    return Boolean(bucket && endpoint && accessKeyId && secretAccessKey);
  }

  function objectUrl(key) {
    const cleanKey = String(key).replace(/^\/+/, '');
    if (endpoint.includes(bucket)) return `${endpoint}/${cleanKey}`;
    return `${endpoint}/${bucket}/${cleanKey}`;
  }

  return {
    provider,
    isConfigured,
    async putObject(key, buffer, contentType = 'audio/mpeg') {
      if (!isConfigured()) throw Object.assign(new Error('Object storage credentials are not configured.'), { status: 503, code: 'storage_unconfigured' });
      const encrypted = encryptBuffer(buffer);
      const url = objectUrl(key);
      const headers = signAwsV4({
        method: 'PUT',
        url,
        region,
        accessKeyId,
        secretAccessKey,
        payloadHash: sha256Hex(encrypted),
        extraHeaders: { 'content-type': 'application/octet-stream', 'x-amz-meta-original-ct': contentType },
      });
      const res = await fetchImpl(url, { method: 'PUT', headers, body: encrypted, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw Object.assign(new Error(`Storage PUT failed (${res.status})`), { status: 502, code: 'storage_put_failed' });
      return { storageKey: key, sizeBytes: buffer.length, sha256: sha256Hex(buffer), encrypted: true };
    },
    async getObject(key) {
      if (!isConfigured()) throw Object.assign(new Error('Object storage credentials are not configured.'), { status: 503, code: 'storage_unconfigured' });
      const url = objectUrl(key);
      const headers = signAwsV4({ method: 'GET', url, region, accessKeyId, secretAccessKey, payloadHash: sha256Hex('') });
      const res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw Object.assign(new Error(`Storage GET failed (${res.status})`), { status: 404, code: 'recording_not_found' });
      const raw = Buffer.from(await res.arrayBuffer());
      return decryptBuffer(raw);
    },
    async deleteObject(key) {
      if (!isConfigured()) return false;
      const url = objectUrl(key);
      const headers = signAwsV4({ method: 'DELETE', url, region, accessKeyId, secretAccessKey, payloadHash: sha256Hex('') });
      const res = await fetchImpl(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(10000) });
      return res.ok || res.status === 404;
    },
    async verifyConnection() {
      if (!isConfigured()) return { ok: false, provider, reason: 'Object storage credentials are not configured.' };
      return { ok: true, provider, bucket, region };
    },
  };
}

function createMemoryRecordingStorage() {
  const objects = new Map();
  return {
    provider: 'memory_test',
    isConfigured: () => true,
    async putObject(key, buffer) {
      const encrypted = encryptBuffer(buffer);
      objects.set(key, encrypted);
      return { storageKey: key, sizeBytes: buffer.length, sha256: sha256Hex(buffer), encrypted: true };
    },
    async getObject(key) {
      const box = objects.get(key);
      if (!box) throw Object.assign(new Error('Recording media not found'), { status: 404, code: 'recording_not_found' });
      return decryptBuffer(box);
    },
    async deleteObject(key) {
      return objects.delete(key);
    },
    async verifyConnection() {
      return { ok: true, provider: 'memory_test', bucket: 'isolated-test-memory' };
    },
    clear() {
      objects.clear();
    },
  };
}

function getDefaultRecordingStorage() {
  const s3 = createS3CompatibleStorage();
  if (s3.isConfigured()) return s3;
  if (process.env.NODE_ENV === 'test') return createMemoryRecordingStorage();
  return s3; // reports isConfigured() = false safely in prod without credentials
}

module.exports = {
  encryptBuffer,
  decryptBuffer,
  createS3CompatibleStorage,
  createMemoryRecordingStorage,
  getDefaultRecordingStorage,
};

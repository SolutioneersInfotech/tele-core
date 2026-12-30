const crypto = require('node:crypto');
const { isTwilioConfigured, isValidE164 } = require('./telephonyService');

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const unavailable = () => fail(503, 'vault_unavailable', 'Secure provider storage is unavailable. Ask the administrator to check encryption and database settings.');
const expired = () => fail(409, 'provider_expired', 'This connection expired or is unavailable. Reconnect your provider.');

function key() {
  const dedicated = process.env.TELECORE_PROVIDER_KEY;
  if (dedicated) {
    if (!/^[a-f0-9]{64}$/i.test(dedicated)) throw unavailable();
    return Buffer.from(dedicated, 'hex');
  }
  const root = process.env.TELECORE_STREAM_SIGNING_SECRET;
  if (!root || Buffer.byteLength(root) < 32) throw unavailable();
  return crypto.hkdfSync('sha256', root, 'telecore', 'phone-vault-v1', 32);
}

function seal(id, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(id));
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function open(id, box) {
  const data = Buffer.from(box, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(id));
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
}

let index;
async function collection() {
  const connection = require('mongoose').connection;
  if (connection.readyState !== 1) throw unavailable();
  const db = connection.db.collection('telephonyCredentials');
  index ||= db.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {
    index = null;
    throw unavailable();
  });
  await index;
  return db;
}

function scope(ctx, ref) {
  if (ctx.flow !== 'user' || !ctx.userId || !ctx.appId) throw fail(403, 'user_required', 'Sign in to manage a connection.');
  if (ref != null && (typeof ref !== 'string' || !/^[a-f0-9]{48}$/.test(ref))) throw expired();
  return crypto.createHash('sha256').update(JSON.stringify([ctx.appId, ctx.orgId || null, ctx.userId, ref ?? null])).digest('hex');
}

function validate(body) {
  const { accountSid, authToken, from, apiKey, apiSecret, mode } = body;
  const matches = (v, re) => typeof v === 'string' && re.test(v);
  if (body.provider !== 'twilio' || !['memory','tab','database'].includes(mode) ||
      !matches(accountSid, /^AC[a-f0-9]{32}$/i) || !matches(authToken, /^[a-z0-9]{32}$/i) ||
      !isValidE164(from) || from !== from.trim() ||
      ((apiKey || apiSecret) && (!matches(apiKey, /^SK[a-f0-9]{32}$/i) || !matches(apiSecret, /^[a-z0-9]{32}$/i)))) {
    throw fail(400, 'invalid_provider', 'Check your account SID, Auth Token, optional API key pair and international caller number.');
  }
  return { provider: 'twilio', accountSid, authToken, from, apiKey, apiSecret, mode };
}

async function verifyNumber(c, request = fetch) {
  const url = new URL('https://api.twilio.com/2010-04-01/Accounts/' + c.accountSid + '/IncomingPhoneNumbers.json');
  url.searchParams.set('PhoneNumber', c.from);
  const pairs = [[c.accountSid, c.authToken]];
  if (c.apiKey) pairs.push([c.apiKey, c.apiSecret]);
  for (const pair of pairs) {
    try {
      const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'Basic ' + Buffer.from(pair.join(':')).toString('base64') } });
      if (response.ok && (await response.json()).incoming_phone_numbers.some(n =>
        n.phone_number === c.from && n.capabilities?.voice === true)) continue;
    } catch { /* Never surface SDK or request details. */ }
    throw fail(422, 'verification_failed', 'Could not verify Twilio. Check credentials, phone-number read access and the voice-enabled Twilio number.');
  }
}

function createVault(getDb = collection, verify = verifyNumber) {
  async function put(id, value, ttl) {
    const expiresAt = ttl ? new Date(Date.now() + ttl) : null;
    const box = seal(id, { value, until: expiresAt?.getTime() });
    await (await getDb()).replaceOne({ _id: id }, { _id: id, box, expiresAt }, { upsert: true });
    return expiresAt;
  }
  async function read(id) {
    const row = await (await getDb()).findOne({ _id: id });
    if (!row) return null;
    try {
      const { value, until } = open(id, row.box);
      if (until && until <= Date.now()) throw expired();
      return value;
    } catch { throw expired(); }
  }
  function describe(c) {
    return c ? { configured: true, provider: c.provider, mode: c.mode, masked: '••••' + c.from.slice(-4) }
      : { configured: isTwilioConfigured(), mode: isTwilioConfigured() ? 'server' : null };
  }
  async function resolve(ctx, ref) {
    if (ctx.flow !== 'user' || !ctx.userId) {
      if (ref != null) throw expired();
      return null;
    }
    if (getDb === collection && !require('../db/mongo').isMongoConnected() && process.env.NODE_ENV !== 'production' && !ref) return null;
    const c = await read(scope(ctx, ref));
    if (!c && ref != null) throw expired();
    return c;
  }
  return {
    resolve, describe,
    async save(ctx, body) {
      const c = validate(body);
      const ref = c.mode === 'database' ? null : crypto.randomBytes(24).toString('hex');
      const id = scope(ctx, ref);
      key();
      await getDb();
      await verify(c);
      const expiresAt = await put(id, c, ref ? 30 * 60000 : 0);
      return { ...describe(c), ref, expiresAt };
    },
    async remove(ctx, ref) {
      const id = scope(ctx, ref);
      await (await getDb()).deleteOne({ _id: id });
    },
    async bind(id, c, seconds) {
      await put('call:' + id, { accountSid: c.accountSid, authToken: c.authToken }, (seconds + 3600) * 1000);
    },
    callback: id => read('call:' + id),
  };
}
module.exports = { phoneVault: createVault(), createVault, verifyNumber };

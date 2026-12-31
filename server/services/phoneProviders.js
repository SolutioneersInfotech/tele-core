const { isTwilioConfigured, isValidE164 } = require('./telephonyService');
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function callbackReady() {
  try {
    const url = new URL(process.env.PUBLIC_BASE_URL || process.env.TWILIO_WEBHOOK_BASE_URL);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' &&
      !url.search && !url.hash && url.hostname !== 'localhost';
  } catch { return false; }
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

const twilio = {
  id: 'twilio',
  configured: isTwilioConfigured,
  validate,
  verify: verifyNumber,
  binding: c => ({ accountSid: c.accountSid, authToken: c.authToken }),
  dial(service, { publicBase, id, ...input }) {
    const voiceUrl = `${publicBase}/api/twilio/voice?sessionId=${encodeURIComponent(id)}`;
    const statusCallbackUrl = `${publicBase}/api/twilio/status-callback?sessionId=${encodeURIComponent(id)}`;

    return service.createOutboundCall({ ...input, voiceUrl, statusCallbackUrl });
  },
  failureMessage(dialErr) {
    return ({
      21219: 'Verify this destination in your Twilio trial account.',
      21215: 'Enable calling to the destination country in Twilio Voice geographic permissions.',
      20003: 'Twilio rejected these credentials. Reconnect your provider.',
      21212: 'Check your Twilio caller number.',
    })[Number(dialErr.code)] || 'Call could not be confirmed. Check provider logs before retrying.';
  },
};

// Only trusted adapters registered in server code can receive credentials or dial.
function registry(adapters, defaultId) {
  const byId = new Map(adapters.map(a => [a.id, a]));
  return {
    ids: () => [...byId.keys()],
    resolve(id = defaultId) {
      const adapter = byId.get(id);
      if (!adapter) throw fail(400, 'invalid_provider', 'Unsupported telephony provider.');
      return adapter;
    },
  };
}
module.exports = { phoneProviders: registry([twilio, require('./carriers').exotel, require('./carriers').plivo], 'twilio'), registry, verifyNumber, callbackReady };

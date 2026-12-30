const twilio = require('twilio');

const E164_REGEX = /^\+[1-9]\d{6,14}$/;

function isValidE164(phone) {
  return typeof phone === 'string' && E164_REGEX.test(phone.trim());
}

function resolvePublicBaseUrl(req) {
  const configured = process.env.PUBLIC_BASE_URL || process.env.TWILIO_WEBHOOK_BASE_URL;
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  if (process.env.RAILWAY_STATIC_URL) {
    return process.env.RAILWAY_STATIC_URL.replace(/\/+$/, '');
  }
  if (process.env.RAILWAY_PUBLIC_DOMAIN) {
    return `https://${process.env.RAILWAY_PUBLIC_DOMAIN.replace(/\/+$/, '')}`;
  }
  if (req) {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || req.get('host');
    if (host) return `${proto}://${host}`;
  }
  return `http://localhost:${process.env.PORT || 8080}`;
}

function isTwilioConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_NUMBER,
  );
}

function createTelephonyService(options = {}) {
  const clientFactory =
    options.clientFactory ||
    ((sid, token) => twilio(sid, token));

  async function createOutboundCall({ to, voiceUrl, statusCallbackUrl, credentials, timeLimit = 600 }) {
    const accountSid = credentials?.accountSid || process.env.TWILIO_ACCOUNT_SID;
    const authToken = credentials?.authToken || process.env.TWILIO_AUTH_TOKEN;
    const from = credentials?.from || process.env.TWILIO_PHONE_NUMBER;

    if (!accountSid || !authToken || !from) {
      const err = new Error('No Telephony Provider configured');
      err.code = 'telephony_unconfigured';
      err.status = 503;
      throw err;
    }

    const client = credentials?.apiKey
      ? twilio(credentials.apiKey, credentials.apiSecret, { accountSid })
      : clientFactory(accountSid, authToken);
    const call = await client.calls.create({
      to,
      from,
      url: voiceUrl,
      method: 'POST',
      statusCallback: statusCallbackUrl,
      statusCallbackMethod: 'POST',
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      timeLimit,
      record: false, // Recordings disabled by default unless consent & private storage are enabled
    });

    return {
      providerCallSid: call.sid,
      status: call.status || 'queued',
      from,
      to,
    };
  }

  return {
    createOutboundCall,
    isTwilioConfigured,
    resolvePublicBaseUrl,
  };
}

const defaultTelephonyService = createTelephonyService();

module.exports = {
  E164_REGEX,
  isValidE164,
  resolvePublicBaseUrl,
  isTwilioConfigured,
  createTelephonyService,
  defaultTelephonyService,
};

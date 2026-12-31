const twilio = require('twilio');
const { getAuthConfig } = require('./config');

function resolveWebhookUrl(req, baseUrlOverride) {
  if (baseUrlOverride) {
    return `${baseUrlOverride.replace(/\/+$/, '')}${req.originalUrl}`;
  }
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}${req.originalUrl}`;
}

async function verifyTwilioWebhook(req, res, next, store) {
  const cfg = getAuthConfig();
  let authToken = process.env.TWILIO_AUTH_TOKEN;
  const deny = () => res.status(403).json({ code: 'invalid_twilio_signature', message: 'Invalid provider callback' });
  if (store) {
    try {
      const sid = req.query.sessionId;
      const call = req.body?.CallSid;
      if ((sid != null && typeof sid !== 'string') || (call != null && typeof call !== 'string')) return deny();
      const session = sid ? await store.getSession(sid) : call ? await store.findByProviderCallSid(call) : null;
      if (sid && !session) return deny();
      if (session?.carrier && session.carrier !== "twilio") return deny();
      if (session?.privateProvider) {
        if (!sid || !call || (session.providerCallSid && session.providerCallSid !== call)) return deny();
        const binding = await require('../services/phoneVault').phoneVault.callback(sid);
        if (!binding || binding.accountSid !== req.body.AccountSid) return deny();
        authToken = binding.authToken;
      } else if (!cfg.twilioWebhookVerify && process.env.NODE_ENV !== 'production') return next();
    } catch { return deny(); }
  } else if (!cfg.twilioWebhookVerify && process.env.NODE_ENV !== 'production') return next();
  if (!authToken) {
    return res.status(403).json({
      code: 'webhook_verification_unavailable',
      message: 'Phone verification unavailable',
    });
  }

  const signature = req.headers['x-twilio-signature'];
  if (!signature || typeof signature !== 'string') {
    return res.status(403).json({
      code: 'missing_twilio_signature',
      message: 'Missing X-Twilio-Signature header',
    });
  }

  const url = resolveWebhookUrl(req, process.env.PUBLIC_BASE_URL || cfg.twilioWebhookBaseUrl);
  const params = req.body && typeof req.body === 'object' ? req.body : {};

  const valid = twilio.validateRequest(authToken, signature, url, params);
  if (!valid) {
    return res.status(403).json({
      code: 'invalid_twilio_signature',
      message: 'Invalid Twilio webhook signature',
    });
  }

  return next();
}

module.exports = {
  verifyTwilioWebhook,
  resolveWebhookUrl,
};

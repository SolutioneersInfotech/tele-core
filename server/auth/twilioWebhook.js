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

function verifyTwilioWebhook(req, res, next) {
  const cfg = getAuthConfig();
  if (!cfg.twilioWebhookVerify) {
    return next();
  }

  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) {
    return res.status(403).json({
      code: 'webhook_verification_unavailable',
      message: 'TWILIO_AUTH_TOKEN is required to verify Twilio webhook signatures',
    });
  }

  const signature = req.headers['x-twilio-signature'];
  if (!signature || typeof signature !== 'string') {
    return res.status(403).json({
      code: 'missing_twilio_signature',
      message: 'Missing X-Twilio-Signature header',
    });
  }

  const url = resolveWebhookUrl(req, cfg.twilioWebhookBaseUrl);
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

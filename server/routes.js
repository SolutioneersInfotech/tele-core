const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilioCallRecordings = require('./controller/twiliocallrecordings');
const playRecording = require('./controller/playRecordings');
const { createTwilioWebhookHandlers } = require('./controller/twilioWebhooks');
const { defaultAuthService, requireGlobalLegacyAdmin } = require('./auth/authService');
const { verifyTwilioWebhook } = require('./auth/twilioWebhook');

function createLegacyApiRouter(deps = {}) {
  const authService = deps.authService || defaultAuthService;
  const webhooks = createTwilioWebhookHandlers(deps);
  const router = express.Router();
  require('./routes/carrierHooks')(router, deps);
  const verify = (req, res, next) => verifyTwilioWebhook(req, res, next, deps.sessionStore);

  router.post(
    '/twilio-calling-agent',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    twilioCallingAgents,
  );

  // Third-party Twilio webhooks: authenticated independently via X-Twilio-Signature
  router.post('/twilio/voice', verify, webhooks.handleVoiceEntry);
  router.post('/handle-user-response', verify, webhooks.handleUserResponse);
  router.post('/twilio/status-callback', verify, webhooks.handleStatusCallback);

  router.get(
    '/twilio-call-recordings',
    authService.authenticate({
      allowedFlows: ['access'],
      requiredPermissions: ['telecore:calls.read'],
    }),
    requireGlobalLegacyAdmin,
    twilioCallRecordings,
  );

  router.get(
    '/play-recordings/:sid',
    authService.authenticate({
      allowedFlows: ['access'],
      requiredPermissions: ['telecore:calls.read'],
    }),
    requireGlobalLegacyAdmin,
    playRecording,
  );

  const { mountInboundCarrierHooks } = require('./routes/inbound');
  mountInboundCarrierHooks(router, deps);

  return router;
}

const defaultRouter = createLegacyApiRouter();
defaultRouter.createLegacyApiRouter = createLegacyApiRouter;

module.exports = defaultRouter;

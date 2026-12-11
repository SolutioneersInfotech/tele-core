const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilioCallRecordings = require('./controller/twiliocallrecordings');
const playRecording = require('./controller/playRecordings');
const userResponse = require('./controller/userResponse');
const { defaultAuthService } = require('./auth/authService');
const { verifyTwilioWebhook } = require('./auth/twilioWebhook');

function createLegacyApiRouter(deps = {}) {
  const authService = deps.authService || defaultAuthService;
  const router = express.Router();

  router.post(
    '/twilio-calling-agent',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.write'],
      requiredScopes: ['telecore:calls.write'],
    }),
    twilioCallingAgents,
  );

  // Third-party Twilio webhook: authenticated independently via X-Twilio-Signature
  router.post('/handle-user-response', verifyTwilioWebhook, userResponse);

  router.get(
    '/twilio-call-recordings',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    twilioCallRecordings,
  );

  router.get(
    '/play-recordings/:sid',
    authService.authenticate({
      allowedFlows: ['access', 'service'],
      requiredPermissions: ['telecore:calls.read'],
      requiredScopes: ['telecore:calls.read'],
    }),
    playRecording,
  );

  return router;
}

const defaultRouter = createLegacyApiRouter();
defaultRouter.createLegacyApiRouter = createLegacyApiRouter;

module.exports = defaultRouter;

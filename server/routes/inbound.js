const twilio = require('twilio');
const { AuthPolicyError } = require('../auth/authService');
const {
  PROVIDER_CAPABILITIES,
  defaultInboundService,
  matchIvrOption,
  validateApprovedDestinations,
} = require('../services/inboundService');
const { isWithinCallingWindow, isValidTimeZone } = require('../services/campaignStore');
const { normalizePhone } = require('../services/contactImport');
const { resolvePublicBaseUrl } = require('../services/telephonyService');
const { verifyTwilioWebhook } = require('../auth/twilioWebhook');

const xmlEscape = (text) =>
  String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

function mountInboundV1Routes(router, deps = {}) {
  const {
    authService,
    saasStore,
    sessionStore,
    inboundService = defaultInboundService,
    handleRouteError,
  } = deps;

  const readAuth = authService.authenticate({
    allowedFlows: ['access', 'service'],
    requiredPermissions: ['telecore:calls.read'],
    requiredScopes: ['telecore:calls.read'],
  });
  const writeAuth = authService.authenticate({
    allowedFlows: ['access', 'service'],
    requiredPermissions: ['telecore:calls.write'],
    requiredScopes: ['telecore:calls.write'],
  });

  router.get('/inbound/capabilities', readAuth, (_req, res) => {
    res.json({ providers: PROVIDER_CAPABILITIES });
  });

  router.get('/inbound/numbers', readAuth, async (req, res) => {
    try {
      const items = await inboundService.store.listNumbers(req.authContext);
      res.json({ items, total: items.length, capabilities: PROVIDER_CAPABILITIES });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list inbound numbers');
    }
  });

  router.post('/inbound/numbers', writeAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const phoneNumber = normalizePhone(body.phoneNumber);
      if (!phoneNumber) {
        throw new AuthPolicyError(400, 'invalid_phone', 'Valid E.164 phoneNumber is required');
      }
      const provider = ['twilio', 'plivo', 'exotel'].includes(body.provider) ? body.provider : 'twilio';
      if (body.timezone && !isValidTimeZone(body.timezone)) {
        throw new AuthPolicyError(400, 'invalid_timezone', `Invalid timezone: ${body.timezone}`);
      }
      if (body.agentId) {
        await saasStore.getAgent(body.agentId, req.authContext);
      }
      const allPhones = await inboundService.store.allPhones();
      const approvedDestinations = validateApprovedDestinations(
        body.transferRules?.approvedDestinations || [],
        phoneNumber,
        allPhones,
      );

      const created = await inboundService.store.createNumber({
        numberId: `inb_${require('node:crypto').randomUUID()}`,
        appId: req.authContext.appId,
        orgId: req.authContext.orgId || null,
        ownerUserId: req.authContext.userId || null,
        phoneNumber,
        label: String(body.label || phoneNumber).trim().slice(0, 80),
        provider,
        providerRef: body.providerRef || null,
        agentId: body.agentId || null,
        defaultLanguage: body.defaultLanguage || 'en-IN',
        greeting: typeof body.greeting === 'string' && body.greeting.trim()
          ? body.greeting.trim().slice(0, 1000)
          : 'Hello! Thank you for calling. How can I help you today?',
        disclosureText: typeof body.disclosureText === 'string'
          ? body.disclosureText.trim().slice(0, 500)
          : 'This call is assisted by an AI voice agent.',
        timezone: body.timezone || 'Asia/Kolkata',
        businessHours: Array.isArray(body.businessHours) ? body.businessHours : [],
        afterHoursAction: body.afterHoursAction || { mode: 'callback', message: 'We are currently closed.', createCallbackLead: true },
        ivr: body.ivr || { enabled: false, options: [] },
        transferRules: {
          ...(body.transferRules || {}),
          approvedDestinations,
        },
        enabled: body.enabled !== false,
      });
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to register inbound number');
    }
  });

  router.put('/inbound/numbers/:numberId', writeAuth, async (req, res) => {
    try {
      const existing = await inboundService.store.getNumber(req.params.numberId, req.authContext);
      const body = req.body || {};
      const patch = {};
      if (typeof body.label === 'string') patch.label = body.label.trim().slice(0, 80);
      if (body.agentId !== undefined) {
        if (body.agentId) await saasStore.getAgent(body.agentId, req.authContext);
        patch.agentId = body.agentId || null;
      }
      if (body.timezone) {
        if (!isValidTimeZone(body.timezone)) throw new AuthPolicyError(400, 'invalid_timezone', `Invalid timezone: ${body.timezone}`);
        patch.timezone = body.timezone;
      }
      if (typeof body.defaultLanguage === 'string') patch.defaultLanguage = body.defaultLanguage;
      if (typeof body.greeting === 'string') patch.greeting = body.greeting.trim().slice(0, 1000);
      if (typeof body.disclosureText === 'string') patch.disclosureText = body.disclosureText.trim().slice(0, 500);
      if (Array.isArray(body.businessHours)) patch.businessHours = body.businessHours;
      if (body.afterHoursAction && typeof body.afterHoursAction === 'object') patch.afterHoursAction = body.afterHoursAction;
      if (body.ivr && typeof body.ivr === 'object') patch.ivr = body.ivr;
      if (body.transferRules && typeof body.transferRules === 'object') {
        const allPhones = await inboundService.store.allPhones();
        const approvedDestinations = validateApprovedDestinations(
          body.transferRules.approvedDestinations || existing.transferRules?.approvedDestinations || [],
          existing.phoneNumber,
          allPhones,
        );
        patch.transferRules = { ...existing.transferRules, ...body.transferRules, approvedDestinations };
      }
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;

      const updated = await inboundService.store.updateNumber(existing.numberId, req.authContext, patch);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update inbound number');
    }
  });

  router.delete('/inbound/numbers/:numberId', writeAuth, async (req, res) => {
    try {
      await inboundService.store.deleteNumber(req.params.numberId, req.authContext);
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete inbound number');
    }
  });

  router.post('/inbound/simulate', writeAuth, async (req, res) => {
    try {
      const result = await inboundService.simulateInboundCall(req.authContext, req.body || {});
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to simulate inbound call');
    }
  });

  router.get('/inbound/calls', readAuth, async (req, res) => {
    try {
      const filter = {
        appId: req.authContext.appId,
        orgId: req.authContext.orgId || null,
        direction: 'inbound',
      };
      if (req.authContext.flow === 'user' && !req.authContext.isAdmin) {
        filter.ownerUserId = req.authContext.userId;
      }
      const result = await sessionStore.listSessions(filter, { limit: 50, offset: 0 });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list inbound calls');
    }
  });
}

function mountInboundCarrierHooks(router, deps = {}) {
  const { sessionStore, saasStore, inboundService = defaultInboundService } = deps;

  router.post('/inbound/twilio/voice', verifyTwilioWebhook, async (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    try {
      const called = normalizePhone(req.body?.To);
      const caller = normalizePhone(req.body?.From) || req.body?.From || 'unknown';
      const numCfg = called ? await inboundService.store.findByPhone(called) : null;
      if (!numCfg) {
        twiml.say({ language: 'en-IN' }, 'This number is not currently configured. Goodbye.');
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      const win = isWithinCallingWindow({ timezone: numCfg.timezone, callingWindows: numCfg.businessHours || [] });
      if (!win.allowed) {
        twiml.say({ language: numCfg.defaultLanguage || 'en-IN' }, numCfg.afterHoursAction?.message || 'We are currently closed.');
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      const { session } = await sessionStore.createSession({
        appId: numCfg.appId,
        orgId: numCfg.orgId,
        ownerUserId: numCfg.ownerUserId,
        createdByClientId: 'twilio-inbound',
        direction: 'inbound',
        inboundNumberId: numCfg.numberId,
        agentId: numCfg.agentId,
        toNumber: numCfg.phoneNumber,
        fromNumber: caller,
        carrier: 'twilio',
        providerCallSid: req.body?.CallSid || null,
        language: numCfg.defaultLanguage || 'en-IN',
        consentGranted: true,
        callStatus: 'in-progress',
        status: 'active',
      });

      const base = resolvePublicBaseUrl(req);
      if (numCfg.disclosureText) {
        twiml.say({ language: numCfg.defaultLanguage || 'en-IN' }, numCfg.disclosureText);
      }
      if (numCfg.ivr?.enabled) {
        const gather = twiml.gather({
          input: numCfg.ivr.speechEnabled ? 'dtmf speech' : 'dtmf',
          numDigits: 1,
          timeout: numCfg.ivr.timeoutSeconds || 6,
          action: `${base}/api/inbound/twilio/ivr?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
          method: 'POST',
        });
        gather.say({ language: numCfg.defaultLanguage || 'en-IN' }, numCfg.ivr.welcomeGreeting);
      } else {
        const gather = twiml.gather({
          input: 'speech',
          language: numCfg.defaultLanguage || 'en-IN',
          action: `${base}/api/handle-user-response?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
          method: 'POST',
        });
        gather.say({ language: numCfg.defaultLanguage || 'en-IN' }, numCfg.greeting);
      }
      return res.type('text/xml').send(twiml.toString());
    } catch {
      twiml.say({ language: 'en-IN' }, 'Sorry, we could not connect your call. Goodbye.');
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }
  });

  router.post('/inbound/twilio/ivr', verifyTwilioWebhook, async (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    try {
      const session = await sessionStore.getSession(req.query.sessionId);
      const numCfg = session?.inboundNumberId ? await inboundService.store.getNumber(session.inboundNumberId) : null;
      if (!session || !numCfg) {
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }
      const matched = matchIvrOption(numCfg.ivr, { digits: req.body?.Digits, speech: req.body?.SpeechResult });
      const base = resolvePublicBaseUrl(req);
      if (matched?.action === 'transfer' && matched.transferDestinationId) {
        const dest = (numCfg.transferRules?.approvedDestinations || []).find(
          (d) => d.destinationId === matched.transferDestinationId,
        );
        if (dest) {
          await sessionStore.updateSession(session.voiceSessionId, { transferStatus: 'dialing', transferDestination: dest.phone });
          twiml.say({ language: numCfg.defaultLanguage || 'en-IN' }, `Transferring you to ${dest.label}.`);
          const dial = twiml.dial({
            timeout: numCfg.transferRules?.timeoutSeconds || 20,
            action: `${base}/api/inbound/twilio/transfer-status?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
          });
          dial.number(dest.phone);
          return res.type('text/xml').send(twiml.toString());
        }
      }
      if (matched?.agentId) {
        await sessionStore.updateSession(session.voiceSessionId, { agentId: matched.agentId });
      }
      const gather = twiml.gather({
        input: 'speech',
        language: matched?.language || numCfg.defaultLanguage || 'en-IN',
        action: `${base}/api/handle-user-response?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
        method: 'POST',
      });
      gather.say({ language: matched?.language || numCfg.defaultLanguage || 'en-IN' }, numCfg.greeting);
      return res.type('text/xml').send(twiml.toString());
    } catch {
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }
  });

  router.post('/inbound/twilio/transfer-status', verifyTwilioWebhook, async (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    const session = await sessionStore.getSession(req.query.sessionId);
    const status = String(req.body?.DialCallStatus || '').toLowerCase();
    if (session) {
      await sessionStore.updateSession(session.voiceSessionId, {
        transferStatus: status || 'completed',
        transferDurationSeconds: Number(req.body?.DialCallDuration || 0),
      });
    }
    if (status !== 'completed') {
      twiml.say({ language: 'en-IN' }, 'No agent is available right now. We have logged a callback request for you. Goodbye.');
    }
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  });

  router.post('/inbound/plivo/voice', async (req, res) => {
    const called = normalizePhone(req.body?.To);
    const numCfg = called ? await inboundService.store.findByPhone(called) : null;
    if (!numCfg) {
      return res.type('text/xml').send('<Response><Speak>Number not configured.</Speak><Hangup/></Response>');
    }
    const base = resolvePublicBaseUrl(req);
    const xml = `<Response><Speak language="${xmlEscape(numCfg.defaultLanguage || 'en-IN')}">${xmlEscape(numCfg.disclosureText || numCfg.greeting)}</Speak><GetInput action="${xmlEscape(base + '/api/inbound/plivo/ivr')}" method="POST" inputType="dtmf speech"><Speak>${xmlEscape(numCfg.ivr?.welcomeGreeting || numCfg.greeting)}</Speak></GetInput><Hangup/></Response>`;
    return res.type('text/xml').send(xml);
  });
}

module.exports = {
  mountInboundV1Routes,
  mountInboundCarrierHooks,
};

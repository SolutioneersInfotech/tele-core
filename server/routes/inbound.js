const crypto = require('node:crypto');
const twilio = require('twilio');
const { AuthPolicyError } = require('../auth/authService');
const {
  PROVIDER_CAPABILITIES,
  defaultInboundService,
  matchIvrOption,
  evaluateHumanHandoff,
  validateApprovedDestinations,
} = require('../services/inboundService');
const { isWithinCallingWindow, isValidTimeZone } = require('../services/campaignStore');
const { normalizePhone } = require('../services/contactImport');
const { resolvePublicBaseUrl } = require('../services/telephonyService');
const { verifyTwilioWebhook } = require('../auth/twilioWebhook');
const { signed: verifyPlivoSigned } = require('../services/carriers');
const { phoneVault } = require('../services/phoneVault');
const { createConversationEngine } = require('../engine/conversationEngine');

const xmlEscape = (text) =>
  String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

async function validateIvrAgentOwnership(ivr, authContext, saasStore) {
  if (!ivr || !Array.isArray(ivr.options)) return;
  for (const opt of ivr.options) {
    if (opt && opt.agentId) {
      // Throws 403 cross_tenant_forbidden / 404 not_found if unauthorized or missing
      await saasStore.getAgent(opt.agentId, authContext);
    }
  }
}

async function resolveTenantAgentFailClosed(agentId, tenantScope, saasStore) {
  if (!agentId) return null;
  const agent = await saasStore.getAgent(agentId);
  if (!agent) return null;
  if (agent.appId !== tenantScope.appId || (agent.orgId || null) !== (tenantScope.orgId || null)) {
    return null; // fail closed on cross-tenant mismatch
  }
  return agent;
}

async function persistCallbackFallback(session, numCfg, intelligenceService) {
  if (!intelligenceService?.intelligenceStore) return false;
  const phone = session.fromNumber || session.metadata?.callerPhone;
  if (!phone || phone === 'unknown') return false;
  try {
    await intelligenceService.intelligenceStore.upsertLeadByPhone(
      session.appId,
      session.orgId || null,
      phone,
      {
        ownerUserId: session.ownerUserId || null,
        name: session.metadata?.contactName || phone,
        qualificationStatus: 'callback_requested',
        disposition: 'callback_requested',
        lastSessionId: session.voiceSessionId,
        lastSummary: `Callback requested after unanswered human transfer on ${numCfg?.label || numCfg?.phoneNumber || 'inbound line'}.`,
        followUpDate: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        followUpTimezone: numCfg?.timezone || 'Asia/Kolkata',
        followUpCompleted: false,
      },
    );
    return true;
  } catch {
    return false;
  }
}

async function verifyPlivoInboundRequest(req, numCfg, vault) {
  const verifyEnabled =
    process.env.NODE_ENV === 'production' ? true : process.env.PLIVO_WEBHOOK_VERIFY !== 'false';
  if (!verifyEnabled) return true;

  let authToken = process.env.PLIVO_AUTH_TOKEN || '';
  if (numCfg?.providerRef && numCfg.ownerUserId) {
    const ctx = { flow: 'user', appId: numCfg.appId, orgId: numCfg.orgId || null, userId: numCfg.ownerUserId };
    const creds = await vault.resolve(ctx, numCfg.providerRef).catch(() => null);
    if (creds?.provider === 'plivo' && creds.authToken) {
      authToken = creds.authToken;
    }
  }
  if (!authToken) return false;

  const base = resolvePublicBaseUrl(req);
  const fullUrl = `${base}${req.originalUrl}`;
  if (!verifyPlivoSigned(req, fullUrl, authToken)) return false;

  const nonce = req.get('X-Plivo-Signature-V3-Nonce');
  if (!nonce) return false;
  if (typeof vault.claim === 'function') {
    const fresh = await vault.claim(`plivo_inb:${numCfg?.numberId || 'global'}`, nonce).catch(() => false);
    if (!fresh) return false;
  }
  return true;
}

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
      await validateIvrAgentOwnership(body.ivr, req.authContext, saasStore);

      const allPhones = await inboundService.store.allPhones();
      const approvedDestinations = validateApprovedDestinations(
        body.transferRules?.approvedDestinations || [],
        phoneNumber,
        allPhones,
      );

      const created = await inboundService.store.createNumber({
        numberId: `inb_${crypto.randomUUID()}`,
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
      if (body.ivr && typeof body.ivr === 'object') {
        await validateIvrAgentOwnership(body.ivr, req.authContext, saasStore);
        patch.ivr = body.ivr;
      }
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
  const {
    sessionStore,
    saasStore,
    inboundService = defaultInboundService,
    intelligenceService = null,
    vault = phoneVault,
  } = deps;
  const engine = deps.conversationEngine || createConversationEngine({ sessionStore, saasStore, ttsService: deps.ttsService });
  const verifyTwilio = (req, res, next) => verifyTwilioWebhook(req, res, next, sessionStore);

  // --- Twilio Inbound ---
  router.post('/inbound/twilio/voice', verifyTwilio, async (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    try {
      const called = normalizePhone(req.body?.To);
      const caller = normalizePhone(req.body?.From) || req.body?.From || 'unknown';
      const numCfg = called ? await inboundService.store.findByPhone(called) : null;
      if (!numCfg || numCfg.provider !== 'twilio') {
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
        metadata: { callerPhone: caller, ivrRetries: 0, transferAttempts: 0 },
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

  router.post('/inbound/twilio/ivr', verifyTwilio, async (req, res) => {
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

      if (!matched) {
        const retries = Number(session.metadata?.ivrRetries || 0) + 1;
        const maxRetries = Number(numCfg.ivr?.maxRetries ?? 2);
        await sessionStore.updateSession(session.voiceSessionId, { metadata: { ...(session.metadata || {}), ivrRetries: retries } });
        if (retries > maxRetries) {
          twiml.say({ language: numCfg.defaultLanguage || 'en-IN' }, 'We did not receive a valid selection. Goodbye.');
          twiml.hangup();
          await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'completed', outcome: 'ivr_max_retries' });
          return res.type('text/xml').send(twiml.toString());
        }
        const gather = twiml.gather({
          input: numCfg.ivr?.speechEnabled ? 'dtmf speech' : 'dtmf',
          numDigits: 1,
          timeout: numCfg.ivr?.timeoutSeconds || 6,
          action: `${base}/api/inbound/twilio/ivr?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
          method: 'POST',
        });
        gather.say({ language: numCfg.defaultLanguage || 'en-IN' }, numCfg.ivr?.invalidInputMessage || 'Invalid selection. Please try again.');
        return res.type('text/xml').send(twiml.toString());
      }

      if (matched.action === 'transfer' && matched.transferDestinationId) {
        const dest = (numCfg.transferRules?.approvedDestinations || []).find(
          (d) => d.destinationId === matched.transferDestinationId,
        );
        if (dest && dest.phone !== numCfg.phoneNumber && Number(session.metadata?.transferAttempts || 0) < 1) {
          await sessionStore.updateSession(session.voiceSessionId, {
            transferStatus: 'dialing',
            transferDestination: dest.phone,
            metadata: { ...(session.metadata || {}), transferAttempts: Number(session.metadata?.transferAttempts || 0) + 1 },
          });
          twiml.say({ language: numCfg.defaultLanguage || 'en-IN' }, `Transferring you to ${dest.label}.`);
          const dial = twiml.dial({
            timeout: numCfg.transferRules?.timeoutSeconds || 20,
            action: `${base}/api/inbound/twilio/transfer-status?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
          });
          dial.number(dest.phone);
          return res.type('text/xml').send(twiml.toString());
        }
      }

      if (matched.agentId) {
        const authorizedAgent = await resolveTenantAgentFailClosed(matched.agentId, numCfg, saasStore);
        if (!authorizedAgent) {
          twiml.say({ language: numCfg.defaultLanguage || 'en-IN' }, 'This route is currently unavailable. Goodbye.');
          twiml.hangup();
          await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'failed', outcome: 'agent_unavailable' });
          return res.type('text/xml').send(twiml.toString());
        }
        await sessionStore.updateSession(session.voiceSessionId, { agentId: authorizedAgent.agentId });
      }

      const lang = matched.language || numCfg.defaultLanguage || 'en-IN';
      const gather = twiml.gather({
        input: 'speech',
        language: lang,
        action: `${base}/api/handle-user-response?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
        method: 'POST',
      });
      gather.say({ language: lang }, numCfg.greeting);
      return res.type('text/xml').send(twiml.toString());
    } catch {
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }
  });

  router.post('/inbound/twilio/transfer-status', verifyTwilio, async (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    const session = await sessionStore.getSession(req.query.sessionId);
    const numCfg = session?.inboundNumberId ? await inboundService.store.getNumber(session.inboundNumberId) : null;
    const status = String(req.body?.DialCallStatus || '').toLowerCase();
    const lang = numCfg?.defaultLanguage || 'en-IN';

    if (session) {
      await sessionStore.updateSession(session.voiceSessionId, {
        transferStatus: status || 'failed',
        transferDurationSeconds: Number(req.body?.DialCallDuration || 0),
      });
    }

    if (status === 'completed' || status === 'answered') {
      if (session) {
        await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'completed', outcome: 'transferred' });
      }
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }

    const fallback = numCfg?.transferRules?.fallbackAction || 'callback_request';
    const base = resolvePublicBaseUrl(req);
    if (fallback === 'return_to_ai' && session) {
      const gather = twiml.gather({
        input: 'speech',
        language: lang,
        action: `${base}/api/handle-user-response?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
        method: 'POST',
      });
      gather.say({ language: lang }, 'Our team is unavailable right now, but I can still help you here. How can I assist?');
      return res.type('text/xml').send(twiml.toString());
    }

    if (fallback === 'voicemail') {
      twiml.say({ language: lang }, 'No agent is available right now. Please leave a message after the tone.');
      twiml.record({ maxLength: 120, playBeep: true });
      if (session) {
        await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'completed', outcome: 'voicemail' });
      }
      twiml.hangup();
      return res.type('text/xml').send(twiml.toString());
    }

    // callback_request: ONLY announce callback logged if persistence actually succeeds
    const persisted = session ? await persistCallbackFallback(session, numCfg, intelligenceService) : false;
    if (session) {
      await sessionStore.terminateSession(session.voiceSessionId, {
        callStatus: 'completed',
        outcome: persisted ? 'callback_requested' : 'transfer_failed',
      });
    }
    if (persisted) {
      twiml.say({ language: lang }, 'No agent is available right now. We have logged a callback request for you. Goodbye.');
    } else {
      twiml.say({ language: lang }, 'No agent is available right now. Please try calling again during business hours. Goodbye.');
    }
    twiml.hangup();
    return res.type('text/xml').send(twiml.toString());
  });

  // --- Plivo Inbound (Authenticated + Full IVR, AI Turns, Transfer & Fallback) ---
  router.post('/inbound/plivo/voice', async (req, res) => {
    try {
      const called = normalizePhone(req.body?.To);
      const caller = normalizePhone(req.body?.From) || req.body?.From || 'unknown';
      const numCfg = called ? await inboundService.store.findByPhone(called) : null;
      if (!numCfg || numCfg.provider !== 'plivo') {
        return res.sendStatus(403);
      }
      const authed = await verifyPlivoInboundRequest(req, numCfg, vault);
      if (!authed) return res.sendStatus(403);

      const win = isWithinCallingWindow({ timezone: numCfg.timezone, callingWindows: numCfg.businessHours || [] });
      if (!win.allowed) {
        return res.type('text/xml').send(
          `<Response><Speak language="${xmlEscape(numCfg.defaultLanguage || 'en-IN')}">${xmlEscape(numCfg.afterHoursAction?.message || 'We are currently closed.')}</Speak><Hangup/></Response>`,
        );
      }

      const { session } = await sessionStore.createSession({
        appId: numCfg.appId,
        orgId: numCfg.orgId,
        ownerUserId: numCfg.ownerUserId,
        createdByClientId: 'plivo-inbound',
        direction: 'inbound',
        inboundNumberId: numCfg.numberId,
        agentId: numCfg.agentId,
        toNumber: numCfg.phoneNumber,
        fromNumber: caller,
        carrier: 'plivo',
        providerCallSid: req.body?.CallUUID || null,
        language: numCfg.defaultLanguage || 'en-IN',
        consentGranted: true,
        callStatus: 'in-progress',
        status: 'active',
        metadata: { callerPhone: caller, ivrRetries: 0, transferAttempts: 0 },
      });

      const base = resolvePublicBaseUrl(req);
      const lang = xmlEscape(numCfg.defaultLanguage || 'en-IN');
      const mode = numCfg.ivr?.enabled ? 'ivr' : 'turn';
      const actionUrl = xmlEscape(`${base}/api/inbound/plivo/ivr?sessionId=${encodeURIComponent(session.voiceSessionId)}&mode=${mode}`);
      const prompt = xmlEscape(numCfg.ivr?.enabled ? (numCfg.ivr.welcomeGreeting || numCfg.greeting) : numCfg.greeting);
      const disclosure = numCfg.disclosureText ? `<Speak language="${lang}">${xmlEscape(numCfg.disclosureText)}</Speak>` : '';
      const inputType = mode === 'ivr' ? (numCfg.ivr?.speechEnabled ? 'dtmf speech' : 'dtmf') : 'speech';
      return res.type('text/xml').send(
        `<Response>${disclosure}<GetInput action="${actionUrl}" method="POST" inputType="${inputType}" executionTimeout="${Number(numCfg.ivr?.timeoutSeconds || 6)}"><Speak language="${lang}">${prompt}</Speak></GetInput><Hangup/></Response>`,
      );
    } catch {
      return res.sendStatus(500);
    }
  });

  router.post('/inbound/plivo/ivr', async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.query.sessionId);
      const numCfg = session?.inboundNumberId ? await inboundService.store.getNumber(session.inboundNumberId) : null;
      if (!session || !numCfg || numCfg.provider !== 'plivo') return res.sendStatus(403);
      const authed = await verifyPlivoInboundRequest(req, numCfg, vault);
      if (!authed) return res.sendStatus(403);

      const base = resolvePublicBaseUrl(req);
      const lang = xmlEscape(session.language || numCfg.defaultLanguage || 'en-IN');
      const mode = req.query.mode === 'turn' ? 'turn' : 'ivr';

      if (mode === 'ivr') {
        const matched = matchIvrOption(numCfg.ivr, { digits: req.body?.Digits, speech: req.body?.Speech });
        if (!matched) {
          const retries = Number(session.metadata?.ivrRetries || 0) + 1;
          const maxRetries = Number(numCfg.ivr?.maxRetries ?? 2);
          await sessionStore.updateSession(session.voiceSessionId, { metadata: { ...(session.metadata || {}), ivrRetries: retries } });
          if (retries > maxRetries) {
            await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'completed', outcome: 'ivr_max_retries' });
            return res.type('text/xml').send(`<Response><Speak language="${lang}">No valid option selected. Goodbye.</Speak><Hangup/></Response>`);
          }
          const retryUrl = xmlEscape(`${base}/api/inbound/plivo/ivr?sessionId=${encodeURIComponent(session.voiceSessionId)}&mode=ivr`);
          return res.type('text/xml').send(
            `<Response><GetInput action="${retryUrl}" method="POST" inputType="dtmf speech"><Speak language="${lang}">${xmlEscape(numCfg.ivr?.invalidInputMessage || 'Invalid option. Please try again.')}</Speak></GetInput><Hangup/></Response>`,
          );
        }

        if (matched.action === 'transfer' && matched.transferDestinationId) {
          const dest = (numCfg.transferRules?.approvedDestinations || []).find(
            (d) => d.destinationId === matched.transferDestinationId,
          );
          if (dest && dest.phone !== numCfg.phoneNumber && Number(session.metadata?.transferAttempts || 0) < 1) {
            await sessionStore.updateSession(session.voiceSessionId, {
              transferStatus: 'dialing',
              transferDestination: dest.phone,
              metadata: { ...(session.metadata || {}), transferAttempts: Number(session.metadata?.transferAttempts || 0) + 1 },
            });
            const cbUrl = xmlEscape(`${base}/api/inbound/plivo/transfer-status?sessionId=${encodeURIComponent(session.voiceSessionId)}`);
            return res.type('text/xml').send(
              `<Response><Speak language="${lang}">Transferring you to ${xmlEscape(dest.label)}.</Speak><Dial action="${cbUrl}" method="POST" timeout="${Number(numCfg.transferRules?.timeoutSeconds || 20)}"><Number>${xmlEscape(dest.phone)}</Number></Dial></Response>`,
            );
          }
        }

        if (matched.agentId) {
          const authorizedAgent = await resolveTenantAgentFailClosed(matched.agentId, numCfg, saasStore);
          if (!authorizedAgent) {
            await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'failed', outcome: 'agent_unavailable' });
            return res.type('text/xml').send(`<Response><Speak language="${lang}">This route is unavailable. Goodbye.</Speak><Hangup/></Response>`);
          }
          await sessionStore.updateSession(session.voiceSessionId, { agentId: authorizedAgent.agentId });
        }

        const nextLang = matched.language || session.language || numCfg.defaultLanguage || 'en-IN';
        if (matched.language) {
          await sessionStore.updateSession(session.voiceSessionId, { language: matched.language });
        }
        const turnUrl = xmlEscape(`${base}/api/inbound/plivo/ivr?sessionId=${encodeURIComponent(session.voiceSessionId)}&mode=turn`);
        return res.type('text/xml').send(
          `<Response><GetInput action="${turnUrl}" method="POST" inputType="speech"><Speak language="${xmlEscape(nextLang)}">${xmlEscape(numCfg.greeting)}</Speak></GetInput><Hangup/></Response>`,
        );
      }

      // Live Plivo AI conversation turn + human handoff evaluation
      const speech = String(req.body?.Speech || '').trim();
      const handoff = evaluateHumanHandoff(numCfg.transferRules, {
        userText: speech,
        misunderstandings: Number(session.silenceCount || 0),
      });
      if (handoff.shouldTransfer && handoff.destination && Number(session.metadata?.transferAttempts || 0) < 1) {
        await sessionStore.updateSession(session.voiceSessionId, {
          transferStatus: 'dialing',
          transferDestination: handoff.destination.phone,
          metadata: { ...(session.metadata || {}), transferAttempts: Number(session.metadata?.transferAttempts || 0) + 1 },
        });
        const cbUrl = xmlEscape(`${base}/api/inbound/plivo/transfer-status?sessionId=${encodeURIComponent(session.voiceSessionId)}`);
        return res.type('text/xml').send(
          `<Response><Speak language="${lang}">Transferring you to ${xmlEscape(handoff.destination.label)}.</Speak><Dial action="${cbUrl}" method="POST" timeout="${Number(numCfg.transferRules?.timeoutSeconds || 20)}"><Number>${xmlEscape(handoff.destination.phone)}</Number></Dial></Response>`,
        );
      }

      const agent = session.agentId ? await resolveTenantAgentFailClosed(session.agentId, numCfg, saasStore) : null;
      const turn = await engine.processTurn({ session: { ...session, remoteSpeech: true }, userText: speech, agent });
      if (turn.action === 'hangup') {
        await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'completed', outcome: turn.outcome || 'completed' });
        return res.type('text/xml').send(`<Response><Speak language="${lang}">${xmlEscape(turn.reply)}</Speak><Hangup/></Response>`);
      }
      const nextUrl = xmlEscape(`${base}/api/inbound/plivo/ivr?sessionId=${encodeURIComponent(session.voiceSessionId)}&mode=turn`);
      return res.type('text/xml').send(
        `<Response><GetInput action="${nextUrl}" method="POST" inputType="speech"><Speak language="${lang}">${xmlEscape(turn.reply)}</Speak></GetInput><Hangup/></Response>`,
      );
    } catch {
      return res.sendStatus(500);
    }
  });

  router.post('/inbound/plivo/transfer-status', async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.query.sessionId);
      const numCfg = session?.inboundNumberId ? await inboundService.store.getNumber(session.inboundNumberId) : null;
      if (!session || !numCfg || numCfg.provider !== 'plivo') return res.sendStatus(403);
      const authed = await verifyPlivoInboundRequest(req, numCfg, vault);
      if (!authed) return res.sendStatus(403);

      const status = String(req.body?.DialStatus || req.body?.DialBLegStatus || '').toLowerCase();
      const lang = xmlEscape(session.language || numCfg.defaultLanguage || 'en-IN');
      await sessionStore.updateSession(session.voiceSessionId, { transferStatus: status || 'failed' });
      if (status === 'completed' || status === 'answered') {
        await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'completed', outcome: 'transferred' });
        return res.type('text/xml').send('<Response><Hangup/></Response>');
      }
      const fallback = numCfg.transferRules?.fallbackAction || 'callback_request';
      const base = resolvePublicBaseUrl(req);
      if (fallback === 'return_to_ai') {
        const turnUrl = xmlEscape(`${base}/api/inbound/plivo/ivr?sessionId=${encodeURIComponent(session.voiceSessionId)}&mode=turn`);
        return res.type('text/xml').send(
          `<Response><GetInput action="${turnUrl}" method="POST" inputType="speech"><Speak language="${lang}">Our team is unavailable right now, but I can still help you here.</Speak></GetInput><Hangup/></Response>`,
        );
      }
      if (fallback === 'voicemail') {
        await sessionStore.terminateSession(session.voiceSessionId, { callStatus: 'completed', outcome: 'voicemail' });
        return res.type('text/xml').send(
          `<Response><Speak language="${lang}">No agent is available right now. Please leave a message after the tone.</Speak><Record maxLength="120" playBeep="true"/><Hangup/></Response>`,
        );
      }
      const persisted = fallback === 'callback_request' ? await persistCallbackFallback(session, numCfg, intelligenceService) : false;
      await sessionStore.terminateSession(session.voiceSessionId, {
        callStatus: 'completed',
        outcome: persisted ? 'callback_requested' : 'transfer_failed',
      });
      const msg = persisted
        ? 'No agent is available right now. We have logged a callback request for you. Goodbye.'
        : 'No agent is available right now. Please try calling again later. Goodbye.';
      return res.type('text/xml').send(`<Response><Speak language="${lang}">${xmlEscape(msg)}</Speak><Hangup/></Response>`);
    } catch {
      return res.sendStatus(500);
    }
  });
}

module.exports = {
  mountInboundV1Routes,
  mountInboundCarrierHooks,
  validateIvrAgentOwnership,
  resolveTenantAgentFailClosed,
};

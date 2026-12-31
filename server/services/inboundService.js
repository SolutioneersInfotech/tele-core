const crypto = require('node:crypto');
const { InboundNumberModel } = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { assertResourceAccess } = require('./saasStore');
const { isWithinCallingWindow, isValidTimeZone } = require('./campaignStore');
const { normalizePhone } = require('./contactImport');

const PROVIDER_CAPABILITIES = {
  twilio: {
    provider: 'twilio',
    inboundVoice: true,
    dtmfIvr: true,
    speechIvr: true,
    humanTransfer: true,
    recordingDisclosure: true,
    signatureAuth: true,
    notes: 'Full TwiML <Gather>, <Dial>, and signed webhook callbacks.',
  },
  plivo: {
    provider: 'plivo',
    inboundVoice: true,
    dtmfIvr: true,
    speechIvr: true,
    humanTransfer: true,
    recordingDisclosure: true,
    signatureAuth: true,
    notes: 'Full Plivo XML <GetInput>, <Dial>, and V3 signature verification.',
  },
  exotel: {
    provider: 'exotel',
    inboundVoice: true,
    dtmfIvr: false,
    speechIvr: false,
    humanTransfer: false,
    recordingDisclosure: true,
    signatureAuth: true,
    notes: 'Hosted-flow callbacks only; IVR menus and call transfers must be configured in Exotel App Bazaar.',
  },
};

function toIso(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

function normalizeInboundDoc(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    ...o,
    createdAt: toIso(o.createdAt),
    updatedAt: toIso(o.updatedAt),
  };
}

function scopeFilter(authContext) {
  const f = { appId: authContext.appId, orgId: authContext.orgId || null };
  if (authContext.flow === 'user' && !authContext.isAdmin) {
    f.ownerUserId = authContext.userId;
  }
  return f;
}

function validateApprovedDestinations(destinations, ownPhoneNumber, allInboundPhones = new Set()) {
  if (!Array.isArray(destinations)) return [];
  const validated = [];
  for (const d of destinations.slice(0, 20)) {
    const phone = normalizePhone(d?.phone);
    if (!phone) {
      throw new AuthPolicyError(400, 'invalid_transfer_destination', `Invalid E.164 transfer destination: ${d?.phone || ''}`);
    }
    if (phone === ownPhoneNumber || allInboundPhones.has(phone)) {
      throw new AuthPolicyError(400, 'routing_loop_forbidden', `Transfer destination ${phone} would create a routing loop with an inbound number`);
    }
    validated.push({
      destinationId: d.destinationId || `dst_${crypto.randomUUID().slice(0, 8)}`,
      label: String(d.label || 'Support Desk').trim().slice(0, 80),
      phone,
      department: String(d.department || 'general').trim().slice(0, 60),
      supervisor: Boolean(d.supervisor),
    });
  }
  return validated;
}

function matchIvrOption(ivr, { digits = '', speech = '' }) {
  const options = Array.isArray(ivr?.options) ? ivr.options : [];
  const cleanDigits = String(digits || '').trim();
  const cleanSpeech = String(speech || '').trim().toLowerCase();

  if (cleanDigits) {
    const byDigit = options.find((o) => String(o.digit || '').trim() === cleanDigits);
    if (byDigit) return byDigit;
  }
  if (cleanSpeech && ivr?.speechEnabled !== false) {
    const bySpeech = options.find((o) => {
      const kws = Array.isArray(o.speechKeywords) ? o.speechKeywords : [];
      return (
        kws.some((kw) => cleanSpeech.includes(String(kw).toLowerCase())) ||
        (o.label && cleanSpeech.includes(String(o.label).toLowerCase()))
      );
    });
    if (bySpeech) return bySpeech;
  }
  return null;
}

function evaluateHumanHandoff(transferRules, { userText = '', misunderstandings = 0, confidence = 1 }) {
  if (!transferRules?.enabled) return { shouldTransfer: false, reason: null, destination: null };
  const approved = Array.isArray(transferRules.approvedDestinations) ? transferRules.approvedDestinations : [];
  if (approved.length === 0) return { shouldTransfer: false, reason: 'no_approved_destination', destination: null };

  const text = String(userText || '').toLowerCase();
  const explicitRequest = /human|agent|representative|person|operator|manager|supervisor|transfer|insaan|baat karao/i.test(text);
  const wantsSupervisor = /supervisor|manager|escalate|complaint/i.test(text);

  let reason = null;
  if (transferRules.allowCustomerRequest && explicitRequest) {
    reason = wantsSupervisor && transferRules.supervisorEscalation ? 'supervisor_escalation' : 'customer_requested';
  } else if (misunderstandings >= Number(transferRules.maxMisunderstandings || 2)) {
    reason = 'repeated_misunderstanding';
  } else if (typeof confidence === 'number' && confidence < Number(transferRules.confidenceThreshold ?? 0.4)) {
    reason = 'low_confidence';
  }

  if (!reason) return { shouldTransfer: false, reason: null, destination: null };
  const dest =
    (reason === 'supervisor_escalation' ? approved.find((d) => d.supervisor) : null) ||
    approved[0];
  return { shouldTransfer: true, reason, destination: dest };
}

function createMemoryInboundStore() {
  const byId = new Map();
  const byPhone = new Map();

  return {
    async listNumbers(authContext) {
      const f = scopeFilter(authContext);
      return Array.from(byId.values())
        .filter((n) => n.appId === f.appId && (n.orgId || null) === f.orgId && (!f.ownerUserId || n.ownerUserId === f.ownerUserId))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map(normalizeInboundDoc);
    },
    async getNumber(numberId, authContext = null) {
      const doc = byId.get(numberId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'inbound number');
      return doc ? normalizeInboundDoc(doc) : null;
    },
    async findByPhone(phoneNumber) {
      const doc = byPhone.get(phoneNumber) || null;
      return doc ? normalizeInboundDoc(doc) : null;
    },
    async allPhones() {
      return new Set(byPhone.keys());
    },
    async createNumber(record) {
      if (byPhone.has(record.phoneNumber)) {
        throw new AuthPolicyError(409, 'number_already_assigned', 'This phone number is already assigned to a tenant.');
      }
      const now = new Date().toISOString();
      const doc = { ...record, createdAt: now, updatedAt: now };
      byId.set(doc.numberId, doc);
      byPhone.set(doc.phoneNumber, doc);
      return normalizeInboundDoc(doc);
    },
    async updateNumber(numberId, authContext, patch) {
      const existing = byId.get(numberId) || null;
      assertResourceAccess(authContext, existing, 'inbound number');
      Object.assign(existing, patch, { updatedAt: new Date().toISOString() });
      return normalizeInboundDoc(existing);
    },
    async deleteNumber(numberId, authContext) {
      const existing = byId.get(numberId) || null;
      assertResourceAccess(authContext, existing, 'inbound number');
      byId.delete(numberId);
      byPhone.delete(existing.phoneNumber);
      return true;
    },
    clear() {
      byId.clear();
      byPhone.clear();
    },
  };
}

function createMongoInboundStore(models = {}) {
  const Numbers = models.InboundNumberModel || InboundNumberModel;
  return {
    async listNumbers(authContext) {
      const docs = await Numbers.find(scopeFilter(authContext)).sort({ createdAt: -1 }).lean();
      return docs.map(normalizeInboundDoc);
    },
    async getNumber(numberId, authContext = null) {
      const doc = normalizeInboundDoc(await Numbers.findOne({ numberId }).lean());
      if (authContext) assertResourceAccess(authContext, doc, 'inbound number');
      return doc;
    },
    async findByPhone(phoneNumber) {
      return normalizeInboundDoc(await Numbers.findOne({ phoneNumber, enabled: true }).lean());
    },
    async allPhones() {
      const docs = await Numbers.find({}, { phoneNumber: 1 }).lean();
      return new Set(docs.map((d) => d.phoneNumber));
    },
    async createNumber(record) {
      try {
        const created = await Numbers.create(record);
        return normalizeInboundDoc(created);
      } catch (err) {
        if (err && err.code === 11000) {
          throw new AuthPolicyError(409, 'number_already_assigned', 'This phone number is already assigned to a tenant.');
        }
        throw err;
      }
    },
    async updateNumber(numberId, authContext, patch) {
      const existing = normalizeInboundDoc(await Numbers.findOne({ numberId }).lean());
      assertResourceAccess(authContext, existing, 'inbound number');
      const { numberId: _n, appId: _a, orgId: _o, ownerUserId: _u, phoneNumber: _p, ...safe } = patch;
      const updated = await Numbers.findOneAndUpdate({ numberId }, { $set: safe }, { new: true }).lean();
      return normalizeInboundDoc(updated);
    },
    async deleteNumber(numberId, authContext) {
      const existing = normalizeInboundDoc(await Numbers.findOne({ numberId }).lean());
      assertResourceAccess(authContext, existing, 'inbound number');
      await Numbers.deleteOne({ numberId });
      return true;
    },
    clear() {},
  };
}

function getDefaultInboundStore() {
  if (process.env.MONGODB_URI) return createMongoInboundStore();
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory inbound storage is prohibited.');
  }
  return createMemoryInboundStore();
}

const defaultInboundStore = getDefaultInboundStore();

function createInboundService(deps = {}) {
  const store = deps.store || defaultInboundStore;
  const saasStore = deps.saasStore || require('./saasStore').defaultSaasStore;
  const sessionStore = deps.sessionStore || require('../sessions/sessionStore').defaultSessionStore;
  const intelligenceService = deps.intelligenceService || null;

  async function simulateInboundCall(authContext, input = {}) {
    const numberConfig = await store.getNumber(input.numberId, authContext);
    const callerPhone = normalizePhone(input.fromNumber || '+919800009999') || '+919800009999';
    const simTime = input.simulatedAt ? new Date(input.simulatedAt) : new Date();
    const steps = [];

    // 1. Caller lookup
    const contacts = await saasStore.listContacts(authContext);
    const matchedContact = contacts.find((c) => c.phone === callerPhone) || null;
    steps.push({
      stage: 'caller_identification',
      matched: Boolean(matchedContact),
      callerPhone,
      contactName: matchedContact?.name || 'Unknown Caller',
    });

    // 2. Business hours check
    const windowCheck = isWithinCallingWindow(
      { timezone: numberConfig.timezone, callingWindows: numberConfig.businessHours || [] },
      simTime,
    );
    steps.push({
      stage: 'business_hours',
      withinHours: windowCheck.allowed,
      timezone: numberConfig.timezone,
      reason: windowCheck.reason,
    });

    if (!windowCheck.allowed) {
      steps.push({
        stage: 'after_hours',
        mode: numberConfig.afterHoursAction?.mode || 'callback',
        message: numberConfig.afterHoursAction?.message || 'We are currently closed.',
      });
      return {
        simulated: true,
        paidRequests: 0,
        outcome: `after_hours_${numberConfig.afterHoursAction?.mode || 'callback'}`,
        steps,
      };
    }

    // 3. Disclosure & IVR routing
    steps.push({
      stage: 'disclosure',
      text: numberConfig.disclosureText || 'This call is assisted by an AI voice agent.',
    });

    let routedAgentId = numberConfig.agentId;
    let routedLanguage = numberConfig.defaultLanguage || 'en-IN';
    let transferTarget = null;

    if (numberConfig.ivr?.enabled) {
      const matched = matchIvrOption(numberConfig.ivr, {
        digits: input.ivrDigit || '',
        speech: input.ivrSpeech || '',
      });
      if (matched) {
        steps.push({ stage: 'ivr_routed', option: matched.label, action: matched.action, digit: matched.digit });
        if (matched.agentId) routedAgentId = matched.agentId;
        if (matched.language) routedLanguage = matched.language;
        if (matched.action === 'transfer' && matched.transferDestinationId) {
          transferTarget = (numberConfig.transferRules?.approvedDestinations || []).find(
            (d) => d.destinationId === matched.transferDestinationId,
          );
        }
      } else {
        steps.push({ stage: 'ivr_fallback', message: numberConfig.ivr.invalidInputMessage });
      }
    }

    // 4. Create simulated inbound session & evaluate human handoff
    const { session } = await sessionStore.createSession({
      appId: authContext.appId,
      orgId: authContext.orgId || null,
      ownerUserId: authContext.userId,
      createdByClientId: authContext.clientId || 'inbound-simulator',
      direction: 'inbound',
      inboundNumberId: numberConfig.numberId,
      agentId: routedAgentId,
      contactId: matchedContact?.contactId || null,
      toNumber: numberConfig.phoneNumber,
      fromNumber: callerPhone,
      carrier: numberConfig.provider,
      language: routedLanguage,
      consentGranted: true,
      isTestCall: true,
      callStatus: 'in-progress',
      status: 'active',
      metadata: { simulated: true, callerPhone },
    });

    await saasStore.appendTurn({
      voiceSessionId: session.voiceSessionId,
      appId: session.appId,
      orgId: session.orgId,
      role: 'assistant',
      text: numberConfig.greeting,
      intent: 'greeting',
    });

    let transferOutcome = null;
    if (input.callerUtterance) {
      await saasStore.appendTurn({
        voiceSessionId: session.voiceSessionId,
        appId: session.appId,
        orgId: session.orgId,
        role: 'user',
        text: String(input.callerUtterance).slice(0, 1000),
      });
      const handoff = evaluateHumanHandoff(numberConfig.transferRules, {
        userText: input.callerUtterance,
        misunderstandings: Number(input.misunderstandings || 0),
        confidence: input.confidence !== undefined ? Number(input.confidence) : 1,
      });
      if (handoff.shouldTransfer && !transferTarget) {
        transferTarget = handoff.destination;
      }
      if (transferTarget) {
        const transferFailed = Boolean(input.simulateTransferFailure);
        transferOutcome = transferFailed ? 'failed' : 'transferred';
        steps.push({
          stage: 'human_transfer',
          reason: handoff.reason || 'ivr_transfer',
          destination: { label: transferTarget.label, phone: transferTarget.phone },
          status: transferOutcome,
          ...(transferFailed ? { fallbackAction: numberConfig.transferRules?.fallbackAction || 'callback_request' } : {}),
        });
      }
    }

    const ended = await sessionStore.terminateSession(session.voiceSessionId, {
      callStatus: 'completed',
      outcome: transferOutcome || 'completed',
      durationSeconds: 35,
      transferStatus: transferOutcome,
      transferDestination: transferTarget?.phone || null,
    });

    if (intelligenceService && ended) {
      await intelligenceService.processSessionIntelligence(ended).catch(() => {});
    }

    return {
      simulated: true,
      paidRequests: 0,
      voiceSessionId: session.voiceSessionId,
      outcome: transferOutcome || 'completed',
      steps,
    };
  }

  return {
    store,
    simulateInboundCall,
    validateApprovedDestinations,
    isValidTimeZone,
  };
}

const defaultInboundService = createInboundService();

module.exports = {
  PROVIDER_CAPABILITIES,
  validateApprovedDestinations,
  matchIvrOption,
  evaluateHumanHandoff,
  createMemoryInboundStore,
  createMongoInboundStore,
  defaultInboundStore,
  createInboundService,
  defaultInboundService,
};

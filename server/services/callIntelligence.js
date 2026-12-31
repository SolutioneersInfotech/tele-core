const crypto = require('node:crypto');
const { CallIntelligenceModel, LeadRecordModel } = require('../db/models');
const { assertResourceAccess } = require('./saasStore');

const VALID_DISPOSITIONS = [
  'interested',
  'not_interested',
  'qualified',
  'callback_requested',
  'wrong_number',
  'unreachable',
  'do_not_call',
  'inconclusive',
];

const VALID_QUALIFICATIONS = [
  'new',
  'interested',
  'qualified',
  'callback_requested',
  'not_interested',
  'do_not_call',
  'converted',
  'disqualified',
];

function toIso(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

function normalizeIntel(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    ...o,
    followUpDate: toIso(o.followUpDate),
    processedAt: toIso(o.processedAt),
    createdAt: toIso(o.createdAt),
    updatedAt: toIso(o.updatedAt),
  };
}

function normalizeLead(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    ...o,
    followUpDate: toIso(o.followUpDate),
    notes: Array.isArray(o.notes)
      ? o.notes.map((n) => ({ ...n, createdAt: toIso(n.createdAt) }))
      : [],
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

function deriveIntelligenceFromTurns({ session, turns = [], agent = null }) {
  const userTexts = turns.filter((t) => t.role === 'user').map((t) => String(t.text || ''));
  const combinedUser = userTexts.join(' ').toLowerCase();

  // Reuse existing TC-02 rolling analysis from assistant turns (zero extra LLM calls)
  const assistantTurns = turns.filter((t) => t.role === 'assistant');
  const latestAnalysisTurn = [...assistantTurns].reverse().find((t) => t.entities?.analysis);
  const rollingAnalysis = latestAnalysisTurn?.entities?.analysis || null;

  // Merge scalar extracted entities across turns
  const extractedFields = {};
  for (const t of assistantTurns) {
    if (t.entities && typeof t.entities === 'object') {
      for (const [k, v] of Object.entries(t.entities)) {
        if (k === 'analysis' || v === null || v === undefined || v === '') continue;
        extractedFields[k] = v;
      }
    }
  }

  // Respect agent's configured extractionSchema keys (preserve null if not extracted; never fabricate)
  if (Array.isArray(agent?.extractionSchema)) {
    for (const field of agent.extractionSchema) {
      if (field?.key && !(field.key in extractedFields)) {
        extractedFields[field.key] = null;
      }
    }
  }

  const sentiment = ['positive', 'negative', 'neutral', 'mixed'].includes(rollingAnalysis?.sentiment)
    ? rollingAnalysis.sentiment
    : 'unknown';

  const latestIntent =
    [...assistantTurns].reverse().find((t) => t.intent && t.intent !== 'greeting')?.intent ||
    session.outcome ||
    null;

  // Detect objections deterministically from user turns
  const objections = [];
  if (/too expensive|budget|costly|price is high|mehnga/i.test(combinedUser)) objections.push('Price / budget concern');
  if (/already using|competitor|have a vendor/i.test(combinedUser)) objections.push('Existing solution');
  if (/not now|busy|no time|later|baad mein/i.test(combinedUser)) objections.push('Timing / busy');
  if (/need to check|ask my manager|team approval/i.test(combinedUser)) objections.push('Internal approval needed');

  const optedOut =
    session.outcome === 'opted_out' ||
    /do not call|don['’]?t call|stop calling|remove my number|unsubscribe|call mat kar/i.test(combinedUser);
  const wrongNumber = /wrong number|galat number|not me/i.test(combinedUser);
  const requestedCallback =
    session.outcome === 'reschedule_requested' ||
    latestIntent === 'busy_reschedule' ||
    /call me back|call back|tomorrow|next week|reschedule|baad mein call/i.test(combinedUser);
  const notInterested =
    /not interested|no thanks|don['’]?t need|nahi chahiye/i.test(combinedUser);
  const qualifiedSignal =
    session.outcome === 'qualified' ||
    /book a demo|schedule a demo|interested in buying|sign up|send proposal|confirm appointment/i.test(combinedUser);
  const interestedSignal =
    qualifiedSignal ||
    sentiment === 'positive' ||
    /interested|tell me more|sounds good|yes please/i.test(combinedUser);

  let disposition = 'inconclusive';
  let leadQualification = 'unqualified';
  let interestLevel = 'unknown';

  if (optedOut) {
    disposition = 'do_not_call';
    leadQualification = 'disqualified';
    interestLevel = 'none';
  } else if (wrongNumber) {
    disposition = 'wrong_number';
    leadQualification = 'disqualified';
    interestLevel = 'none';
  } else if (['failed', 'busy', 'no-answer', 'canceled'].includes(session.callStatus) && userTexts.length === 0) {
    disposition = 'unreachable';
    leadQualification = 'unqualified';
    interestLevel = 'unknown';
  } else if (requestedCallback) {
    disposition = 'callback_requested';
    leadQualification = 'marketing_qualified';
    interestLevel = 'medium';
  } else if (notInterested) {
    disposition = 'not_interested';
    leadQualification = 'disqualified';
    interestLevel = 'none';
  } else if (qualifiedSignal) {
    disposition = 'qualified';
    leadQualification = 'qualified';
    interestLevel = 'high';
  } else if (interestedSignal) {
    disposition = 'interested';
    leadQualification = 'marketing_qualified';
    interestLevel = 'medium';
  }

  const actionItems = [];
  if (disposition === 'do_not_call') actionItems.push('Number suppressed from future outbound calls.');
  if (requestedCallback) actionItems.push('Schedule follow-up callback with contact.');
  if (disposition === 'qualified') actionItems.push('Assign qualified lead to sales owner.');
  if (objections.length > 0) actionItems.push(`Address objections: ${objections.join(', ')}.`);

  const summary =
    rollingAnalysis?.summary ||
    (userTexts.length > 0
      ? `Call (${session.callStatus}) with ${userTexts.length} caller turn(s). Disposition: ${disposition}.`
      : `Call ended with status "${session.callStatus}" (${session.durationSeconds || 0}s).`);

  const followUpDate = requestedCallback ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null;

  return {
    summary: String(summary).slice(0, 600),
    intent: latestIntent,
    sentiment,
    leadQualification,
    interestLevel,
    objections,
    requestedCallback,
    followUpDate,
    followUpTimezone: session.metadata?.timezone || 'Asia/Kolkata',
    extractedFields,
    actionItems,
    disposition,
    confidence: rollingAnalysis ? 0.85 : userTexts.length > 0 ? 0.7 : 0.5,
    source: rollingAnalysis ? 'reused_rolling_analysis' : 'deterministic_rules',
  };
}

function dispositionToLeadStatus(disposition) {
  switch (disposition) {
    case 'qualified': return 'qualified';
    case 'interested': return 'interested';
    case 'callback_requested': return 'callback_requested';
    case 'not_interested': return 'not_interested';
    case 'do_not_call': return 'do_not_call';
    case 'wrong_number': return 'disqualified';
    default: return 'new';
  }
}

function createMemoryIntelligenceStore() {
  const intelBySession = new Map();
  const leads = new Map(); // leadId -> lead

  return {
    async getBySessionId(voiceSessionId) {
      return intelBySession.get(voiceSessionId) || null;
    },
    async upsertIntelligence(voiceSessionId, data) {
      const existing = intelBySession.get(voiceSessionId);
      const now = new Date().toISOString();
      const record = {
        intelligenceId: existing?.intelligenceId || `ci_${crypto.randomUUID()}`,
        voiceSessionId,
        ...existing,
        ...data,
        processedAt: data.processedAt || now,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      intelBySession.set(voiceSessionId, record);
      return { ...record };
    },
    async listIntelligence(authContext, filter = {}) {
      const f = scopeFilter(authContext);
      return Array.from(intelBySession.values()).filter((i) => {
        if (i.appId !== f.appId || (i.orgId || null) !== f.orgId) return false;
        if (f.ownerUserId && i.ownerUserId !== f.ownerUserId) return false;
        if (filter.campaignId && i.campaignId !== filter.campaignId) return false;
        if (filter.agentId && i.agentId !== filter.agentId) return false;
        if (filter.disposition && i.disposition !== filter.disposition) return false;
        return true;
      });
    },

    async upsertLeadByPhone(appId, orgId, phone, patch) {
      const existing = Array.from(leads.values()).find(
        (l) => l.appId === appId && (l.orgId || null) === (orgId || null) && l.phone === phone,
      );
      const now = new Date().toISOString();
      if (existing) {
        Object.assign(existing, patch, { updatedAt: now });
        return { ...existing };
      }
      const lead = {
        leadId: `ld_${crypto.randomUUID()}`,
        appId,
        orgId: orgId || null,
        ownerUserId: patch.ownerUserId || null,
        contactId: patch.contactId || null,
        phone,
        name: patch.name || 'Lead',
        email: patch.email || null,
        company: patch.company || null,
        qualificationStatus: patch.qualificationStatus || 'new',
        disposition: patch.disposition || 'inconclusive',
        interestLevel: patch.interestLevel || 'unknown',
        sentiment: patch.sentiment || 'unknown',
        lastSessionId: patch.lastSessionId || null,
        lastCampaignId: patch.lastCampaignId || null,
        lastAgentId: patch.lastAgentId || null,
        lastSummary: patch.lastSummary || '',
        followUpDate: patch.followUpDate || null,
        followUpTimezone: patch.followUpTimezone || 'Asia/Kolkata',
        followUpCompleted: Boolean(patch.followUpCompleted),
        notes: Array.isArray(patch.notes) ? patch.notes : [],
        extractedFields: patch.extractedFields || {},
        createdAt: now,
        updatedAt: now,
      };
      leads.set(lead.leadId, lead);
      return { ...lead };
    },
    async listLeads(authContext, { search, qualificationStatus, disposition, followUpPending, limit = 50, offset = 0 } = {}) {
      const f = scopeFilter(authContext);
      const q = String(search || '').trim().toLowerCase();
      const matched = Array.from(leads.values())
        .filter((l) => {
          if (l.appId !== f.appId || (l.orgId || null) !== f.orgId) return false;
          if (f.ownerUserId && l.ownerUserId !== f.ownerUserId) return false;
          if (qualificationStatus && l.qualificationStatus !== qualificationStatus) return false;
          if (disposition && l.disposition !== disposition) return false;
          if (followUpPending && (!l.followUpDate || l.followUpCompleted)) return false;
          if (q && !l.name.toLowerCase().includes(q) && !l.phone.toLowerCase().includes(q) && !(l.company || '').toLowerCase().includes(q)) {
            return false;
          }
          return true;
        })
        .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
      return { items: matched.slice(offset, offset + limit), total: matched.length, limit, offset };
    },
    async getLead(leadId, authContext) {
      const doc = leads.get(leadId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'lead');
      return doc ? { ...doc } : null;
    },
    async updateLead(leadId, authContext, patch) {
      const existing = leads.get(leadId) || null;
      assertResourceAccess(authContext, existing, 'lead');
      Object.assign(existing, patch, { updatedAt: new Date().toISOString() });
      return { ...existing };
    },
    async appendLeadNote(leadId, authContext, text) {
      const existing = leads.get(leadId) || null;
      assertResourceAccess(authContext, existing, 'lead');
      const note = {
        noteId: `nt_${crypto.randomUUID()}`,
        text: String(text).trim().slice(0, 2000),
        authorUserId: authContext.userId || authContext.clientId || 'system',
        createdAt: new Date().toISOString(),
      };
      existing.notes = [...(existing.notes || []), note];
      existing.updatedAt = new Date().toISOString();
      return { lead: { ...existing }, note };
    },
    clear() {
      intelBySession.clear();
      leads.clear();
    },
  };
}

function createMongoIntelligenceStore(models = {}) {
  const Intel = models.CallIntelligenceModel || CallIntelligenceModel;
  const Leads = models.LeadRecordModel || LeadRecordModel;

  return {
    async getBySessionId(voiceSessionId) {
      return normalizeIntel(await Intel.findOne({ voiceSessionId }).lean());
    },
    async upsertIntelligence(voiceSessionId, data) {
      const { _id, intelligenceId: _iid, voiceSessionId: _vsid, createdAt: _c, updatedAt: _u, ...safeData } = data || {};
      const doc = await Intel.findOneAndUpdate(
        { voiceSessionId },
        {
          $setOnInsert: { intelligenceId: `ci_${crypto.randomUUID()}`, voiceSessionId },
          $set: { ...safeData, processedAt: new Date() },
        },
        { upsert: true, new: true },
      ).lean();
      return normalizeIntel(doc);
    },
    async listIntelligence(authContext, filter = {}) {
      const q = scopeFilter(authContext);
      if (filter.campaignId) q.campaignId = filter.campaignId;
      if (filter.agentId) q.agentId = filter.agentId;
      if (filter.disposition) q.disposition = filter.disposition;
      const docs = await Intel.find(q).sort({ createdAt: -1 }).lean();
      return docs.map(normalizeIntel);
    },

    async upsertLeadByPhone(appId, orgId, phone, patch) {
      const { _id, leadId: _lid, appId: _a, orgId: _o, phone: _p, createdAt: _c, updatedAt: _u, ...safePatch } = patch || {};
      const doc = await Leads.findOneAndUpdate(
        { appId, orgId: orgId || null, phone },
        {
          $setOnInsert: { leadId: `ld_${crypto.randomUUID()}`, appId, orgId: orgId || null, phone },
          $set: safePatch,
        },
        { upsert: true, new: true },
      ).lean();
      return normalizeLead(doc);
    },
    async listLeads(authContext, { search, qualificationStatus, disposition, followUpPending, limit = 50, offset = 0 } = {}) {
      const q = scopeFilter(authContext);
      if (qualificationStatus) q.qualificationStatus = qualificationStatus;
      if (disposition) q.disposition = disposition;
      if (followUpPending) {
        q.followUpDate = { $ne: null };
        q.followUpCompleted = false;
      }
      if (search && String(search).trim()) {
        const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        q.$or = [
          { name: { $regex: escaped, $options: 'i' } },
          { phone: { $regex: escaped, $options: 'i' } },
          { company: { $regex: escaped, $options: 'i' } },
        ];
      }
      const [docs, total] = await Promise.all([
        Leads.find(q).sort({ updatedAt: -1 }).skip(offset).limit(limit).lean(),
        Leads.countDocuments(q),
      ]);
      return { items: docs.map(normalizeLead), total, limit, offset };
    },
    async getLead(leadId, authContext) {
      const doc = normalizeLead(await Leads.findOne({ leadId }).lean());
      if (authContext) assertResourceAccess(authContext, doc, 'lead');
      return doc;
    },
    async updateLead(leadId, authContext, patch) {
      const existing = normalizeLead(await Leads.findOne({ leadId }).lean());
      assertResourceAccess(authContext, existing, 'lead');
      const { leadId: _l, appId: _a, orgId: _o, ownerUserId: _u, ...safe } = patch;
      const updated = await Leads.findOneAndUpdate({ leadId }, { $set: safe }, { new: true }).lean();
      return normalizeLead(updated);
    },
    async appendLeadNote(leadId, authContext, text) {
      const existing = normalizeLead(await Leads.findOne({ leadId }).lean());
      assertResourceAccess(authContext, existing, 'lead');
      const note = {
        noteId: `nt_${crypto.randomUUID()}`,
        text: String(text).trim().slice(0, 2000),
        authorUserId: authContext.userId || authContext.clientId || 'system',
        createdAt: new Date(),
      };
      const updated = await Leads.findOneAndUpdate({ leadId }, { $push: { notes: note } }, { new: true }).lean();
      return { lead: normalizeLead(updated), note: { ...note, createdAt: note.createdAt.toISOString() } };
    },
    clear() {},
  };
}

function getDefaultIntelligenceStore() {
  if (process.env.MONGODB_URI) return createMongoIntelligenceStore();
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory intelligence storage is prohibited.');
  }
  return createMemoryIntelligenceStore();
}

const defaultIntelligenceStore = getDefaultIntelligenceStore();

function createCallIntelligenceService(deps = {}) {
  const intelligenceStore = deps.intelligenceStore || defaultIntelligenceStore;
  const saasStore = deps.saasStore || require('./saasStore').defaultSaasStore;
  const campaignStore = deps.campaignStore || require('./campaignStore').defaultCampaignStore;
  const onEvent = deps.onEvent || (() => {});

  async function enforceOptOutSuppression({ appId, orgId, ownerUserId, contactId, phone, reason }) {
    if (phone) {
      await campaignStore.addSuppression({
        appId,
        orgId,
        phone,
        reason: reason || 'Explicit opt-out / Do Not Call',
        source: 'opt_out',
        createdByUserId: ownerUserId,
      });
    }
    if (contactId) {
      const ctx = { flow: 'user', isAdmin: true, appId, orgId, userId: ownerUserId };
      await saasStore.updateContact(contactId, ctx, { optedOut: true, consentStatus: 'revoked' }).catch(() => {});
    }
    onEvent('contact.opted_out', { appId, orgId, contactId, phone, reason });
  }

  async function processSessionIntelligence(session, { force = false } = {}) {
    if (!session) return null;
    const isTerminal = session.status === 'ended';
    const existing = await intelligenceStore.getBySessionId(session.voiceSessionId);
    if (existing && !force) {
      if (existing.manualDispositionOverride) return existing;
      if (existing.finalized || !isTerminal) return existing;
    }

    const [turns, agent, contact] = await Promise.all([
      saasStore.getTurns(session.voiceSessionId),
      session.agentId ? saasStore.getAgent(session.agentId).catch(() => null) : null,
      session.contactId ? saasStore.getContact(session.contactId).catch(() => null) : null,
    ]);

    const derived = deriveIntelligenceFromTurns({ session, turns, agent });
    // Do not permanently cache active/non-terminal calls unless forced; mark finalized only when ended
    if (!isTerminal && !force) {
      return {
        intelligenceId: existing?.intelligenceId || `ci_provisional_${session.voiceSessionId}`,
        voiceSessionId: session.voiceSessionId,
        appId: session.appId,
        orgId: session.orgId || null,
        ownerUserId: session.ownerUserId || null,
        agentId: session.agentId || null,
        campaignId: session.campaignId || null,
        contactId: session.contactId || null,
        finalized: false,
        ...derived,
      };
    }

    const record = await intelligenceStore.upsertIntelligence(session.voiceSessionId, {
      appId: session.appId,
      orgId: session.orgId || null,
      ownerUserId: session.ownerUserId || null,
      agentId: session.agentId || null,
      campaignId: session.campaignId || null,
      contactId: session.contactId || null,
      finalized: isTerminal,
      ...derived,
    });

    // Explicit opt-out immediately suppresses future calls; NEVER infer consent from AI analysis
    if (record.disposition === 'do_not_call' || session.outcome === 'opted_out') {
      await enforceOptOutSuppression({
        appId: session.appId,
        orgId: session.orgId || null,
        ownerUserId: session.ownerUserId,
        contactId: session.contactId,
        phone: session.toNumber || contact?.phone,
        reason: 'Opt-out detected during call',
      });
    }

    // Upsert lead record for calls with a phone number
    const phone = session.toNumber || contact?.phone;
    if (phone) {
      await intelligenceStore.upsertLeadByPhone(session.appId, session.orgId || null, phone, {
        ownerUserId: session.ownerUserId || null,
        contactId: session.contactId || contact?.contactId || null,
        name: contact?.name || session.metadata?.contactName || phone,
        email: contact?.email || null,
        company: contact?.company || null,
        qualificationStatus: dispositionToLeadStatus(record.disposition),
        disposition: record.disposition,
        interestLevel: record.interestLevel,
        sentiment: record.sentiment,
        lastSessionId: session.voiceSessionId,
        lastCampaignId: session.campaignId || null,
        lastAgentId: session.agentId || null,
        lastSummary: record.summary,
        ...(record.followUpDate ? { followUpDate: record.followUpDate, followUpTimezone: record.followUpTimezone, followUpCompleted: false } : {}),
        extractedFields: record.extractedFields,
      });
    }

    onEvent('analysis.completed', {
      appId: session.appId,
      orgId: session.orgId,
      voiceSessionId: session.voiceSessionId,
      disposition: record.disposition,
      sentiment: record.sentiment,
      summary: record.summary,
    });

    if (record.disposition === 'qualified') {
      onEvent('lead.qualified', {
        appId: session.appId,
        orgId: session.orgId,
        voiceSessionId: session.voiceSessionId,
        contactId: session.contactId,
        phone,
        summary: record.summary,
      });
    }
    if (record.requestedCallback) {
      onEvent('callback.requested', {
        appId: session.appId,
        orgId: session.orgId,
        voiceSessionId: session.voiceSessionId,
        contactId: session.contactId,
        phone,
        followUpDate: record.followUpDate,
        followUpTimezone: record.followUpTimezone,
      });
    }

    return record;
  }

  return {
    intelligenceStore,
    processSessionIntelligence,
    enforceOptOutSuppression,
  };
}

module.exports = {
  VALID_DISPOSITIONS,
  VALID_QUALIFICATIONS,
  deriveIntelligenceFromTurns,
  dispositionToLeadStatus,
  createMemoryIntelligenceStore,
  createMongoIntelligenceStore,
  defaultIntelligenceStore,
  createCallIntelligenceService,
};

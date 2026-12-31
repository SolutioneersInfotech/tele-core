const config = require('./agentConfig');
const crypto = require('node:crypto');
const {
  AgentModel,
  ContactModel,
  CallTemplateModel,
  ConversationTurnModel,
  UsageMeterModel,
} = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');

function currentPeriodKey() {
  return new Date().toISOString().slice(0, 7); // YYYY-MM
}

function getQuotaConfig() {
  return {
    maxConcurrentCallsPerTenant: Number(process.env.MAX_CONCURRENT_CALLS_PER_TENANT || 3),
    maxMonthlyCallsPerTenant: Number(process.env.MAX_MONTHLY_CALLS_PER_TENANT || 500),
    maxCallDurationSeconds: Number(process.env.MAX_CALL_DURATION_SECONDS || 600),
    maxMonthlyCostUsdPerTenant: Number(process.env.MAX_MONTHLY_COST_USD_PER_TENANT || 50),
    estimatedCostPerMinuteUsd: Number(process.env.ESTIMATED_COST_PER_MINUTE_USD || 0.03),
    estimatedCostPer1kCharsUsd: Number(process.env.ESTIMATED_COST_PER_1K_CHARS_USD || 0.016),
  };
}

function scopeFilter(authContext) {
  const filter = {
    appId: authContext.appId,
    orgId: authContext.orgId || null,
  };
  if (authContext.flow === 'user' && !authContext.isAdmin) {
    filter.ownerUserId = authContext.userId;
  }
  return filter;
}

function assertResourceAccess(authContext, resource, resourceName = 'resource') {
  if (!resource) {
    throw new AuthPolicyError(404, 'not_found', `${resourceName} not found`);
  }
  if (authContext.flow === 'user' && authContext.isPlatformAdmin) {
    return;
  }
  if (resource.appId !== authContext.appId) {
    throw new AuthPolicyError(403, 'cross_app_forbidden', `Cross-application ${resourceName} access is prohibited`);
  }
  if (authContext.flow === 'user') {
    if ((resource.orgId || null) !== (authContext.orgId || null)) {
      throw new AuthPolicyError(403, 'cross_tenant_forbidden', `Cross-tenant ${resourceName} access is prohibited`);
    }
    if (!authContext.isAdmin && resource.ownerUserId !== authContext.userId) {
      throw new AuthPolicyError(403, 'forbidden_resource_owner', `You do not own this ${resourceName}`);
    }
  }
}

function createMemorySaasStore() {
  const agents = new Map();
  const revisions = new Map();
  const contacts = new Map();
  const templates = new Map();
  const turns = new Map(); // voiceSessionId -> turn[]
  const meters = new Map(); // scopeKey -> meter

  function getMeterKey(appId, orgId, periodKey = currentPeriodKey()) {
    return `${appId}:${orgId || 'null'}:${periodKey}`;
  }

  function ensureMeter(appId, orgId) {
    const periodKey = currentPeriodKey();
    const key = getMeterKey(appId, orgId, periodKey);
    if (!meters.has(key)) {
      meters.set(key, {
        scopeKey: key,
        appId,
        orgId: orgId || null,
        periodKey,
        callsCount: 0,
        activeCallsCount: 0,
        totalDurationSeconds: 0,
        ttsCharacters: 0,
        estimatedCostUsd: 0,
      });
    }
    return meters.get(key);
  }

  return {
    // --- Agents ---
    async listAgents(authContext) {
      const f = scopeFilter(authContext);
      return Array.from(agents.values()).filter(
        (a) => a.appId === f.appId && (a.orgId || null) === f.orgId && (!f.ownerUserId || a.ownerUserId === f.ownerUserId),
      );
    },
    async getAgent(agentId, authContext) {
      const doc = agents.get(agentId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'agent');
      return doc;
    },
    async createAgent(authContext, data) {
      const now = new Date().toISOString();
      const agent = {
        agentId: `ag_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        personality: data.personality || '',
        speakingStyle: data.speakingStyle || '',
        llmProvider: data.llmProvider || '',
        knowledgeBase: data.knowledgeBase || [],
        extractionSchema: Array.isArray(data.extractionSchema) ? data.extractionSchema : [],
        variables: data.variables || {},
        name: data.name,
        useCase: data.useCase || 'lead_qualification',
        systemPrompt: data.systemPrompt,
        greeting: data.greeting || 'Hello! How can I assist you today?',
        language: data.language || 'en-IN',
        ttsProvider: data.ttsProvider || 'google',
        voiceId: data.voiceId || null,
        modelTier: data.modelTier || null,
        objectives: Array.isArray(data.objectives) ? data.objectives : [],
        maxTurns: Number(data.maxTurns || 12),
        version: 1,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
      agents.set(agent.agentId, agent);
      return agent;
    },
    async agentHistory(agentId, authContext) {
      assertResourceAccess(authContext, agents.get(agentId), 'agent');
      return (revisions.get(agentId) || []).slice().reverse();
    },
    async updateAgent(agentId, authContext, patch, expectedVersion) {
      const existing = agents.get(agentId) || null;
      assertResourceAccess(authContext, existing, 'agent');
      const updated = {
        ...existing,
        ...config.validate(patch),
        agentId: existing.agentId,
        appId: existing.appId,
        orgId: existing.orgId,
        ownerUserId: existing.ownerUserId,
        version: existing.version + 1,
        updatedAt: new Date().toISOString(),
      };
      if (expectedVersion !== undefined && expectedVersion !== existing.version) config.conflict();
      config.validate(updated);
      revisions.set(agentId, [...(revisions.get(agentId) || []), config.snapshot(existing)].slice(-10));
      agents.set(agentId, updated);
      return updated;
    },
    async deleteAgent(agentId, authContext) {
      const existing = agents.get(agentId) || null;
      assertResourceAccess(authContext, existing, 'agent');
      agents.delete(agentId);
      revisions.delete(agentId);
      return true;
    },

    // --- Contacts ---
    async listContacts(authContext) {
      const f = scopeFilter(authContext);
      return Array.from(contacts.values()).filter(
        (c) => c.appId === f.appId && (c.orgId || null) === f.orgId && (!f.ownerUserId || c.ownerUserId === f.ownerUserId),
      );
    },
    async getContact(contactId, authContext) {
      const doc = contacts.get(contactId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'contact');
      return doc;
    },
    async createContact(authContext, data) {
      const now = new Date().toISOString();
      const consentStatus = data.consentStatus || 'pending';
      const contact = {
        contactId: `ct_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        name: data.name,
        phone: data.phone,
        email: data.email || null,
        company: data.company || null,
        tags: Array.isArray(data.tags) ? data.tags : [],
        consentStatus,
        optedOut: Boolean(data.optedOut),
        consentGrantedAt: consentStatus === 'granted' ? now : null,
        metadata: data.metadata || {},
        createdAt: now,
        updatedAt: now,
      };
      contacts.set(contact.contactId, contact);
      return contact;
    },
    async updateContact(contactId, authContext, patch) {
      const existing = contacts.get(contactId) || null;
      assertResourceAccess(authContext, existing, 'contact');
      const now = new Date().toISOString();
      const consentStatus = patch.consentStatus ?? existing.consentStatus;
      const updated = {
        ...existing,
        ...patch,
        contactId: existing.contactId,
        appId: existing.appId,
        orgId: existing.orgId,
        ownerUserId: existing.ownerUserId,
        consentStatus,
        consentGrantedAt:
          consentStatus === 'granted' && !existing.consentGrantedAt ? now : existing.consentGrantedAt,
        updatedAt: now,
      };
      contacts.set(contactId, updated);
      return updated;
    },
    async deleteContact(contactId, authContext) {
      const existing = contacts.get(contactId) || null;
      assertResourceAccess(authContext, existing, 'contact');
      contacts.delete(contactId);
      return true;
    },

    // --- Call Templates ---
    async listTemplates(authContext) {
      const f = scopeFilter(authContext);
      return Array.from(templates.values()).filter(
        (t) => t.appId === f.appId && (t.orgId || null) === f.orgId && (!f.ownerUserId || t.ownerUserId === f.ownerUserId),
      );
    },
    async getTemplate(templateId, authContext) {
      const doc = templates.get(templateId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'template');
      return doc;
    },
    async createTemplate(authContext, data) {
      const now = new Date().toISOString();
      const template = {
        templateId: `tpl_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        title: data.title,
        type: data.type || 'lead_qualification',
        description: data.description || '',
        callContext: data.callContext || '',
        questions: Array.isArray(data.questions) ? data.questions : [],
        desiredOutcome: data.desiredOutcome || '',
        agentId: data.agentId || null,
        createdAt: now,
        updatedAt: now,
      };
      templates.set(template.templateId, template);
      return template;
    },
    async updateTemplate(templateId, authContext, patch) {
      const existing = templates.get(templateId) || null;
      assertResourceAccess(authContext, existing, 'template');
      const updated = {
        ...existing,
        ...patch,
        templateId: existing.templateId,
        appId: existing.appId,
        orgId: existing.orgId,
        ownerUserId: existing.ownerUserId,
        updatedAt: new Date().toISOString(),
      };
      templates.set(templateId, updated);
      return updated;
    },
    async deleteTemplate(templateId, authContext) {
      const existing = templates.get(templateId) || null;
      assertResourceAccess(authContext, existing, 'template');
      templates.delete(templateId);
      return true;
    },

    // --- Conversation Turns ---
    async appendTurn({ voiceSessionId, appId, orgId = null, role, text, intent = null, entities = {}, latencyMs = null }) {
      if (!turns.has(voiceSessionId)) {
        turns.set(voiceSessionId, []);
      }
      const list = turns.get(voiceSessionId);
      const turn = {
        turnId: `trn_${crypto.randomUUID()}`,
        voiceSessionId,
        appId,
        orgId,
        sequence: list.length + 1,
        role,
        text,
        intent,
        entities,
        latencyMs,
        createdAt: new Date().toISOString(),
      };
      list.push(turn);
      return turn;
    },
    async getTurns(voiceSessionId) {
      return [...(turns.get(voiceSessionId) || [])];
    },

    // --- Usage Metering & Quotas ---
    async checkAndReserveCallQuota(appId, orgId) {
      const cfg = getQuotaConfig();
      const meter = ensureMeter(appId, orgId);
      if (meter.activeCallsCount >= cfg.maxConcurrentCallsPerTenant) {
        throw new AuthPolicyError(
          429,
          'concurrency_limit_reached',
          `Concurrent call limit (${cfg.maxConcurrentCallsPerTenant}) reached for tenant`,
        );
      }
      if (meter.callsCount >= cfg.maxMonthlyCallsPerTenant) {
        throw new AuthPolicyError(
          429,
          'quota_exceeded',
          `Monthly call quota (${cfg.maxMonthlyCallsPerTenant}) exceeded`,
        );
      }
      if (meter.estimatedCostUsd >= cfg.maxMonthlyCostUsdPerTenant) {
        throw new AuthPolicyError(
          429,
          'cost_ceiling_exceeded',
          `Monthly cost ceiling ($${cfg.maxMonthlyCostUsdPerTenant}) exceeded`,
        );
      }
      meter.callsCount += 1;
      meter.activeCallsCount += 1;
      return { ...meter, limits: cfg };
    },
    async releaseCallSlot(appId, orgId, durationSeconds = 0, refund = false) {
      const cfg = getQuotaConfig();
      const meter = ensureMeter(appId, orgId);
      if (refund) meter.callsCount = Math.max(0, meter.callsCount - 1);
      meter.activeCallsCount = Math.max(0, meter.activeCallsCount - 1);
      const dur = Math.max(0, Number(durationSeconds || 0));
      meter.totalDurationSeconds += dur;
      meter.estimatedCostUsd = Number(
        (meter.estimatedCostUsd + (dur / 60) * cfg.estimatedCostPerMinuteUsd).toFixed(6),
      );
      return { ...meter };
    },
    async recordTtsUsage(appId, orgId, charCount = 0) {
      const cfg = getQuotaConfig();
      const meter = ensureMeter(appId, orgId);
      const chars = Math.max(0, Number(charCount || 0));
      meter.ttsCharacters += chars;
      meter.estimatedCostUsd = Number(
        (meter.estimatedCostUsd + (chars / 1000) * cfg.estimatedCostPer1kCharsUsd).toFixed(6),
      );
      return { ...meter };
    },
    async getUsageSummary(appId, orgId) {
      const meter = ensureMeter(appId, orgId);
      return { ...meter, limits: getQuotaConfig() };
    },

    clear() {
      agents.clear();
      revisions.clear();
      contacts.clear();
      templates.clear();
      turns.clear();
      meters.clear();
    },
  };
}

function createMongoSaasStore(models = {}) {
  const Agents = models.AgentModel || AgentModel;
  const Contacts = models.ContactModel || ContactModel;
  const Templates = models.CallTemplateModel || CallTemplateModel;
  const Turns = models.ConversationTurnModel || ConversationTurnModel;
  const Meters = models.UsageMeterModel || UsageMeterModel;

  function toPlain(doc) {
    if (!doc) return null;
    const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    return {
      ...obj,
      createdAt: obj.createdAt instanceof Date ? obj.createdAt.toISOString() : obj.createdAt,
      updatedAt: obj.updatedAt instanceof Date ? obj.updatedAt.toISOString() : obj.updatedAt,
      consentGrantedAt:
        obj.consentGrantedAt instanceof Date ? obj.consentGrantedAt.toISOString() : obj.consentGrantedAt ?? null,
    };
  }

  function getMeterKey(appId, orgId, periodKey = currentPeriodKey()) {
    return `${appId}:${orgId || 'null'}:${periodKey}`;
  }

  return {
    async listAgents(authContext) {
      const docs = await Agents.find(scopeFilter(authContext)).sort({ updatedAt: -1 }).lean();
      return docs.map(toPlain);
    },
    async getAgent(agentId, authContext) {
      const doc = toPlain(await Agents.findOne({ agentId }).lean());
      if (authContext) assertResourceAccess(authContext, doc, 'agent');
      return doc;
    },
    async createAgent(authContext, data) {
      const created = await Agents.create({
        agentId: `ag_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        personality: data.personality || '',
        speakingStyle: data.speakingStyle || '',
        llmProvider: data.llmProvider || '',
        knowledgeBase: data.knowledgeBase || [],
        extractionSchema: Array.isArray(data.extractionSchema) ? data.extractionSchema : [],
        variables: data.variables || {},
        name: data.name,
        useCase: data.useCase || 'lead_qualification',
        systemPrompt: data.systemPrompt,
        greeting: data.greeting || 'Hello! How can I assist you today?',
        language: data.language || 'en-IN',
        ttsProvider: data.ttsProvider || 'google',
        voiceId: data.voiceId || null,
        modelTier: data.modelTier || null,
        objectives: Array.isArray(data.objectives) ? data.objectives : [],
        maxTurns: Number(data.maxTurns || 12),
        version: 1,
        status: 'active',
      });
      return toPlain(created);
    },
    async agentHistory(agentId, authContext) {
      const agent = await Agents.findOne({ agentId }).select('+revisions').lean();
      assertResourceAccess(authContext, agent, 'agent');
      return (agent.revisions || []).slice().reverse();
    },
    async updateAgent(agentId, authContext, patch, expectedVersion) {
      const existing = toPlain(await Agents.findOne({ agentId }).lean());
      assertResourceAccess(authContext, existing, 'agent');
      if (expectedVersion !== undefined && expectedVersion !== existing.version) config.conflict();
      const safePatch = config.validate({ ...existing, ...patch });
      const updated = await Agents.findOneAndUpdate(
        { agentId, version: existing.version },
        { $set: safePatch, $inc: { version: 1 },
          $push: { revisions: { $each: [config.snapshot(existing)], $slice: -10 } } },
        { new: true },
      ).lean();
      if (!updated) config.conflict();
      return toPlain(updated);
    },
    async deleteAgent(agentId, authContext) {
      const existing = toPlain(await Agents.findOne({ agentId }).lean());
      assertResourceAccess(authContext, existing, 'agent');
      await Agents.deleteOne({ agentId });
      return true;
    },

    async listContacts(authContext) {
      const docs = await Contacts.find(scopeFilter(authContext)).sort({ updatedAt: -1 }).lean();
      return docs.map(toPlain);
    },
    async getContact(contactId, authContext) {
      const doc = toPlain(await Contacts.findOne({ contactId }).lean());
      if (authContext) assertResourceAccess(authContext, doc, 'contact');
      return doc;
    },
    async createContact(authContext, data) {
      const consentStatus = data.consentStatus || 'pending';
      const created = await Contacts.create({
        contactId: `ct_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        name: data.name,
        phone: data.phone,
        email: data.email || null,
        company: data.company || null,
        tags: Array.isArray(data.tags) ? data.tags : [],
        consentStatus,
        optedOut: Boolean(data.optedOut),
        consentGrantedAt: consentStatus === 'granted' ? new Date() : null,
        metadata: data.metadata || {},
      });
      return toPlain(created);
    },
    async updateContact(contactId, authContext, patch) {
      const existing = toPlain(await Contacts.findOne({ contactId }).lean());
      assertResourceAccess(authContext, existing, 'contact');
      const { contactId: _c, appId: _a, orgId: _o, ownerUserId: _ow, ...safePatch } = patch;
      if (safePatch.consentStatus === 'granted' && !existing.consentGrantedAt) {
        safePatch.consentGrantedAt = new Date();
      }
      const updated = await Contacts.findOneAndUpdate({ contactId }, { $set: safePatch }, { new: true }).lean();
      return toPlain(updated);
    },
    async deleteContact(contactId, authContext) {
      const existing = toPlain(await Contacts.findOne({ contactId }).lean());
      assertResourceAccess(authContext, existing, 'contact');
      await Contacts.deleteOne({ contactId });
      return true;
    },

    async listTemplates(authContext) {
      const docs = await Templates.find(scopeFilter(authContext)).sort({ updatedAt: -1 }).lean();
      return docs.map(toPlain);
    },
    async getTemplate(templateId, authContext) {
      const doc = toPlain(await Templates.findOne({ templateId }).lean());
      if (authContext) assertResourceAccess(authContext, doc, 'template');
      return doc;
    },
    async createTemplate(authContext, data) {
      const created = await Templates.create({
        templateId: `tpl_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        title: data.title,
        type: data.type || 'lead_qualification',
        description: data.description || '',
        callContext: data.callContext || '',
        questions: Array.isArray(data.questions) ? data.questions : [],
        desiredOutcome: data.desiredOutcome || '',
        agentId: data.agentId || null,
      });
      return toPlain(created);
    },
    async updateTemplate(templateId, authContext, patch) {
      const existing = toPlain(await Templates.findOne({ templateId }).lean());
      assertResourceAccess(authContext, existing, 'template');
      const { templateId: _t, appId: _a, orgId: _o, ownerUserId: _ow, ...safePatch } = patch;
      const updated = await Templates.findOneAndUpdate({ templateId }, { $set: safePatch }, { new: true }).lean();
      return toPlain(updated);
    },
    async deleteTemplate(templateId, authContext) {
      const existing = toPlain(await Templates.findOne({ templateId }).lean());
      assertResourceAccess(authContext, existing, 'template');
      await Templates.deleteOne({ templateId });
      return true;
    },

    async appendTurn({ voiceSessionId, appId, orgId = null, role, text, intent = null, entities = {}, latencyMs = null }) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const last = await Turns.findOne({ voiceSessionId }).sort({ sequence: -1 }).lean();
        const sequence = last ? last.sequence + 1 : 1;
        try {
          const created = await Turns.create({
            turnId: `trn_${crypto.randomUUID()}`,
            voiceSessionId,
            appId,
            orgId,
            sequence,
            role,
            text,
            intent,
            entities,
            latencyMs,
          });
          return toPlain(created);
        } catch (err) {
          if (err && err.code === 11000 && attempt < 2) {
            continue;
          }
          throw err;
        }
      }
    },
    async getTurns(voiceSessionId) {
      const docs = await Turns.find({ voiceSessionId }).sort({ sequence: 1 }).lean();
      return docs.map(toPlain);
    },

    async checkAndReserveCallQuota(appId, orgId) {
      const cfg = getQuotaConfig();
      const periodKey = currentPeriodKey();
      const scopeKey = getMeterKey(appId, orgId, periodKey);

      await Meters.findOneAndUpdate(
        { scopeKey },
        { $setOnInsert: { scopeKey, appId, orgId: orgId || null, periodKey } },
        { upsert: true, new: true },
      );

      const updated = await Meters.findOneAndUpdate(
        {
          scopeKey,
          activeCallsCount: { $lt: cfg.maxConcurrentCallsPerTenant },
          callsCount: { $lt: cfg.maxMonthlyCallsPerTenant },
          estimatedCostUsd: { $lt: cfg.maxMonthlyCostUsdPerTenant },
        },
        { $inc: { callsCount: 1, activeCallsCount: 1 } },
        { new: true },
      ).lean();

      if (!updated) {
        const cur = await Meters.findOne({ scopeKey }).lean();
        if (cur && cur.activeCallsCount >= cfg.maxConcurrentCallsPerTenant) {
          throw new AuthPolicyError(429, 'concurrency_limit_reached', `Concurrent call limit (${cfg.maxConcurrentCallsPerTenant}) reached`);
        }
        if (cur && cur.estimatedCostUsd >= cfg.maxMonthlyCostUsdPerTenant) {
          throw new AuthPolicyError(429, 'cost_ceiling_exceeded', `Monthly cost ceiling ($${cfg.maxMonthlyCostUsdPerTenant}) exceeded`);
        }
        throw new AuthPolicyError(429, 'quota_exceeded', `Monthly call quota (${cfg.maxMonthlyCallsPerTenant}) exceeded`);
      }

      return { ...toPlain(updated), limits: cfg };
    },
    async releaseCallSlot(appId, orgId, durationSeconds = 0, refund = false) {
      const cfg = getQuotaConfig();
      const scopeKey = getMeterKey(appId, orgId);
      const dur = Math.max(0, Number(durationSeconds || 0));
      const costDelta = (dur / 60) * cfg.estimatedCostPerMinuteUsd;

      const updated = await Meters.findOneAndUpdate(
        { scopeKey },
        {
          $inc: {
            ...(refund ? { callsCount: -1 } : {}),
            activeCallsCount: -1,
            totalDurationSeconds: dur,
            estimatedCostUsd: costDelta,
          },
        },
        { new: true },
      ).lean();

      if (updated && updated.activeCallsCount < 0) {
        await Meters.updateOne({ scopeKey }, { $set: { activeCallsCount: 0 } });
        updated.activeCallsCount = 0;
      }
      return toPlain(updated);
    },
    async recordTtsUsage(appId, orgId, charCount = 0) {
      const cfg = getQuotaConfig();
      const periodKey = currentPeriodKey();
      const scopeKey = getMeterKey(appId, orgId, periodKey);
      const chars = Math.max(0, Number(charCount || 0));
      const costDelta = (chars / 1000) * cfg.estimatedCostPer1kCharsUsd;

      const updated = await Meters.findOneAndUpdate(
        { scopeKey },
        {
          $setOnInsert: { scopeKey, appId, orgId: orgId || null, periodKey },
          $inc: { ttsCharacters: chars, estimatedCostUsd: costDelta },
        },
        { upsert: true, new: true },
      ).lean();
      return toPlain(updated);
    },
    async getUsageSummary(appId, orgId) {
      const periodKey = currentPeriodKey();
      const scopeKey = getMeterKey(appId, orgId, periodKey);
      const doc = (await Meters.findOne({ scopeKey }).lean()) || {
        scopeKey,
        appId,
        orgId: orgId || null,
        periodKey,
        callsCount: 0,
        activeCallsCount: 0,
        totalDurationSeconds: 0,
        ttsCharacters: 0,
        estimatedCostUsd: 0,
      };
      return { ...toPlain(doc), limits: getQuotaConfig() };
    },

    clear() {},
  };
}

function getDefaultSaasStore() {
  if (process.env.MONGODB_URI) {
    return createMongoSaasStore();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory SaaS storage is prohibited.');
  }
  return createMemorySaasStore();
}

const defaultSaasStore = getDefaultSaasStore();

module.exports = {
  getQuotaConfig,
  assertResourceAccess,
  createMemorySaasStore,
  createMongoSaasStore,
  defaultSaasStore,
};

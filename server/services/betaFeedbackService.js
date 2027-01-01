const crypto = require('node:crypto');
const {
  BetaConfigModel,
  BetaInviteCodeModel,
  BetaWaitlistModel,
  FeedbackItemModel,
  ProductAnalyticsEventModel,
} = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { redactMetadata } = require('./rbacService');

const FEEDBACK_CATEGORIES = ['problem', 'feature_request', 'conversation_quality', 'incorrect_transcript', 'incorrect_ai_response'];
const FEEDBACK_PRIORITIES = ['low', 'medium', 'high', 'critical'];
const FEEDBACK_STATUSES = ['open', 'in_review', 'planned', 'resolved', 'closed'];
const ANALYTICS_EVENTS = [
  'registration',
  'onboarding_completed',
  'first_agent_created',
  'provider_connected',
  'first_call_succeeded',
  'first_campaign_created',
  'feature_used',
  'setup_failed',
];

function createMemoryBetaFeedbackStore() {
  const configs = new Map();
  const invites = new Map();
  const waitlist = new Map();
  const feedback = new Map();
  const events = [];

  return {
    async getConfig(appId) {
      if (!configs.has(appId)) {
        configs.set(appId, {
          configKey: `beta:${appId}`,
          appId,
          enrollmentRequired: false,
          waitlistEnabled: false,
          maxUsers: 250,
          maxOrgs: 100,
          defaultTrialDays: 14,
          orgUsageLimits: { maxMonthlyCalls: 500, maxAgents: 10, maxCampaigns: 20 },
          betaFeatures: ['inbound_ivr', 'workflows', 'crm_integrations', 'recordings'],
          suspendedOrgs: [],
          updatedAt: new Date().toISOString(),
        });
      }
      return { ...configs.get(appId) };
    },
    async saveConfig(appId, patch) {
      const cur = await this.getConfig(appId);
      const next = {
        ...cur,
        ...patch,
        orgUsageLimits: { ...(cur.orgUsageLimits || {}), ...(patch.orgUsageLimits || {}) },
        updatedAt: new Date().toISOString(),
      };
      configs.set(appId, next);
      return { ...next };
    },
    async createInvite(doc) {
      const rec = { ...doc, createdAt: new Date().toISOString() };
      invites.set(rec.code, rec);
      return { ...rec };
    },
    async listInvites(appId) {
      return [...invites.values()].filter((i) => i.appId === appId);
    },
    async redeemInvite(appId, code) {
      const rec = invites.get(code);
      if (!rec || rec.appId !== appId || !rec.active) throw new AuthPolicyError(404, 'invalid_invite_code', 'Invite code is invalid or inactive.');
      if (rec.expiresAt && new Date(rec.expiresAt).getTime() <= Date.now()) throw new AuthPolicyError(410, 'invite_expired', 'Invite code has expired.');
      if (rec.usedCount >= rec.maxUses) throw new AuthPolicyError(409, 'invite_exhausted', 'Invite code usage limit reached.');
      rec.usedCount += 1;
      return { ...rec };
    },
    async joinWaitlist(doc) {
      const rec = { ...doc, createdAt: new Date().toISOString() };
      waitlist.set(rec.waitlistId, rec);
      return { ...rec };
    },
    async listWaitlist(appId) {
      return [...waitlist.values()].filter((w) => w.appId === appId);
    },
    async createFeedback(doc) {
      const rec = { ...doc, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      feedback.set(rec.feedbackId, rec);
      return { ...rec };
    },
    async listFeedback(filter = {}) {
      return [...feedback.values()]
        .filter(
          (f) =>
            f.appId === filter.appId &&
            (filter.allOrgs || (f.orgId || null) === (filter.orgId || null)) &&
            (!filter.userId || f.userId === filter.userId) &&
            (!filter.category || f.category === filter.category) &&
            (!filter.status || f.status === filter.status) &&
            (!filter.priority || f.priority === filter.priority),
        )
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    async updateFeedback(appId, feedbackId, patch) {
      const rec = feedback.get(feedbackId);
      if (!rec || rec.appId !== appId) throw new AuthPolicyError(404, 'not_found', 'Feedback item not found.');
      const next = { ...rec, ...patch, updatedAt: new Date().toISOString() };
      feedback.set(feedbackId, next);
      return { ...next };
    },
    async recordEvent(doc) {
      const rec = { ...doc, createdAt: new Date().toISOString() };
      events.unshift(rec);
      return { ...rec };
    },
    async listEvents(appId) {
      return events.filter((e) => e.appId === appId);
    },
    clear() {
      configs.clear();
      invites.clear();
      waitlist.clear();
      feedback.clear();
      events.length = 0;
    },
  };
}

function createMongoBetaFeedbackStore() {
  return {
    async getConfig(appId) {
      return BetaConfigModel.findOneAndUpdate(
        { configKey: `beta:${appId}` },
        { $setOnInsert: { configKey: `beta:${appId}`, appId } },
        { upsert: true, new: true },
      ).lean();
    },
    async saveConfig(appId, patch) {
      const cur = await this.getConfig(appId);
      const { configKey: _ck, appId: _a, _id: _id, orgUsageLimits, ...rest } = patch;
      return BetaConfigModel.findOneAndUpdate(
        { configKey: `beta:${appId}` },
        { $set: { ...rest, orgUsageLimits: { ...(cur.orgUsageLimits || {}), ...(orgUsageLimits || {}) } } },
        { new: true },
      ).lean();
    },
    async createInvite(doc) {
      return (await BetaInviteCodeModel.create(doc)).toObject();
    },
    async listInvites(appId) {
      return BetaInviteCodeModel.find({ appId }).sort({ createdAt: -1 }).lean();
    },
    async redeemInvite(appId, code) {
      const now = new Date();
      const updated = await BetaInviteCodeModel.findOneAndUpdate(
        {
          appId,
          code,
          active: true,
          $expr: { $lt: ['$usedCount', '$maxUses'] },
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
        { $inc: { usedCount: 1 } },
        { new: true },
      ).lean();
      if (!updated) throw new AuthPolicyError(404, 'invalid_invite_code', 'Invite code is invalid, expired, or exhausted.');
      return updated;
    },
    async joinWaitlist(doc) {
      return (await BetaWaitlistModel.create(doc)).toObject();
    },
    async listWaitlist(appId) {
      return BetaWaitlistModel.find({ appId }).sort({ createdAt: -1 }).lean();
    },
    async createFeedback(doc) {
      return (await FeedbackItemModel.create(doc)).toObject();
    },
    async listFeedback(filter = {}) {
      const q = { appId: filter.appId };
      if (!filter.allOrgs) q.orgId = filter.orgId || null;
      if (filter.userId) q.userId = filter.userId;
      if (filter.category) q.category = filter.category;
      if (filter.status) q.status = filter.status;
      if (filter.priority) q.priority = filter.priority;
      return FeedbackItemModel.find(q).sort({ createdAt: -1 }).limit(200).lean();
    },
    async updateFeedback(appId, feedbackId, patch) {
      const updated = await FeedbackItemModel.findOneAndUpdate({ appId, feedbackId }, { $set: patch }, { new: true }).lean();
      if (!updated) throw new AuthPolicyError(404, 'not_found', 'Feedback item not found.');
      return updated;
    },
    async recordEvent(doc) {
      return (await ProductAnalyticsEventModel.create(doc)).toObject();
    },
    async summarizeEvents(appId) {
      const rows = await ProductAnalyticsEventModel.aggregate([
        { $match: { appId } },
        {
          $facet: {
            byType: [{ $group: { _id: '$eventType', count: { $sum: 1 } } }],
            orgs: [{ $match: { orgId: { $ne: null } } }, { $group: { _id: '$orgId' } }, { $count: 'count' }],
            features: [{ $match: { eventType: 'feature_used', feature: { $ne: null } } }, { $group: { _id: '$feature', count: { $sum: 1 } } }],
            failedStages: [{ $match: { eventType: 'setup_failed', stage: { $ne: null } } }, { $group: { _id: '$stage', count: { $sum: 1 } } }],
            total: [{ $count: 'count' }],
          },
        },
      ]);
      const f = rows[0] || {};
      const mapOf = (arr) => Object.fromEntries((arr || []).map((r) => [r._id, r.count]));
      const counts = mapOf(f.byType);
      return {
        totalEvents: f.total?.[0]?.count || 0,
        activeOrganizations: f.orgs?.[0]?.count || 0,
        funnel: {
          registrations: counts.registration || 0,
          onboardingCompleted: counts.onboarding_completed || 0,
          firstAgentCreated: counts.first_agent_created || 0,
          providerConnected: counts.provider_connected || 0,
          firstCallSucceeded: counts.first_call_succeeded || 0,
          firstCampaignCreated: counts.first_campaign_created || 0,
        },
        featureAdoption: mapOf(f.features),
        failedSetupStages: mapOf(f.failedStages),
      };
    },
    async listEvents(appId) {
      return ProductAnalyticsEventModel.find({ appId }).sort({ createdAt: -1 }).limit(1000).lean();
    },
  };
}

function createBetaFeedbackService(deps = {}) {
  const store = deps.store || (process.env.MONGODB_URI ? createMongoBetaFeedbackStore() : createMemoryBetaFeedbackStore());

  async function submitFeedback(authContext, body = {}) {
    const category = FEEDBACK_CATEGORIES.includes(body.category) ? body.category : null;
    if (!category) throw new AuthPolicyError(400, 'invalid_category', `category must be one of: ${FEEDBACK_CATEGORIES.join(', ')}`);
    const title = String(body.title || '').trim().slice(0, 140);
    if (!title) throw new AuthPolicyError(400, 'missing_title', 'Feedback title is required.');

    const consentToShareContext = body.consentToShareContext === true;
    // Privacy guard: NEVER include voiceSessionId unless user explicitly consented
    const safeSessionId = consentToShareContext && typeof body.voiceSessionId === 'string'
      ? body.voiceSessionId.trim().slice(0, 80)
      : null;

    let screenshotDataUrl = null;
    if (typeof body.screenshotDataUrl === 'string' && body.screenshotDataUrl.startsWith('data:image/')) {
      if (body.screenshotDataUrl.length > 260000) {
        throw new AuthPolicyError(400, 'screenshot_too_large', 'Optional screenshot must be under 250 KB.');
      }
      screenshotDataUrl = body.screenshotDataUrl;
    }

    return store.createFeedback({
      feedbackId: `fb_${crypto.randomUUID()}`,
      appId: authContext.appId,
      orgId: authContext.orgId || null,
      userId: authContext.userId || 'anonymous',
      category,
      priority: FEEDBACK_PRIORITIES.includes(body.priority) ? body.priority : 'medium',
      status: 'open',
      title,
      description: String(body.description || '').trim().slice(0, 2000),
      rating: Number.isInteger(body.rating) && body.rating >= 1 && body.rating <= 5 ? body.rating : null,
      consentToShareContext,
      voiceSessionId: safeSessionId,
      pagePath: typeof body.pagePath === 'string' ? body.pagePath.slice(0, 120) : null,
      screenshotDataUrl,
    });
  }

  async function recordProductEvent(authContext, body = {}) {
    const eventType = ANALYTICS_EVENTS.includes(body.eventType) ? body.eventType : null;
    if (!eventType) throw new AuthPolicyError(400, 'invalid_event_type', `Unsupported product analytics event: ${body.eventType}`);
    return store.recordEvent({
      eventId: `pev_${crypto.randomUUID()}`,
      appId: authContext.appId,
      orgId: authContext.orgId || null,
      eventType,
      feature: typeof body.feature === 'string' ? body.feature.slice(0, 60) : null,
      stage: typeof body.stage === 'string' ? body.stage.slice(0, 60) : null,
      metadata: redactMetadata(body.metadata && typeof body.metadata === 'object' ? body.metadata : {}),
    });
  }

  async function getProductAnalyticsSummary(appId) {
    if (typeof store.summarizeEvents === 'function') {
      return store.summarizeEvents(appId);
    }
    const events = await store.listEvents(appId);
    const counts = {};
    const activeOrgs = new Set();
    const featureAdoption = {};
    const failedStages = {};

    for (const e of events) {
      counts[e.eventType] = (counts[e.eventType] || 0) + 1;
      if (e.orgId) activeOrgs.add(e.orgId);
      if (e.eventType === 'feature_used' && e.feature) {
        featureAdoption[e.feature] = (featureAdoption[e.feature] || 0) + 1;
      }
      if (e.eventType === 'setup_failed' && e.stage) {
        failedStages[e.stage] = (failedStages[e.stage] || 0) + 1;
      }
    }

    return {
      totalEvents: events.length,
      activeOrganizations: activeOrgs.size,
      funnel: {
        registrations: counts.registration || 0,
        onboardingCompleted: counts.onboarding_completed || 0,
        firstAgentCreated: counts.first_agent_created || 0,
        providerConnected: counts.provider_connected || 0,
        firstCallSucceeded: counts.first_call_succeeded || 0,
        firstCampaignCreated: counts.first_campaign_created || 0,
      },
      featureAdoption,
      failedSetupStages: failedStages,
    };
  }

  return {
    store,
    FEEDBACK_CATEGORIES,
    FEEDBACK_PRIORITIES,
    FEEDBACK_STATUSES,
    ANALYTICS_EVENTS,
    submitFeedback,
    recordProductEvent,
    getProductAnalyticsSummary,
    async assertBetaOrgAllowed(authContext) {
      if (!authContext?.orgId || authContext.isAdmin) return;
      const cfg = await store.getConfig(authContext.appId);
      if (Array.isArray(cfg.suspendedOrgs) && cfg.suspendedOrgs.includes(authContext.orgId)) {
        throw new AuthPolicyError(403, 'org_beta_suspended', 'This organization is currently suspended from beta access.');
      }
    },
    async getConfig(appId) {
      return store.getConfig(appId);
    },
    async updateConfig(appId, patch = {}) {
      const safe = {};
      if (typeof patch.enrollmentRequired === 'boolean') safe.enrollmentRequired = patch.enrollmentRequired;
      if (typeof patch.waitlistEnabled === 'boolean') safe.waitlistEnabled = patch.waitlistEnabled;
      if (Number.isInteger(patch.maxUsers) && patch.maxUsers >= 1) safe.maxUsers = patch.maxUsers;
      if (Number.isInteger(patch.maxOrgs) && patch.maxOrgs >= 1) safe.maxOrgs = patch.maxOrgs;
      if (Number.isInteger(patch.defaultTrialDays) && patch.defaultTrialDays >= 0) safe.defaultTrialDays = patch.defaultTrialDays;
      if (patch.orgUsageLimits && typeof patch.orgUsageLimits === 'object') safe.orgUsageLimits = patch.orgUsageLimits;
      if (Array.isArray(patch.betaFeatures)) safe.betaFeatures = patch.betaFeatures.map(String);
      if (Array.isArray(patch.suspendedOrgs)) safe.suspendedOrgs = patch.suspendedOrgs.map(String);
      return store.saveConfig(appId, safe);
    },
    async createInviteCode(authContext, body = {}) {
      const code = String(body.code || `TELEAI-${crypto.randomBytes(4).toString('hex').toUpperCase()}`).trim().toUpperCase().slice(0, 32);
      return store.createInvite({
        code,
        appId: authContext.appId,
        maxUses: Math.max(1, Math.min(1000, Number(body.maxUses || 10))),
        usedCount: 0,
        active: true,
        expiresAt: body.expiresInDays ? new Date(Date.now() + Number(body.expiresInDays) * 86400 * 1000) : null,
        createdBy: authContext.userId || 'admin',
      });
    },
    async listInviteCodes(appId) {
      return store.listInvites(appId);
    },
    async redeemInviteCode(appId, code) {
      return store.redeemInvite(appId, String(code || '').trim().toUpperCase());
    },
    async joinWaitlist(appId, body = {}) {
      const email = String(body.email || '').trim().toLowerCase();
      if (!email.includes('@')) throw new AuthPolicyError(400, 'invalid_email', 'Valid email is required.');
      return store.joinWaitlist({
        waitlistId: `wl_${crypto.randomUUID()}`,
        appId,
        email,
        companyName: String(body.companyName || '').trim().slice(0, 100),
        useCase: String(body.useCase || '').trim().slice(0, 100),
        status: 'pending',
      });
    },
    async listWaitlist(appId) {
      return store.listWaitlist(appId);
    },
    async listFeedback(filter) {
      return store.listFeedback(filter);
    },
    async updateFeedbackAdmin(appId, feedbackId, body = {}) {
      const patch = {};
      if (FEEDBACK_STATUSES.includes(body.status)) patch.status = body.status;
      if (FEEDBACK_PRIORITIES.includes(body.priority)) patch.priority = body.priority;
      if (typeof body.adminNotes === 'string') patch.adminNotes = body.adminNotes.trim().slice(0, 1000);
      return store.updateFeedback(appId, feedbackId, patch);
    },
  };
}

module.exports = {
  FEEDBACK_CATEGORIES,
  FEEDBACK_PRIORITIES,
  FEEDBACK_STATUSES,
  ANALYTICS_EVENTS,
  createMemoryBetaFeedbackStore,
  createMongoBetaFeedbackStore,
  createBetaFeedbackService,
};

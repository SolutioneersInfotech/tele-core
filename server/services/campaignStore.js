const crypto = require('node:crypto');
const {
  CampaignModel,
  CampaignRecipientModel,
  CampaignAttemptModel,
  SuppressionEntryModel,
} = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { assertResourceAccess, getQuotaConfig } = require('./saasStore');

const TERMINAL_RECIPIENT_STATUSES = new Set([
  'completed',
  'failed',
  'skipped',
  'opted_out',
  'cancelled',
]);

function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isWithinCallingWindow(schedule, now = new Date()) {
  const tz = isValidTimeZone(schedule?.timezone) ? schedule.timezone : 'Asia/Kolkata';
  if (schedule?.startAt && new Date(schedule.startAt).getTime() > now.getTime()) {
    return { allowed: false, reason: 'before_start_time' };
  }
  if (schedule?.endAt && new Date(schedule.endAt).getTime() < now.getTime()) {
    return { allowed: false, reason: 'past_end_time' };
  }
  const windows = Array.isArray(schedule?.callingWindows) ? schedule.callingWindows : [];
  if (windows.length === 0) {
    return { allowed: true, reason: null };
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const weekdayPart = parts.find((p) => p.type === 'weekday')?.value;
  const hourPart = Number(parts.find((p) => p.type === 'hour')?.value || 0);
  const minutePart = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  const dayNum = weekdayMap[weekdayPart] ?? now.getUTCDay();
  const currentMinutes = (hourPart === 24 ? 0 : hourPart) * 60 + minutePart;

  for (const w of windows) {
    const days = Array.isArray(w.days) ? w.days.map(Number) : [0, 1, 2, 3, 4, 5, 6];
    if (!days.includes(dayNum)) continue;
    const [sh, sm] = String(w.startTime || '09:00').split(':').map(Number);
    const [eh, em] = String(w.endTime || '18:00').split(':').map(Number);
    const startMin = (Number.isFinite(sh) ? sh : 9) * 60 + (Number.isFinite(sm) ? sm : 0);
    const endMin = (Number.isFinite(eh) ? eh : 18) * 60 + (Number.isFinite(em) ? em : 0);
    if (currentMinutes >= startMin && currentMinutes <= endMin) {
      return { allowed: true, reason: null };
    }
  }
  return { allowed: false, reason: 'outside_calling_window' };
}

function estimateCampaignCost({ eligibleRecipients = 0, avgMinutesPerCall = 2, maxCallDurationSeconds = 300, dryRun = false }) {
  const quota = getQuotaConfig();
  const ratePerMinuteUsd = quota.estimatedCostPerMinuteUsd || 0.03;
  const effectiveMinutes = Math.min(avgMinutesPerCall, Math.max(0.5, maxCallDurationSeconds / 60));
  const estimatedMinutes = Number((eligibleRecipients * effectiveMinutes).toFixed(2));
  const estimatedCostUsd = dryRun ? 0 : Number((estimatedMinutes * ratePerMinuteUsd).toFixed(4));
  return {
    currency: 'USD',
    eligibleRecipients,
    estimatedMinutes,
    ratePerMinuteUsd,
    estimatedCostUsd,
    dryRun: Boolean(dryRun),
  };
}

function computeMetricsFromRecipients(recipients) {
  const m = {
    totalRecipients: recipients.length,
    pending: 0,
    queued: 0,
    calling: 0,
    retryScheduled: 0,
    ambiguous: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    optedOut: 0,
    cancelled: 0,
    connected: 0,
    totalDurationSeconds: 0,
    estimatedSpendUsd: 0,
    actualSpendUsd: 0,
  };
  for (const r of recipients) {
    if (r.status === 'pending') m.pending++;
    else if (r.status === 'queued') m.queued++;
    else if (r.status === 'calling') m.calling++;
    else if (r.status === 'retry_scheduled') m.retryScheduled++;
    else if (r.status === 'ambiguous') m.ambiguous++;
    else if (r.status === 'completed') m.completed++;
    else if (r.status === 'failed') m.failed++;
    else if (r.status === 'skipped') m.skipped++;
    else if (r.status === 'opted_out') m.optedOut++;
    else if (r.status === 'cancelled') m.cancelled++;

    if (r.lastCallStatus === 'completed' || r.lastCallStatus === 'in-progress' || r.durationSeconds > 0) {
      m.connected++;
    }
    m.totalDurationSeconds += Number(r.durationSeconds || 0);
    m.estimatedSpendUsd += Number(r.estimatedCostUsd || 0);
    if (r.actualCostUsd != null && Number.isFinite(Number(r.actualCostUsd))) {
      m.actualSpendUsd += Number(r.actualCostUsd);
    }
  }
  m.estimatedSpendUsd = Number(m.estimatedSpendUsd.toFixed(6));
  m.actualSpendUsd = Number(m.actualSpendUsd.toFixed(6));
  return m;
}

function toIso(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

function normalizeCampaign(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    ...o,
    schedule: {
      timezone: o.schedule?.timezone || 'Asia/Kolkata',
      startAt: toIso(o.schedule?.startAt),
      endAt: toIso(o.schedule?.endAt),
      callingWindows: Array.isArray(o.schedule?.callingWindows) ? o.schedule.callingWindows : [],
    },
    startedAt: toIso(o.startedAt),
    pausedAt: toIso(o.pausedAt),
    completedAt: toIso(o.completedAt),
    cancelledAt: toIso(o.cancelledAt),
    createdAt: toIso(o.createdAt),
    updatedAt: toIso(o.updatedAt),
  };
}

function normalizeRecipient(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    ...o,
    nextAttemptAt: toIso(o.nextAttemptAt),
    leaseExpiresAt: toIso(o.leaseExpiresAt),
    heartbeatAt: toIso(o.heartbeatAt),
    claimedAt: toIso(o.claimedAt),
    createdAt: toIso(o.createdAt),
    updatedAt: toIso(o.updatedAt),
  };
}

function normalizeAttempt(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    ...o,
    startedAt: toIso(o.startedAt),
    endedAt: toIso(o.endedAt),
    reconciledAt: toIso(o.reconciledAt),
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

function createMemoryCampaignStore() {
  const campaigns = new Map();
  const recipients = new Map(); // recipientId -> recipient
  const attempts = new Map(); // attemptId -> attempt
  const suppressions = new Map(); // `${appId}:${orgId || 'null'}:${phone}` -> entry

  function campaignRecipients(campaignId) {
    return Array.from(recipients.values()).filter((r) => r.campaignId === campaignId);
  }

  return {
    async listCampaigns(authContext, { status, search, limit = 25, offset = 0 } = {}) {
      const f = scopeFilter(authContext);
      const q = String(search || '').trim().toLowerCase();
      const matched = Array.from(campaigns.values())
        .filter((c) => {
          if (c.appId !== f.appId || (c.orgId || null) !== f.orgId) return false;
          if (f.ownerUserId && c.ownerUserId !== f.ownerUserId) return false;
          if (status && c.status !== status) return false;
          if (q && !c.name.toLowerCase().includes(q) && !(c.description || '').toLowerCase().includes(q)) return false;
          return true;
        })
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

      return {
        items: matched.slice(offset, offset + limit),
        total: matched.length,
        limit,
        offset,
      };
    },

    async getCampaign(campaignId, authContext = null) {
      const doc = campaigns.get(campaignId) || null;
      if (authContext) assertResourceAccess(authContext, doc, 'campaign');
      return doc ? { ...doc } : null;
    },

    async createCampaign(authContext, data, initialRecipients = []) {
      const now = new Date().toISOString();
      const campaignId = `cmp_${crypto.randomUUID()}`;
      const maxRetries = Math.max(0, Math.min(Number(data.retryPolicy?.maxRetries ?? 1), 5));
      const added = [];
      const seenPhones = new Set();

      for (const r of initialRecipients) {
        if (!r.phone || seenPhones.has(r.phone)) continue;
        seenPhones.add(r.phone);
        const rec = {
          recipientId: `rcp_${crypto.randomUUID()}`,
          campaignId,
          appId: authContext.appId,
          orgId: authContext.orgId || null,
          contactId: r.contactId || null,
          name: r.name || 'Contact',
          phone: r.phone,
          email: r.email || null,
          company: r.company || null,
          tags: Array.isArray(r.tags) ? r.tags : [],
          variables: r.variables && typeof r.variables === 'object' ? r.variables : {},
          consentGranted: Boolean(r.consentGranted),
          status: r.status || 'pending',
          skipReason: r.skipReason || null,
          lastError: null,
          attemptsCount: 0,
          maxRetries,
          nextAttemptAt: null,
          lastSessionId: null,
          lastProviderCallSid: null,
          lastCallStatus: null,
          outcome: null,
          durationSeconds: 0,
          estimatedCostUsd: 0,
          actualCostUsd: null,
          currency: 'USD',
          leaseOwner: null,
          leaseExpiresAt: null,
          heartbeatAt: null,
          claimedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        recipients.set(rec.recipientId, rec);
        added.push(rec);
      }

      const metrics = computeMetricsFromRecipients(added);
      const campaign = {
        campaignId,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        createdByClientId: authContext.clientId || 'tele-core-web',
        name: data.name,
        description: data.description || '',
        status: data.status || 'draft',
        dryRun: Boolean(data.dryRun),
        agentId: data.agentId || null,
        agentVersion: data.agentVersion || null,
        agentSnapshot: data.agentSnapshot || null,
        templateId: data.templateId || null,
        templateSnapshot: data.templateSnapshot || null,
        providerRef: data.providerRef ?? null,
        providerType: data.providerType || null,
        contactGroup: data.contactGroup || null,
        tags: Array.isArray(data.tags) ? data.tags : [],
        variables: data.variables && typeof data.variables === 'object' ? data.variables : {},
        schedule: {
          timezone: data.schedule?.timezone || 'Asia/Kolkata',
          startAt: data.schedule?.startAt ? new Date(data.schedule.startAt).toISOString() : null,
          endAt: data.schedule?.endAt ? new Date(data.schedule.endAt).toISOString() : null,
          callingWindows: Array.isArray(data.schedule?.callingWindows) ? data.schedule.callingWindows : [],
        },
        limits: {
          maxConcurrentCalls: Math.max(1, Math.min(Number(data.limits?.maxConcurrentCalls ?? 2), 25)),
          dailySpendLimitUsd: Math.max(0, Number(data.limits?.dailySpendLimitUsd ?? 25)),
          campaignSpendLimitUsd: Math.max(0, Number(data.limits?.campaignSpendLimitUsd ?? 50)),
          maxCallDurationSeconds: Math.max(30, Math.min(Number(data.limits?.maxCallDurationSeconds ?? 300), 1800)),
        },
        retryPolicy: {
          maxRetries,
          retryDelaySeconds: Math.max(30, Number(data.retryPolicy?.retryDelaySeconds ?? 300)),
          retryOn: Array.isArray(data.retryPolicy?.retryOn)
            ? data.retryPolicy.retryOn.filter((s) => ['busy', 'no-answer', 'failed'].includes(s))
            : ['busy', 'no-answer', 'failed'],
        },
        estimatedCost: data.estimatedCost || estimateCampaignCost({
          eligibleRecipients: added.filter((r) => r.status === 'pending' || r.status === 'queued').length,
          maxCallDurationSeconds: Number(data.limits?.maxCallDurationSeconds ?? 300),
          dryRun: Boolean(data.dryRun),
        }),
        metrics,
        startedAt: null,
        pausedAt: null,
        completedAt: null,
        cancelledAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      campaigns.set(campaignId, campaign);
      return { ...campaign };
    },

    async updateCampaign(campaignId, authContext, patch) {
      const existing = campaigns.get(campaignId) || null;
      if (authContext) assertResourceAccess(authContext, existing, 'campaign');
      if (!existing) return null;
      const updated = {
        ...existing,
        ...patch,
        campaignId: existing.campaignId,
        appId: existing.appId,
        orgId: existing.orgId,
        ownerUserId: existing.ownerUserId,
        updatedAt: new Date().toISOString(),
      };
      campaigns.set(campaignId, updated);
      return { ...updated };
    },

    async deleteCampaign(campaignId, authContext) {
      const existing = campaigns.get(campaignId) || null;
      assertResourceAccess(authContext, existing, 'campaign');
      campaigns.delete(campaignId);
      for (const [id, r] of recipients.entries()) {
        if (r.campaignId === campaignId) recipients.delete(id);
      }
      for (const [id, a] of attempts.entries()) {
        if (a.campaignId === campaignId) attempts.delete(id);
      }
      return true;
    },

    async listRecipients(campaignId, { status, search, limit = 50, offset = 0 } = {}) {
      const q = String(search || '').trim().toLowerCase();
      const matched = campaignRecipients(campaignId)
        .filter((r) => {
          if (status && r.status !== status) return false;
          if (q && !r.name.toLowerCase().includes(q) && !r.phone.toLowerCase().includes(q)) return false;
          return true;
        })
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      return {
        items: matched.slice(offset, offset + limit),
        total: matched.length,
        limit,
        offset,
      };
    },

    async getRecipient(recipientId) {
      return recipients.get(recipientId) || null;
    },

    async updateRecipient(recipientId, patch) {
      const existing = recipients.get(recipientId);
      if (!existing) return null;
      Object.assign(existing, patch, { updatedAt: new Date().toISOString() });
      return { ...existing };
    },

    async enqueuePendingRecipients(campaignId) {
      const now = new Date().toISOString();
      let count = 0;
      for (const r of recipients.values()) {
        if (r.campaignId === campaignId && r.status === 'pending') {
          r.status = 'queued';
          r.nextAttemptAt = now;
          r.updatedAt = now;
          count++;
        }
      }
      return count;
    },

    async cancelRemainingRecipients(campaignId) {
      const now = new Date().toISOString();
      let count = 0;
      for (const r of recipients.values()) {
        if (r.campaignId === campaignId && ['pending', 'queued', 'retry_scheduled'].includes(r.status)) {
          r.status = 'cancelled';
          r.leaseOwner = null;
          r.leaseExpiresAt = null;
          r.updatedAt = now;
          count++;
        }
      }
      return count;
    },

    async refreshCampaignMetrics(campaignId) {
      const camp = campaigns.get(campaignId);
      if (!camp) return null;
      const list = campaignRecipients(campaignId);
      camp.metrics = computeMetricsFromRecipients(list);
      camp.updatedAt = new Date().toISOString();
      return { ...camp };
    },

    async findDueScheduledCampaigns(now = new Date()) {
      return Array.from(campaigns.values()).filter(
        (c) => c.status === 'scheduled' && (!c.schedule?.startAt || new Date(c.schedule.startAt) <= now),
      );
    },

    async listRunningCampaigns() {
      return Array.from(campaigns.values()).filter((c) => c.status === 'running');
    },

    async countActiveCampaignCalls(campaignId) {
      return campaignRecipients(campaignId).filter((r) => r.status === 'calling').length;
    },

    async reserveCampaignConcurrency(campaignId, maxConcurrent) {
      const c = campaigns.get(campaignId);
      if (!c || c.status !== 'running') return false;
      const cur = Number(c.activeCallsCount || 0);
      if (cur >= maxConcurrent) return false;
      c.activeCallsCount = cur + 1;
      return true;
    },

    async releaseCampaignConcurrency(campaignId) {
      const c = campaigns.get(campaignId);
      if (!c) return;
      c.activeCallsCount = Math.max(0, Number(c.activeCallsCount || 0) - 1);
    },

    async syncCampaignConcurrency(campaignId) {
      const c = campaigns.get(campaignId);
      if (!c) return;
      const inFlight = campaignRecipients(campaignId).filter((r) => r.status === 'calling' || r.status === 'ambiguous').length;
      c.activeCallsCount = inFlight;
    },

    async getDailySpendUsd(appId, orgId, now = new Date()) {
      const dayPrefix = now.toISOString().slice(0, 10);
      let sum = 0;
      for (const a of attempts.values()) {
        if (a.appId === appId && (a.orgId || null) === (orgId || null) && String(a.startedAt || '').startsWith(dayPrefix)) {
          sum += Number(a.actualCostUsd ?? a.estimatedCostUsd ?? 0);
        }
      }
      return Number(sum.toFixed(6));
    },

    async claimNextRecipient(campaignId, workerId, leaseMs = 60000, now = new Date()) {
      const nowMs = now.getTime();
      for (const r of recipients.values()) {
        if (r.campaignId !== campaignId) continue;
        if (!['queued', 'retry_scheduled'].includes(r.status)) continue;
        if (r.nextAttemptAt && new Date(r.nextAttemptAt).getTime() > nowMs) continue;
        if (r.leaseExpiresAt && new Date(r.leaseExpiresAt).getTime() > nowMs) continue;
        r.status = 'calling';
        r.leaseOwner = workerId;
        r.leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
        r.heartbeatAt = now.toISOString();
        r.claimedAt = now.toISOString();
        r.attemptsCount = Number(r.attemptsCount || 0) + 1;
        r.updatedAt = now.toISOString();
        return { ...r };
      }
      return null;
    },

    async renewLease(recipientId, workerId, leaseMs = 60000, now = new Date()) {
      const r = recipients.get(recipientId);
      if (!r || r.leaseOwner !== workerId) return null;
      r.leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
      r.heartbeatAt = now.toISOString();
      r.updatedAt = now.toISOString();
      return { ...r };
    },

    async reclaimExpiredLeases(now = new Date()) {
      const nowMs = now.getTime();
      const reclaimed = [];
      for (const r of recipients.values()) {
        if (r.status === 'calling' && r.leaseExpiresAt && new Date(r.leaseExpiresAt).getTime() <= nowMs) {
          // Never auto-retry if provider submission state is uncertain — mark ambiguous for reconciliation
          r.status = 'ambiguous';
          r.lastError = 'Worker lease expired during call dispatch; reconciliation required before retry';
          r.leaseOwner = null;
          r.leaseExpiresAt = null;
          r.updatedAt = now.toISOString();
          reclaimed.push({ ...r });
        }
      }
      return reclaimed;
    },

    async createAttempt(data) {
      const now = new Date().toISOString();
      const attempt = {
        attemptId: `att_${crypto.randomUUID()}`,
        campaignId: data.campaignId,
        recipientId: data.recipientId,
        appId: data.appId,
        orgId: data.orgId || null,
        attemptNumber: data.attemptNumber || 1,
        status: data.status || 'claiming',
        voiceSessionId: data.voiceSessionId || null,
        providerCallSid: data.providerCallSid || null,
        carrier: data.carrier || null,
        dryRun: Boolean(data.dryRun),
        errorCode: data.errorCode || null,
        errorMessage: data.errorMessage || null,
        reconciled: Boolean(data.reconciled),
        reconciledAt: data.reconciledAt || null,
        durationSeconds: Number(data.durationSeconds || 0),
        estimatedCostUsd: Number(data.estimatedCostUsd || 0),
        actualCostUsd: data.actualCostUsd ?? null,
        currency: data.currency || 'USD',
        startedAt: now,
        endedAt: data.endedAt || null,
        createdAt: now,
        updatedAt: now,
      };
      attempts.set(attempt.attemptId, attempt);
      return { ...attempt };
    },

    async updateAttempt(attemptId, patch) {
      const existing = attempts.get(attemptId);
      if (!existing) return null;
      Object.assign(existing, patch, { updatedAt: new Date().toISOString() });
      return { ...existing };
    },

    async findAttemptBySessionId(voiceSessionId) {
      for (const a of attempts.values()) {
        if (a.voiceSessionId === voiceSessionId) return { ...a };
      }
      return null;
    },

    async listAttempts(campaignId, recipientId = null) {
      return Array.from(attempts.values())
        .filter((a) => a.campaignId === campaignId && (!recipientId || a.recipientId === recipientId))
        .sort((a, b) => a.attemptNumber - b.attemptNumber);
    },

    // --- Suppression list ---
    async listSuppressions(appId, orgId) {
      return Array.from(suppressions.values())
        .filter((s) => s.appId === appId && (s.orgId || null) === (orgId || null))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    },

    async isSuppressed(appId, orgId, phone) {
      return suppressions.has(`${appId}:${orgId || 'null'}:${phone}`);
    },

    async addSuppression({ appId, orgId = null, phone, reason = 'Do not call', source = 'manual', createdByUserId = null }) {
      const key = `${appId}:${orgId || 'null'}:${phone}`;
      if (suppressions.has(key)) return suppressions.get(key);
      const now = new Date().toISOString();
      const entry = {
        suppressionId: `sup_${crypto.randomUUID()}`,
        appId,
        orgId: orgId || null,
        phone,
        reason,
        source,
        createdByUserId,
        createdAt: now,
        updatedAt: now,
      };
      suppressions.set(key, entry);
      return entry;
    },

    async removeSuppression(suppressionId, appId, orgId) {
      for (const [key, entry] of suppressions.entries()) {
        if (entry.suppressionId === suppressionId && entry.appId === appId && (entry.orgId || null) === (orgId || null)) {
          suppressions.delete(key);
          return true;
        }
      }
      return false;
    },

    clear() {
      campaigns.clear();
      recipients.clear();
      attempts.clear();
      suppressions.clear();
    },
  };
}

function createMongoCampaignStore(models = {}) {
  const Campaigns = models.CampaignModel || CampaignModel;
  const Recipients = models.CampaignRecipientModel || CampaignRecipientModel;
  const Attempts = models.CampaignAttemptModel || CampaignAttemptModel;
  const Suppressions = models.SuppressionEntryModel || SuppressionEntryModel;

  return {
    async listCampaigns(authContext, { status, search, limit = 25, offset = 0 } = {}) {
      const query = scopeFilter(authContext);
      if (status) query.status = status;
      if (search && String(search).trim()) {
        const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        query.$or = [
          { name: { $regex: escaped, $options: 'i' } },
          { description: { $regex: escaped, $options: 'i' } },
        ];
      }
      const [docs, total] = await Promise.all([
        Campaigns.find(query).sort({ createdAt: -1 }).skip(offset).limit(limit).lean(),
        Campaigns.countDocuments(query),
      ]);
      return { items: docs.map(normalizeCampaign), total, limit, offset };
    },

    async getCampaign(campaignId, authContext = null) {
      const doc = normalizeCampaign(await Campaigns.findOne({ campaignId }).lean());
      if (authContext) assertResourceAccess(authContext, doc, 'campaign');
      return doc;
    },

    async createCampaign(authContext, data, initialRecipients = []) {
      const campaignId = `cmp_${crypto.randomUUID()}`;
      const maxRetries = Math.max(0, Math.min(Number(data.retryPolicy?.maxRetries ?? 1), 5));
      const seenPhones = new Set();
      const recipientDocs = [];

      for (const r of initialRecipients) {
        if (!r.phone || seenPhones.has(r.phone)) continue;
        seenPhones.add(r.phone);
        recipientDocs.push({
          recipientId: `rcp_${crypto.randomUUID()}`,
          campaignId,
          appId: authContext.appId,
          orgId: authContext.orgId || null,
          contactId: r.contactId || null,
          name: r.name || 'Contact',
          phone: r.phone,
          email: r.email || null,
          company: r.company || null,
          tags: Array.isArray(r.tags) ? r.tags : [],
          variables: r.variables && typeof r.variables === 'object' ? r.variables : {},
          consentGranted: Boolean(r.consentGranted),
          status: r.status || 'pending',
          skipReason: r.skipReason || null,
          maxRetries,
        });
      }

      if (recipientDocs.length > 0) {
        await Recipients.insertMany(recipientDocs, { ordered: false });
      }

      const metrics = computeMetricsFromRecipients(recipientDocs);
      const created = await Campaigns.create({
        campaignId,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        createdByClientId: authContext.clientId || 'tele-core-web',
        name: data.name,
        description: data.description || '',
        status: data.status || 'draft',
        dryRun: Boolean(data.dryRun),
        agentId: data.agentId || null,
        agentVersion: data.agentVersion || null,
        agentSnapshot: data.agentSnapshot || null,
        templateId: data.templateId || null,
        templateSnapshot: data.templateSnapshot || null,
        providerRef: data.providerRef ?? null,
        providerType: data.providerType || null,
        contactGroup: data.contactGroup || null,
        tags: Array.isArray(data.tags) ? data.tags : [],
        variables: data.variables && typeof data.variables === 'object' ? data.variables : {},
        schedule: {
          timezone: data.schedule?.timezone || 'Asia/Kolkata',
          startAt: data.schedule?.startAt ? new Date(data.schedule.startAt) : null,
          endAt: data.schedule?.endAt ? new Date(data.schedule.endAt) : null,
          callingWindows: Array.isArray(data.schedule?.callingWindows) ? data.schedule.callingWindows : [],
        },
        limits: {
          maxConcurrentCalls: Math.max(1, Math.min(Number(data.limits?.maxConcurrentCalls ?? 2), 25)),
          dailySpendLimitUsd: Math.max(0, Number(data.limits?.dailySpendLimitUsd ?? 25)),
          campaignSpendLimitUsd: Math.max(0, Number(data.limits?.campaignSpendLimitUsd ?? 50)),
          maxCallDurationSeconds: Math.max(30, Math.min(Number(data.limits?.maxCallDurationSeconds ?? 300), 1800)),
        },
        retryPolicy: {
          maxRetries,
          retryDelaySeconds: Math.max(30, Number(data.retryPolicy?.retryDelaySeconds ?? 300)),
          retryOn: Array.isArray(data.retryPolicy?.retryOn)
            ? data.retryPolicy.retryOn.filter((s) => ['busy', 'no-answer', 'failed'].includes(s))
            : ['busy', 'no-answer', 'failed'],
        },
        estimatedCost: data.estimatedCost || estimateCampaignCost({
          eligibleRecipients: recipientDocs.filter((r) => r.status === 'pending' || r.status === 'queued').length,
          maxCallDurationSeconds: Number(data.limits?.maxCallDurationSeconds ?? 300),
          dryRun: Boolean(data.dryRun),
        }),
        metrics,
      });

      return normalizeCampaign(created);
    },

    async updateCampaign(campaignId, authContext, patch) {
      const existing = normalizeCampaign(await Campaigns.findOne({ campaignId }).lean());
      if (authContext) assertResourceAccess(authContext, existing, 'campaign');
      if (!existing) return null;
      const { campaignId: _c, appId: _a, orgId: _o, ownerUserId: _u, ...safePatch } = patch;
      const updated = await Campaigns.findOneAndUpdate({ campaignId }, { $set: safePatch }, { new: true }).lean();
      return normalizeCampaign(updated);
    },

    async deleteCampaign(campaignId, authContext) {
      const existing = normalizeCampaign(await Campaigns.findOne({ campaignId }).lean());
      assertResourceAccess(authContext, existing, 'campaign');
      await Promise.all([
        Campaigns.deleteOne({ campaignId }),
        Recipients.deleteMany({ campaignId }),
        Attempts.deleteMany({ campaignId }),
      ]);
      return true;
    },

    async listRecipients(campaignId, { status, search, limit = 50, offset = 0 } = {}) {
      const query = { campaignId };
      if (status) query.status = status;
      if (search && String(search).trim()) {
        const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        query.$or = [
          { name: { $regex: escaped, $options: 'i' } },
          { phone: { $regex: escaped, $options: 'i' } },
        ];
      }
      const [docs, total] = await Promise.all([
        Recipients.find(query).sort({ createdAt: 1 }).skip(offset).limit(limit).lean(),
        Recipients.countDocuments(query),
      ]);
      return { items: docs.map(normalizeRecipient), total, limit, offset };
    },

    async getRecipient(recipientId) {
      return normalizeRecipient(await Recipients.findOne({ recipientId }).lean());
    },

    async updateRecipient(recipientId, patch) {
      const updated = await Recipients.findOneAndUpdate({ recipientId }, { $set: patch }, { new: true }).lean();
      return normalizeRecipient(updated);
    },

    async enqueuePendingRecipients(campaignId) {
      const res = await Recipients.updateMany(
        { campaignId, status: 'pending' },
        { $set: { status: 'queued', nextAttemptAt: new Date() } },
      );
      return res.modifiedCount || 0;
    },

    async cancelRemainingRecipients(campaignId) {
      const res = await Recipients.updateMany(
        { campaignId, status: { $in: ['pending', 'queued', 'retry_scheduled'] } },
        { $set: { status: 'cancelled', leaseOwner: null, leaseExpiresAt: null } },
      );
      return res.modifiedCount || 0;
    },

    async refreshCampaignMetrics(campaignId) {
      const docs = await Recipients.find({ campaignId }).lean();
      const metrics = computeMetricsFromRecipients(docs);
      const updated = await Campaigns.findOneAndUpdate({ campaignId }, { $set: { metrics } }, { new: true }).lean();
      return normalizeCampaign(updated);
    },

    async findDueScheduledCampaigns(now = new Date()) {
      const docs = await Campaigns.find({
        status: 'scheduled',
        $or: [{ 'schedule.startAt': null }, { 'schedule.startAt': { $lte: now } }],
      }).lean();
      return docs.map(normalizeCampaign);
    },

    async listRunningCampaigns() {
      const docs = await Campaigns.find({ status: 'running' }).lean();
      return docs.map(normalizeCampaign);
    },

    async countActiveCampaignCalls(campaignId) {
      return Recipients.countDocuments({ campaignId, status: 'calling' });
    },

    async reserveCampaignConcurrency(campaignId, maxConcurrent) {
      const updated = await Campaigns.findOneAndUpdate(
        {
          campaignId,
          status: 'running',
          $or: [{ activeCallsCount: { $exists: false } }, { activeCallsCount: { $lt: maxConcurrent } }],
        },
        { $inc: { activeCallsCount: 1 } },
        { new: true },
      ).lean();
      return Boolean(updated);
    },

    async releaseCampaignConcurrency(campaignId) {
      const updated = await Campaigns.findOneAndUpdate(
        { campaignId, activeCallsCount: { $gt: 0 } },
        { $inc: { activeCallsCount: -1 } },
        { new: true },
      ).lean();
      return Boolean(updated);
    },

    async syncCampaignConcurrency(campaignId) {
      const inFlight = await Recipients.countDocuments({
        campaignId,
        status: { $in: ['calling', 'ambiguous'] },
      });
      await Campaigns.updateOne({ campaignId }, { $set: { activeCallsCount: inFlight } });
    },

    async getDailySpendUsd(appId, orgId, now = new Date()) {
      const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const [row] = await Attempts.aggregate([
        { $match: { appId, orgId: orgId || null, startedAt: { $gte: startOfDay } } },
        {
          $group: {
            _id: null,
            total: { $sum: { $ifNull: ['$actualCostUsd', '$estimatedCostUsd'] } },
          },
        },
      ]);
      return Number((row?.total || 0).toFixed(6));
    },

    async claimNextRecipient(campaignId, workerId, leaseMs = 60000, now = new Date()) {
      const leaseExpiresAt = new Date(now.getTime() + leaseMs);
      const doc = await Recipients.findOneAndUpdate(
        {
          campaignId,
          status: { $in: ['queued', 'retry_scheduled'] },
          $and: [
            { $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
            { $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }] },
          ],
        },
        {
          $set: {
            status: 'calling',
            leaseOwner: workerId,
            leaseExpiresAt,
            heartbeatAt: now,
            claimedAt: now,
          },
          $inc: { attemptsCount: 1 },
        },
        { sort: { nextAttemptAt: 1, createdAt: 1 }, new: true },
      ).lean();
      return normalizeRecipient(doc);
    },

    async renewLease(recipientId, workerId, leaseMs = 60000, now = new Date()) {
      const doc = await Recipients.findOneAndUpdate(
        { recipientId, leaseOwner: workerId, status: 'calling' },
        { $set: { leaseExpiresAt: new Date(now.getTime() + leaseMs), heartbeatAt: now } },
        { new: true },
      ).lean();
      return normalizeRecipient(doc);
    },

    async reclaimExpiredLeases(now = new Date()) {
      const expired = await Recipients.find({
        status: 'calling',
        leaseExpiresAt: { $ne: null, $lte: now },
      }).lean();
      if (expired.length === 0) return [];
      const ids = expired.map((r) => r.recipientId);
      await Recipients.updateMany(
        { recipientId: { $in: ids }, status: 'calling', leaseExpiresAt: { $lte: now } },
        {
          $set: {
            status: 'ambiguous',
            lastError: 'Worker lease expired during call dispatch; reconciliation required before retry',
            leaseOwner: null,
            leaseExpiresAt: null,
          },
        },
      );
      return expired.map((r) => normalizeRecipient({ ...r, status: 'ambiguous' }));
    },

    async createAttempt(data) {
      const created = await Attempts.create({
        attemptId: `att_${crypto.randomUUID()}`,
        ...data,
        startedAt: new Date(),
      });
      return normalizeAttempt(created);
    },

    async updateAttempt(attemptId, patch) {
      const updated = await Attempts.findOneAndUpdate({ attemptId }, { $set: patch }, { new: true }).lean();
      return normalizeAttempt(updated);
    },

    async findAttemptBySessionId(voiceSessionId) {
      return normalizeAttempt(await Attempts.findOne({ voiceSessionId }).lean());
    },

    async listAttempts(campaignId, recipientId = null) {
      const q = { campaignId };
      if (recipientId) q.recipientId = recipientId;
      const docs = await Attempts.find(q).sort({ attemptNumber: 1 }).lean();
      return docs.map(normalizeAttempt);
    },

    async listSuppressions(appId, orgId) {
      const docs = await Suppressions.find({ appId, orgId: orgId || null }).sort({ createdAt: -1 }).lean();
      return docs.map((d) => ({ ...d, createdAt: toIso(d.createdAt), updatedAt: toIso(d.updatedAt) }));
    },

    async isSuppressed(appId, orgId, phone) {
      const found = await Suppressions.findOne({ appId, orgId: orgId || null, phone }).lean();
      return Boolean(found);
    },

    async addSuppression({ appId, orgId = null, phone, reason = 'Do not call', source = 'manual', createdByUserId = null }) {
      const doc = await Suppressions.findOneAndUpdate(
        { appId, orgId: orgId || null, phone },
        {
          $setOnInsert: {
            suppressionId: `sup_${crypto.randomUUID()}`,
            appId,
            orgId: orgId || null,
            phone,
            reason,
            source,
            createdByUserId,
          },
        },
        { upsert: true, new: true },
      ).lean();
      return { ...doc, createdAt: toIso(doc.createdAt), updatedAt: toIso(doc.updatedAt) };
    },

    async removeSuppression(suppressionId, appId, orgId) {
      const res = await Suppressions.deleteOne({ suppressionId, appId, orgId: orgId || null });
      return res.deletedCount > 0;
    },

    clear() {},
  };
}

function getDefaultCampaignStore() {
  if (process.env.MONGODB_URI) {
    return createMongoCampaignStore();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory campaign storage is prohibited.');
  }
  return createMemoryCampaignStore();
}

const defaultCampaignStore = getDefaultCampaignStore();

module.exports = {
  TERMINAL_RECIPIENT_STATUSES,
  isValidTimeZone,
  isWithinCallingWindow,
  estimateCampaignCost,
  computeMetricsFromRecipients,
  createMemoryCampaignStore,
  createMongoCampaignStore,
  defaultCampaignStore,
};

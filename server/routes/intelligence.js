const { assertSessionAccess, AuthPolicyError } = require('../auth/authService');
const {
  VALID_DISPOSITIONS,
  VALID_QUALIFICATIONS,
  dispositionToLeadStatus,
} = require('../services/callIntelligence');
const { computeAnalytics } = require('../services/analyticsService');
const { toCsv } = require('../services/contactImport');
const { isValidTimeZone } = require('../services/campaignStore');

function mountIntelligenceRoutes(router, deps = {}) {
  const {
    authService,
    sessionStore,
    saasStore,
    campaignStore,
    intelligenceService,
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

  // --- Session Post-Call Intelligence ---
  router.get('/sessions/:sessionId/intelligence', readAuth, async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.params.sessionId);
      if (!session) throw new AuthPolicyError(404, 'session_not_found', 'Voice session not found');
      assertSessionAccess(req.authContext, session);
      const intel = await intelligenceService.processSessionIntelligence(session);
      res.json(intel);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch call intelligence');
    }
  });

  router.put('/sessions/:sessionId/intelligence', writeAuth, async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.params.sessionId);
      if (!session) throw new AuthPolicyError(404, 'session_not_found', 'Voice session not found');
      assertSessionAccess(req.authContext, session);

      const body = req.body || {};
      const existing = await intelligenceService.processSessionIntelligence(session);
      const patch = {};
      if (body.disposition !== undefined) {
        if (!VALID_DISPOSITIONS.includes(body.disposition)) {
          throw new AuthPolicyError(400, 'invalid_disposition', `Invalid disposition: ${body.disposition}`);
        }
        patch.disposition = body.disposition;
        patch.manualDispositionOverride = true;
      }
      if (typeof body.summary === 'string') patch.summary = body.summary.trim().slice(0, 600);
      if (typeof body.requestedCallback === 'boolean') patch.requestedCallback = body.requestedCallback;
      if (body.followUpDate !== undefined) {
        patch.followUpDate = body.followUpDate ? new Date(body.followUpDate).toISOString() : null;
      }
      if (body.followUpTimezone) {
        if (!isValidTimeZone(body.followUpTimezone)) {
          throw new AuthPolicyError(400, 'invalid_timezone', `Invalid timezone: ${body.followUpTimezone}`);
        }
        patch.followUpTimezone = body.followUpTimezone;
      }

      const updated = await intelligenceService.intelligenceStore.upsertIntelligence(session.voiceSessionId, {
        ...existing,
        ...patch,
      });

      if (patch.disposition === 'do_not_call') {
        await intelligenceService.enforceOptOutSuppression({
          appId: session.appId,
          orgId: session.orgId,
          ownerUserId: req.authContext.userId,
          contactId: session.contactId,
          phone: session.toNumber,
          reason: 'Manual Do Not Call disposition',
        });
      }

      if (session.toNumber && (patch.disposition || patch.followUpDate !== undefined)) {
        await intelligenceService.intelligenceStore.upsertLeadByPhone(
          session.appId,
          session.orgId || null,
          session.toNumber,
          {
            ...(patch.disposition ? { disposition: patch.disposition, qualificationStatus: dispositionToLeadStatus(patch.disposition) } : {}),
            ...(patch.followUpDate !== undefined ? { followUpDate: patch.followUpDate, followUpCompleted: false } : {}),
            ...(patch.followUpTimezone ? { followUpTimezone: patch.followUpTimezone } : {}),
          },
        );
      }

      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update call intelligence');
    }
  });

  // --- Call History CSV Export ---
  router.get('/sessions/export.csv', readAuth, async (req, res) => {
    try {
      const filter = {
        appId: req.authContext.appId,
        orgId: req.authContext.orgId || null,
        direction: typeof req.query.direction === 'string' && req.query.direction ? req.query.direction : undefined,
        callStatus: typeof req.query.callStatus === 'string' && req.query.callStatus ? req.query.callStatus : undefined,
        agentId: typeof req.query.agentId === 'string' && req.query.agentId ? req.query.agentId : undefined,
      };
      if (req.authContext.flow === 'user' && !req.authContext.isAdmin) {
        filter.ownerUserId = req.authContext.userId;
      }
      const [sessionsRes, intelList] = await Promise.all([
        sessionStore.listSessions(filter, { limit: 5000, offset: 0 }),
        intelligenceService.intelligenceStore.listIntelligence(req.authContext),
      ]);
      const intelMap = new Map(intelList.map((i) => [i.voiceSessionId, i]));
      const headers = [
        'voiceSessionId',
        'createdAt',
        'direction',
        'toNumber',
        'callStatus',
        'durationSeconds',
        'carrier',
        'actualCost',
        'currency',
        'disposition',
        'sentiment',
        'summary',
      ];
      const rows = sessionsRes.items.map((s) => {
        const intel = intelMap.get(s.voiceSessionId);
        return [
          s.voiceSessionId,
          s.createdAt || '',
          s.direction || '',
          s.toNumber || '',
          s.callStatus || '',
          s.durationSeconds || 0,
          s.carrier || '',
          s.carrierCost?.amount ?? '',
          s.carrierCost?.currency || '',
          intel?.disposition || '',
          intel?.sentiment || '',
          intel?.summary || '',
        ];
      });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="call-history.csv"');
      res.send(toCsv(headers, rows));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export call history CSV');
    }
  });

  // --- Analytics ---
  router.get('/analytics', readAuth, async (req, res) => {
    try {
      const dateFrom = typeof req.query.dateFrom === 'string' && req.query.dateFrom ? req.query.dateFrom : null;
      const dateTo = typeof req.query.dateTo === 'string' && req.query.dateTo ? req.query.dateTo : null;
      const agentId = typeof req.query.agentId === 'string' && req.query.agentId ? req.query.agentId : null;
      const campaignId = typeof req.query.campaignId === 'string' && req.query.campaignId ? req.query.campaignId : null;
      const provider = typeof req.query.provider === 'string' && req.query.provider ? req.query.provider : null;
      const filter = {
        appId: req.authContext.appId,
        orgId: req.authContext.orgId || null,
        ...(dateFrom ? { dateFrom } : {}),
        ...(dateTo ? { dateTo } : {}),
        ...(agentId ? { agentId } : {}),
        ...(campaignId ? { campaignId } : {}),
        ...(provider && provider !== 'browser' ? { carrier: provider } : {}),
      };
      if (req.authContext.flow === 'user' && !req.authContext.isAdmin) {
        filter.ownerUserId = req.authContext.userId;
      }
      // Paginate through all matching sessions so historical filters are never truncated
      const allSessions = [];
      let offset = 0;
      const pageSize = 2000;
      while (true) {
        const page = await sessionStore.listSessions(filter, { limit: pageSize, offset });
        allSessions.push(...page.items);
        if (allSessions.length >= page.total || page.items.length < pageSize) break;
        offset += pageSize;
      }
      const [intelList, agents, campaignsRes] = await Promise.all([
        intelligenceService.intelligenceStore.listIntelligence(req.authContext),
        saasStore.listAgents(req.authContext),
        campaignStore.listCampaigns(req.authContext, { limit: 1000, offset: 0 }),
      ]);
      const data = computeAnalytics({
        sessions: allSessions,
        intelligenceList: intelList,
        agents,
        campaigns: campaignsRes.items,
        filters: { dateFrom, dateTo, agentId, campaignId, provider },
      });
      res.json(data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to compute analytics');
    }
  });

  // --- Leads & Follow-ups ---
  router.get('/leads', readAuth, async (req, res) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 200);
      const offset = Math.max(Number(req.query.offset || 0), 0);
      const result = await intelligenceService.intelligenceStore.listLeads(req.authContext, {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        qualificationStatus: typeof req.query.qualificationStatus === 'string' && req.query.qualificationStatus ? req.query.qualificationStatus : undefined,
        disposition: typeof req.query.disposition === 'string' && req.query.disposition ? req.query.disposition : undefined,
        followUpPending: req.query.followUpPending === 'true',
        limit,
        offset,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list leads');
    }
  });

  router.get('/leads/:leadId', readAuth, async (req, res) => {
    try {
      const lead = await intelligenceService.intelligenceStore.getLead(req.params.leadId, req.authContext);
      const filter = { appId: req.authContext.appId, orgId: req.authContext.orgId || null };
      if (req.authContext.flow === 'user' && !req.authContext.isAdmin) filter.ownerUserId = req.authContext.userId;
      const sessionsRes = await sessionStore.listSessions(filter, { limit: 200, offset: 0 });
      const history = sessionsRes.items.filter((s) => s.toNumber === lead.phone || (lead.contactId && s.contactId === lead.contactId));
      res.json({ ...lead, interactions: history });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load lead');
    }
  });

  router.put('/leads/:leadId', writeAuth, async (req, res) => {
    try {
      const existing = await intelligenceService.intelligenceStore.getLead(req.params.leadId, req.authContext);
      const body = req.body || {};
      const patch = {};
      if (body.qualificationStatus !== undefined) {
        if (!VALID_QUALIFICATIONS.includes(body.qualificationStatus)) {
          throw new AuthPolicyError(400, 'invalid_qualification', `Invalid qualificationStatus: ${body.qualificationStatus}`);
        }
        patch.qualificationStatus = body.qualificationStatus;
      }
      if (body.disposition !== undefined) {
        if (!VALID_DISPOSITIONS.includes(body.disposition)) {
          throw new AuthPolicyError(400, 'invalid_disposition', `Invalid disposition: ${body.disposition}`);
        }
        patch.disposition = body.disposition;
        if (!patch.qualificationStatus) {
          patch.qualificationStatus = dispositionToLeadStatus(body.disposition);
        }
      }
      if (body.followUpDate !== undefined) {
        patch.followUpDate = body.followUpDate ? new Date(body.followUpDate).toISOString() : null;
      }
      if (body.followUpTimezone) {
        if (!isValidTimeZone(body.followUpTimezone)) {
          throw new AuthPolicyError(400, 'invalid_timezone', `Invalid timezone: ${body.followUpTimezone}`);
        }
        patch.followUpTimezone = body.followUpTimezone;
      }
      if (typeof body.followUpCompleted === 'boolean') {
        patch.followUpCompleted = body.followUpCompleted;
      }

      const updated = await intelligenceService.intelligenceStore.updateLead(existing.leadId, req.authContext, patch);

      if (patch.disposition === 'do_not_call' || patch.qualificationStatus === 'do_not_call') {
        await intelligenceService.enforceOptOutSuppression({
          appId: existing.appId,
          orgId: existing.orgId,
          ownerUserId: req.authContext.userId,
          contactId: existing.contactId,
          phone: existing.phone,
          reason: 'Manual Do Not Call lead disposition',
        });
      }

      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update lead');
    }
  });

  router.post('/leads/:leadId/notes', writeAuth, async (req, res) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text) throw new AuthPolicyError(400, 'invalid_note', 'Note text is required');
      const result = await intelligenceService.intelligenceStore.appendLeadNote(req.params.leadId, req.authContext, text);
      res.status(201).json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to add lead note');
    }
  });

  router.get('/follow-ups', readAuth, async (req, res) => {
    try {
      const result = await intelligenceService.intelligenceStore.listLeads(req.authContext, {
        followUpPending: req.query.includeCompleted !== 'true',
        limit: 200,
        offset: 0,
      });
      const items = result.items
        .filter((l) => Boolean(l.followUpDate))
        .sort((a, b) => new Date(a.followUpDate) - new Date(b.followUpDate));
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list follow-ups');
    }
  });
}

module.exports = {
  mountIntelligenceRoutes,
};

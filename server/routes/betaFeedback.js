const { AuthPolicyError } = require('../auth/authService');

function mountBetaFeedbackRoutes(router, deps = {}) {
  const { authService, betaFeedbackService, rbacService, handleRouteError } = deps;
  if (!betaFeedbackService) return;

  const userAuth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.read'],
  });

  async function requireAdmin(req) {
    if (rbacService) {
      const access = await rbacService.getEffectiveAccess(req.authContext);
      if (['owner', 'administrator'].includes(access.role)) return;
    }
    if (req.authContext?.isAdmin) return;
    throw new AuthPolicyError(403, 'admin_required', 'Administrator privileges required.');
  }

  // --- Beta Program Administration ---
  router.get('/beta/config', userAuth, async (req, res) => {
    try {
      const cfg = await betaFeedbackService.getConfig(req.authContext.appId);
      res.json(cfg);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch beta config');
    }
  });

  router.put('/beta/config', userAuth, async (req, res) => {
    try {
      await requireAdmin(req);
      const updated = await betaFeedbackService.updateConfig(req.authContext.appId, req.body || {});
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update beta config');
    }
  });

  router.get('/beta/invites', userAuth, async (req, res) => {
    try {
      await requireAdmin(req);
      const items = await betaFeedbackService.listInviteCodes(req.authContext.appId);
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list invite codes');
    }
  });

  router.post('/beta/invites', userAuth, async (req, res) => {
    try {
      await requireAdmin(req);
      const created = await betaFeedbackService.createInviteCode(req.authContext, req.body || {});
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create invite code');
    }
  });

  router.post('/beta/invites/redeem', userAuth, async (req, res) => {
    try {
      const redeemed = await betaFeedbackService.redeemInviteCode(req.authContext.appId, req.body?.code);
      res.json(redeemed);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to redeem invite code');
    }
  });

  router.post('/beta/waitlist', async (req, res) => {
    try {
      const entry = await betaFeedbackService.joinWaitlist('tele-core', req.body || {});
      res.status(201).json(entry);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to join beta waitlist');
    }
  });

  router.get('/beta/waitlist', userAuth, async (req, res) => {
    try {
      await requireAdmin(req);
      const items = await betaFeedbackService.listWaitlist(req.authContext.appId);
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list waitlist');
    }
  });

  // --- In-App Feedback Module ---
  router.post('/feedback', userAuth, async (req, res) => {
    try {
      const created = await betaFeedbackService.submitFeedback(req.authContext, req.body || {});
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to submit feedback');
    }
  });

  router.get('/feedback', userAuth, async (req, res) => {
    try {
      const isAdminScope = req.query.scope === 'all';
      if (isAdminScope) await requireAdmin(req);
      const items = await betaFeedbackService.listFeedback({
        appId: req.authContext.appId,
        orgId: req.authContext.orgId || null,
        allOrgs: isAdminScope,
        userId: isAdminScope ? null : req.authContext.userId,
        category: req.query.category,
        status: req.query.status,
        priority: req.query.priority,
      });
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list feedback');
    }
  });

  router.put('/feedback/:feedbackId', userAuth, async (req, res) => {
    try {
      await requireAdmin(req);
      const updated = await betaFeedbackService.updateFeedbackAdmin(req.authContext.appId, req.params.feedbackId, req.body || {});
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update feedback');
    }
  });

  // --- Privacy-Conscious Product Analytics ---
  router.post('/product-analytics/events', userAuth, async (req, res) => {
    try {
      const ev = await betaFeedbackService.recordProductEvent(req.authContext, req.body || {});
      res.status(201).json(ev);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to record product analytics event');
    }
  });

  router.get('/product-analytics/summary', userAuth, async (req, res) => {
    try {
      await requireAdmin(req);
      const summary = await betaFeedbackService.getProductAnalyticsSummary(req.authContext.appId);
      res.json(summary);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch product analytics summary');
    }
  });
}

module.exports = { mountBetaFeedbackRoutes };

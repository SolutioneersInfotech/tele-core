const express = require('express');
const { AuthPolicyError } = require('../auth/authService');
const { defaultBillingService } = require('../services/billingService');

function mountBillingV1Routes(router, deps = {}) {
  const { authService, billingService = defaultBillingService, handleRouteError } = deps;

  const readAuth = authService.authenticate({
    allowedFlows: ['access', 'service'],
    requiredPermissions: ['telecore:calls.read'],
    requiredScopes: ['telecore:calls.read'],
  });
  const writeAuth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.write'],
  });

  router.get('/billing/plans', readAuth, (_req, res) => {
    res.json({ plans: billingService.getPlans(), isDraftTestPricing: true });
  });

  router.get('/billing/summary', readAuth, async (req, res) => {
    try {
      const periodKey = typeof req.query.period === 'string' && /^\d{4}-\d{2}$/.test(req.query.period)
        ? req.query.period
        : undefined;
      const summary = await billingService.getBillingSummary(req.authContext, periodKey);
      res.json(summary);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load billing summary');
    }
  });

  router.put('/billing/subscription', writeAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const result = await billingService.changePlan(req.authContext, {
        planId: body.planId,
        billingCycle: body.billingCycle || 'monthly',
        commercialModel: body.commercialModel,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update subscription');
    }
  });

  router.post('/billing/subscription/cancel', writeAuth, async (req, res) => {
    try {
      const { subscription } = await billingService.getOrInitSubscription(req.authContext);
      const updated = await billingService.store.upsertSubscription(
        req.authContext.appId,
        req.authContext.orgId,
        { status: 'cancelled', cancelledAt: new Date().toISOString() },
        { action: 'cancelled', fromPlanId: subscription.planId, toPlanId: subscription.planId, actorUserId: req.authContext.userId || 'system', note: 'Cancelled by user' },
      );
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to cancel subscription');
    }
  });

  router.put('/billing/details', writeAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const details = {
        companyName: String(b.companyName || '').trim().slice(0, 140),
        email: String(b.email || '').trim().slice(0, 140),
        gstin: String(b.gstin || '').trim().toUpperCase().slice(0, 20),
        address: String(b.address || '').trim().slice(0, 300),
        taxRatePct: Math.max(0, Math.min(100, Number(b.taxRatePct ?? 18))),
      };
      const updated = await billingService.store.upsertSubscription(
        req.authContext.appId,
        req.authContext.orgId,
        { billingDetails: details },
      );
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update billing details');
    }
  });

  router.post('/billing/checkout', writeAuth, async (req, res) => {
    try {
      const resData = await billingService.createTestCheckout(req.authContext, req.body || {});
      res.json(resData);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to initialize test checkout');
    }
  });

  router.post('/billing/checkout/verify', writeAuth, async (req, res) => {
    try {
      const verified = await billingService.verifyTestPayment(req.authContext, req.body || {});
      res.json(verified);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to verify payment');
    }
  });

  router.get('/billing/invoices', readAuth, async (req, res) => {
    try {
      const items = await billingService.store.listInvoices(req.authContext.appId, req.authContext.orgId);
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list invoices');
    }
  });

  router.get('/billing/invoices/:invoiceId', readAuth, async (req, res) => {
    try {
      const inv = await billingService.store.getInvoice(req.params.invoiceId);
      if (!inv || inv.appId !== req.authContext.appId || (inv.orgId || null) !== (req.authContext.orgId || null)) {
        throw new AuthPolicyError(404, 'invoice_not_found', 'Invoice not found');
      }
      res.json(inv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load invoice');
    }
  });
}

function mountBillingWebhookRoute(app, deps = {}) {
  const billingService = deps.billingService || defaultBillingService;
  // Raw-body preservation for Razorpay X-Razorpay-Signature verification
  app.post(
    '/api/billing/razorpay/webhook',
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req, res) => {
      try {
        const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body || {});
        const signature = req.headers['x-razorpay-signature'];
        const eventId = req.headers['x-razorpay-event-id'];
        const result = await billingService.handleRazorpayWebhook({ rawBody, signature, eventId });
        res.status(200).json(result);
      } catch (err) {
        const status = err.status || 400;
        res.status(status).json({ code: err.code || 'webhook_error', message: err.message });
      }
    },
  );
}

module.exports = {
  mountBillingV1Routes,
  mountBillingWebhookRoute,
};

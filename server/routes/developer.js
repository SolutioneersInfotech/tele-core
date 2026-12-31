const { AuthPolicyError } = require('../auth/authService');
const { ALLOWED_API_KEY_SCOPES, defaultApiKeyService } = require('../services/apiKeyService');
const { WEBHOOK_EVENTS, defaultWebhookService } = require('../services/webhookService');

function mountDeveloperRoutes(router, deps = {}) {
  const {
    authService,
    apiKeyService = defaultApiKeyService,
    webhookService = defaultWebhookService,
    handleRouteError,
  } = deps;

  const userAdminAuth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.write'],
  });
  const readAuth = authService.authenticate({
    allowedFlows: ['access', 'service'],
    requiredPermissions: ['telecore:calls.read'],
    requiredScopes: ['telecore:calls.read'],
  });

  // Prevent API keys from minting or revoking API keys (only interactive user sessions manage keys)
  function requireInteractiveUser(req, res, next) {
    if (req.authContext?.tokenUse === 'api_key') {
      return res.status(403).json({
        code: 'interactive_session_required',
        message: 'API keys cannot manage other API keys. Sign in with SecureFlow OIDC.',
      });
    }
    return next();
  }

  // --- Developer API Keys ---
  router.get('/api-keys', userAdminAuth, requireInteractiveUser, async (req, res) => {
    try {
      const items = await apiKeyService.listApiKeys(req.authContext);
      res.json({ items, total: items.length, availableScopes: ALLOWED_API_KEY_SCOPES });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list API keys');
    }
  });

  router.post('/api-keys', userAdminAuth, requireInteractiveUser, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const created = await apiKeyService.createApiKey(req.authContext, req.body || {});
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create API key');
    }
  });

  router.post('/api-keys/:keyId/rotate', userAdminAuth, requireInteractiveUser, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const rotated = await apiKeyService.rotateApiKey(req.params.keyId, req.authContext);
      res.status(201).json(rotated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to rotate API key');
    }
  });

  router.delete('/api-keys/:keyId', userAdminAuth, requireInteractiveUser, async (req, res) => {
    try {
      const revoked = await apiKeyService.revokeApiKey(req.params.keyId, req.authContext);
      res.json(revoked);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to revoke API key');
    }
  });

  // --- Outbound Webhooks ---
  router.get('/webhooks/events', readAuth, (_req, res) => {
    res.json({ events: WEBHOOK_EVENTS });
  });

  router.get('/webhooks', readAuth, async (req, res) => {
    try {
      const items = await webhookService.store.listEndpoints(req.authContext);
      res.json({ items, total: items.length, availableEvents: WEBHOOK_EVENTS });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list webhooks');
    }
  });

  router.post('/webhooks', userAdminAuth, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const created = await webhookService.createWebhook(req.authContext, req.body || {});
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create webhook');
    }
  });

  router.put('/webhooks/:webhookId', userAdminAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const patch = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 100);
      if (typeof body.url === 'string' && body.url.trim()) {
        patch.url = webhookService.validateWebhookUrlSyntax(body.url);
      }
      if (Array.isArray(body.events)) {
        const bad = body.events.filter((e) => !WEBHOOK_EVENTS.includes(e));
        if (bad.length > 0) throw new AuthPolicyError(400, 'invalid_events', `Unsupported webhook events: ${bad.join(', ')}`);
        patch.events = [...new Set(body.events)];
      }
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      const updated = await webhookService.store.updateEndpoint(req.params.webhookId, req.authContext, patch);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update webhook');
    }
  });

  router.delete('/webhooks/:webhookId', userAdminAuth, async (req, res) => {
    try {
      await webhookService.store.deleteEndpoint(req.params.webhookId, req.authContext);
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete webhook');
    }
  });

  router.post('/webhooks/:webhookId/rotate-secret', userAdminAuth, async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const rotated = await webhookService.rotateSecret(req.params.webhookId, req.authContext);
      res.json(rotated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to rotate webhook secret');
    }
  });

  router.post('/webhooks/:webhookId/test', userAdminAuth, async (req, res) => {
    try {
      const delivery = await webhookService.sendTestWebhook(
        req.params.webhookId,
        req.authContext,
        req.body?.eventType || 'call.completed',
      );
      res.json(delivery);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to send test webhook');
    }
  });

  router.get('/webhooks/:webhookId/deliveries', readAuth, async (req, res) => {
    try {
      await webhookService.store.getEndpointRaw(req.params.webhookId, req.authContext);
      const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 200);
      const offset = Math.max(Number(req.query.offset || 0), 0);
      const result = await webhookService.store.listDeliveries(req.params.webhookId, { limit, offset });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list webhook deliveries');
    }
  });

  router.post('/webhooks/deliveries/:deliveryId/replay', userAdminAuth, async (req, res) => {
    try {
      const replayed = await webhookService.replayDelivery(req.params.deliveryId, req.authContext);
      res.json(replayed);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to replay webhook delivery');
    }
  });
}

module.exports = {
  mountDeveloperRoutes,
};

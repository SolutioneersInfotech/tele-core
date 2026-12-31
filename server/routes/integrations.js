function mountIntegrationRoutes(router, deps = {}) {
  const { authService, integrationService, handleRouteError } = deps;
  if (!integrationService) return;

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

  router.get('/integrations/catalog', readAuth, (_req, res) => {
    res.json({ items: integrationService.catalog });
  });

  router.get('/integrations/connections', readAuth, async (req, res) => {
    try {
      const items = await integrationService.listConnections(req.authContext);
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list integration connections');
    }
  });

  router.post('/integrations/connections', writeAuth, async (req, res) => {
    try {
      const created = await integrationService.connect(req.authContext, req.body || {});
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create integration connection');
    }
  });

  router.put('/integrations/connections/:connectionId', writeAuth, async (req, res) => {
    try {
      const updated = await integrationService.updateConnection(req.authContext, req.params.connectionId, req.body || {});
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update integration connection');
    }
  });

  router.delete('/integrations/connections/:connectionId', writeAuth, async (req, res) => {
    try {
      await integrationService.deleteConnection(req.authContext, req.params.connectionId);
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete integration connection');
    }
  });

  router.post('/integrations/connections/:connectionId/verify', writeAuth, async (req, res) => {
    try {
      const result = await integrationService.verifyConnection(req.authContext, req.params.connectionId);
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to verify integration connection');
    }
  });

  router.post('/integrations/connections/:connectionId/sync', writeAuth, async (req, res) => {
    try {
      const run = await integrationService.syncConnection(req.authContext, req.params.connectionId, req.body || {});
      res.json(run);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to sync integration');
    }
  });

  router.get('/integrations/connections/:connectionId/sync-runs', readAuth, async (req, res) => {
    try {
      const items = await integrationService.listSyncRuns(req.authContext, req.params.connectionId, Number(req.query.limit || 30));
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list sync runs');
    }
  });

  router.post('/integrations/connections/:connectionId/send', writeAuth, async (req, res) => {
    try {
      const result = await integrationService.sendChannelMessage(req.authContext, {
        ...(req.body || {}),
        connectionId: req.params.connectionId,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to dispatch communication message');
    }
  });

  router.get('/integrations/templates', readAuth, async (req, res) => {
    try {
      const items = await integrationService.listTemplates(req.authContext, req.query.channel);
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list communication templates');
    }
  });

  router.post('/integrations/templates', writeAuth, async (req, res) => {
    try {
      const created = await integrationService.createTemplate(req.authContext, req.body || {});
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create communication template');
    }
  });

  router.delete('/integrations/templates/:templateId', writeAuth, async (req, res) => {
    try {
      await integrationService.deleteTemplate(req.authContext, req.params.templateId);
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete communication template');
    }
  });
}

module.exports = { mountIntegrationRoutes };

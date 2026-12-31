function mountWorkflowRoutes(router, deps = {}) {
  const { authService, workflowService, handleRouteError } = deps;
  if (!workflowService) return;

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

  router.get('/workflows/meta', readAuth, (_req, res) => {
    res.json({
      triggers: workflowService.SUPPORTED_TRIGGERS,
      actions: workflowService.SUPPORTED_ACTIONS,
    });
  });

  router.get('/workflows', readAuth, async (req, res) => {
    try {
      const items = await workflowService.store.listWorkflows(req.authContext);
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list workflows');
    }
  });

  router.post('/workflows', writeAuth, async (req, res) => {
    try {
      const created = await workflowService.createWorkflow(req.authContext, req.body || {});
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create workflow');
    }
  });

  router.put('/workflows/:workflowId', writeAuth, async (req, res) => {
    try {
      const updated = await workflowService.updateWorkflow(req.authContext, req.params.workflowId, req.body || {});
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update workflow');
    }
  });

  router.delete('/workflows/:workflowId', writeAuth, async (req, res) => {
    try {
      await workflowService.store.deleteWorkflow(req.params.workflowId, req.authContext);
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete workflow');
    }
  });

  router.post('/workflows/:workflowId/duplicate', writeAuth, async (req, res) => {
    try {
      const copy = await workflowService.duplicateWorkflow(req.authContext, req.params.workflowId);
      res.status(201).json(copy);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to duplicate workflow');
    }
  });

  router.post('/workflows/:workflowId/test', writeAuth, async (req, res) => {
    try {
      const result = await workflowService.simulateWorkflow(req.authContext, req.params.workflowId, req.body?.payload || {});
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to test workflow');
    }
  });

  router.get('/workflows/executions', readAuth, async (req, res) => {
    try {
      const items = await workflowService.store.listExecutions(req.authContext, {
        workflowId: req.query.workflowId,
        status: req.query.status,
        limit: Number(req.query.limit || 50),
      });
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list workflow executions');
    }
  });

  router.post('/workflows/executions/:executionId/approve', writeAuth, async (req, res) => {
    try {
      const updated = await workflowService.approveExecution(req.authContext, req.params.executionId);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to approve workflow execution');
    }
  });

  router.post('/workflows/executions/:executionId/retry', writeAuth, async (req, res) => {
    try {
      const updated = await workflowService.retryExecution(req.authContext, req.params.executionId);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to retry workflow execution');
    }
  });

  router.post('/workflows/executions/:executionId/cancel', writeAuth, async (req, res) => {
    try {
      const updated = await workflowService.cancelExecution(req.authContext, req.params.executionId);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to cancel workflow execution');
    }
  });
}

module.exports = { mountWorkflowRoutes };

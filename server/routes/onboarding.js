function mountOnboardingRoutes(router, deps = {}) {
  const { authService, onboardingService, handleRouteError } = deps;
  if (!onboardingService) return;

  const readAuth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.read'],
  });
  const writeAuth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.write'],
  });

  router.get('/onboarding', readAuth, async (req, res) => {
    try {
      const data = await onboardingService.getStateWithChecklist(req.authContext);
      res.json(data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch onboarding state');
    }
  });

  router.put('/onboarding', writeAuth, async (req, res) => {
    try {
      const data = await onboardingService.updateState(req.authContext, req.body || {});
      res.json(data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update onboarding state');
    }
  });
}

module.exports = { mountOnboardingRoutes };

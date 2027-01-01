const { AuthPolicyError } = require('../auth/authService');
const { resolvePublicBaseUrl } = require('../services/telephonyService');

function mountReadinessRoutes(router, deps = {}) {
  const { authService, readinessService, rbacService, handleRouteError } = deps;
  if (!readinessService) return;

  const userAuth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.read'],
  });

  // TC-14A Administrator Readiness Center
  router.get('/readiness/center', userAuth, async (req, res) => {
    try {
      if (rbacService) {
        const access = await rbacService.getEffectiveAccess(req.authContext);
        if (!['owner', 'administrator'].includes(access.role) && !req.authContext.isAdmin) {
          throw new AuthPolicyError(403, 'admin_required', 'Readiness Center requires Owner or Administrator privileges.');
        }
      } else if (!req.authContext.isAdmin) {
        throw new AuthPolicyError(403, 'admin_required', 'Administrator privileges required.');
      }
      const data = await readinessService.evaluateCenter(req);
      res.json(data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to evaluate readiness center');
    }
  });

  // TC-14B Telephony Provider Comparison & Setup Guide
  router.get('/telephony/providers-guide', userAuth, (req, res) => {
    try {
      const publicBase = resolvePublicBaseUrl(req);
      res.json(readinessService.buildProviderComparison(publicBase));
    } catch (err) {
      return handleRouteError(res, err, 'Failed to build telephony providers guide');
    }
  });
}

module.exports = { mountReadinessRoutes };

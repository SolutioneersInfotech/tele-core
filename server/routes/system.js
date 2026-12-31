const { AuthPolicyError } = require('../auth/authService');

function mountSystemRoutes(router, deps = {}) {
  const { authService, observabilityService, rbacService, saasStore, sessionStore, intelligenceService, handleRouteError } = deps;
  if (!observabilityService) return;

  const userAuth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.read'],
  });

  // Administrator-only System Health & Diagnostics
  router.get('/system/health-details', userAuth, async (req, res) => {
    try {
      if (rbacService) {
        const access = await rbacService.getEffectiveAccess(req.authContext);
        if (!['owner', 'administrator'].includes(access.role) && !req.authContext.isAdmin) {
          throw new AuthPolicyError(403, 'admin_required', 'System health diagnostics require Owner or Administrator privileges.');
        }
      } else if (!req.authContext.isAdmin) {
        throw new AuthPolicyError(403, 'admin_required', 'Administrator privileges required.');
      }

      const snapshot = await observabilityService.getHealthSnapshot({
        sessionStore,
        appId: req.authContext.appId,
        orgId: req.authContext.orgId || null,
      });
      res.json(snapshot);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch system health details');
    }
  });

  // Customer Privacy Data Export (no credentials or raw secrets)
  router.post('/privacy/export', userAuth, async (req, res) => {
    try {
      const agents = saasStore ? await saasStore.listAgents(req.authContext) : [];
      const contacts = saasStore ? await saasStore.listContacts(req.authContext, { limit: 1000 }) : { items: [] };
      const leads = intelligenceService?.intelligenceStore
        ? await intelligenceService.intelligenceStore.listLeads(req.authContext, { limit: 1000 })
        : { items: [] };
      const sessionFilter = {
        appId: req.authContext.appId,
        orgId: req.authContext.orgId || null,
      };
      if (req.authContext.flow === 'user' && !req.authContext.isAdmin) {
        sessionFilter.ownerUserId = req.authContext.userId;
      }
      const sessions = sessionStore
        ? await sessionStore.listSessions(sessionFilter, { limit: 500, offset: 0 })
        : { items: [] };

      if (rbacService) {
        await rbacService.recordAudit(req.authContext, {
          action: 'privacy.data_exported',
          resourceType: 'tenant_data',
          correlationId: req.correlationId || null,
        });
      }

      res.json({
        exportedAt: new Date().toISOString(),
        tenant: { appId: req.authContext.appId, orgId: req.authContext.orgId || null },
        counts: {
          agents: Array.isArray(agents) ? agents.length : (agents.items || []).length,
          contacts: (contacts.items || contacts || []).length,
          leads: (leads.items || []).length,
          sessions: (sessions.items || []).length,
        },
        data: {
          agents: Array.isArray(agents) ? agents : agents.items || [],
          contacts: contacts.items || contacts || [],
          leads: leads.items || [],
          sessions: (sessions.items || []).map((s) => ({
            voiceSessionId: s.voiceSessionId,
            direction: s.direction,
            callStatus: s.callStatus,
            durationSeconds: s.durationSeconds,
            createdAt: s.createdAt,
          })),
        },
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export tenant data');
    }
  });

  // Customer Privacy Data Deletion (explicit confirmation required)
  router.post('/privacy/delete', userAuth, async (req, res) => {
    try {
      const body = req.body || {};
      if (body.confirm !== 'CONFIRM_DELETE_TENANT_DATA') {
        throw new AuthPolicyError(
          400,
          'confirmation_required',
          'Explicit confirmation string "CONFIRM_DELETE_TENANT_DATA" is required.',
        );
      }
      if (rbacService) {
        await rbacService.assertPermission(req.authContext, 'team:write', req.correlationId || null);
      }
      const deleted = { contacts: 0, failedContacts: 0 };
      if (body.includeContacts !== false && saasStore) {
        const contacts = await saasStore.listContacts(req.authContext, { limit: 1000 });
        for (const c of contacts.items || contacts || []) {
          try {
            await saasStore.deleteContact(c.contactId, req.authContext);
            deleted.contacts += 1;
          } catch {
            deleted.failedContacts += 1;
          }
        }
      }
      if (rbacService) {
        await rbacService.recordAudit(req.authContext, {
          action: 'privacy.data_deleted',
          resourceType: 'tenant_data',
          correlationId: req.correlationId || null,
          metadata: deleted,
        });
      }
      res.json({
        deletedAt: new Date().toISOString(),
        deleted,
        retentionNote: 'Audit logs are retained as append-only governance records.',
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete tenant data');
    }
  });
}

module.exports = { mountSystemRoutes };

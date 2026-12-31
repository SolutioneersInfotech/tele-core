const crypto = require('node:crypto');

function mountRbacRoutes(router, deps = {}) {
  const { authService, rbacService, handleRouteError } = deps;
  if (!rbacService) return;

  const baseAuth = authService.authenticate({
    allowedFlows: ['access', 'service'],
    requiredPermissions: ['telecore:calls.read'],
    requiredScopes: ['telecore:calls.read'],
  });

  const corr = (req) => req.headers?.['x-correlation-id'] || null;

  router.get('/rbac/roles', baseAuth, (_req, res) => {
    res.json({
      domains: rbacService.ALL_DOMAINS,
      roles: Object.values(rbacService.ROLE_DEFINITIONS),
    });
  });

  router.get('/rbac/me', baseAuth, async (req, res) => {
    try {
      const access = await rbacService.getEffectiveAccess(req.authContext);
      res.json(access);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to resolve permissions');
    }
  });

  router.get('/org/profile', baseAuth, async (req, res) => {
    try {
      await rbacService.ensureBootstrappedMember(req.authContext);
      const oId = rbacService.orgKey(req.authContext);
      const org = await rbacService.store.getOrCreateOrg(req.authContext.appId, oId);
      res.json(org);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch organization profile');
    }
  });

  router.put('/org/profile', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const oId = rbacService.orgKey(req.authContext);
      const body = req.body || {};
      const patch = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 100);
      if (typeof body.timezone === 'string') patch.timezone = body.timezone;
      if (['private', 'team', 'organization'].includes(body.defaultVisibility)) patch.defaultVisibility = body.defaultVisibility;
      const updated = await rbacService.store.updateOrg(req.authContext.appId, oId, patch);
      await rbacService.recordAudit(req.authContext, {
        action: 'org.profile_updated',
        resourceType: 'organization',
        resourceId: oId,
        correlationId: corr(req),
        metadata: patch,
      });
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update organization profile');
    }
  });

  router.get('/org/members', baseAuth, rbacService.requirePermission('team:read'), async (req, res) => {
    try {
      await rbacService.ensureBootstrappedMember(req.authContext);
      const items = await rbacService.store.listMembers(req.authContext.appId, rbacService.orgKey(req.authContext));
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list members');
    }
  });

  router.put('/org/members/:memberId', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const updated = await rbacService.updateMember(req.authContext, req.params.memberId, req.body || {}, corr(req));
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update member');
    }
  });

  router.post('/org/transfer-ownership', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const result = await rbacService.transferOwnership(req.authContext, req.body?.targetMemberId, corr(req));
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to transfer ownership');
    }
  });

  router.get('/org/invitations', baseAuth, rbacService.requirePermission('team:read'), async (req, res) => {
    try {
      const items = (await rbacService.store.listInvitations(req.authContext.appId, rbacService.orgKey(req.authContext))).map(
        ({ tokenHash: _h, ...safe }) => safe,
      );
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list invitations');
    }
  });

  router.post('/org/invitations', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const created = await rbacService.inviteMember(req.authContext, req.body || {}, corr(req));
      res.status(201).json(created);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create invitation');
    }
  });

  router.post('/org/invitations/accept', baseAuth, async (req, res) => {
    try {
      const member = await rbacService.acceptInvitation(req.authContext, req.body?.token, corr(req));
      res.json(member);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to accept invitation');
    }
  });

  router.post('/org/invitations/:invitationId/revoke', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const updated = await rbacService.revokeInvitation(req.authContext, req.params.invitationId, corr(req));
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to revoke invitation');
    }
  });

  router.get('/teams', baseAuth, rbacService.requirePermission('team:read'), async (req, res) => {
    try {
      const items = await rbacService.store.listTeams(req.authContext.appId, rbacService.orgKey(req.authContext));
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list teams');
    }
  });

  router.post('/teams', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const oId = rbacService.orgKey(req.authContext);
      const body = req.body || {};
      const team = await rbacService.store.createTeam({
        teamId: `tm_${crypto.randomUUID()}`,
        appId: req.authContext.appId,
        orgId: oId,
        name: String(body.name || 'New Team').trim().slice(0, 80),
        description: String(body.description || '').trim().slice(0, 300),
        leadUserId: body.leadUserId || req.authContext.userId || null,
        memberUserIds: Array.isArray(body.memberUserIds) ? body.memberUserIds : [],
        resourceGrants: Array.isArray(body.resourceGrants) ? body.resourceGrants : [],
      });
      await rbacService.recordAudit(req.authContext, {
        action: 'team.created',
        resourceType: 'team',
        resourceId: team.teamId,
        correlationId: corr(req),
        metadata: { name: team.name },
      });
      res.status(201).json(team);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create team');
    }
  });

  router.put('/teams/:teamId', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const oId = rbacService.orgKey(req.authContext);
      const body = req.body || {};
      const patch = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 80);
      if (typeof body.description === 'string') patch.description = body.description.trim().slice(0, 300);
      if (Array.isArray(body.memberUserIds)) patch.memberUserIds = body.memberUserIds;
      if (Array.isArray(body.resourceGrants)) patch.resourceGrants = body.resourceGrants;
      const updated = await rbacService.store.updateTeam(req.authContext.appId, oId, req.params.teamId, patch);
      await rbacService.recordAudit(req.authContext, {
        action: 'team.updated',
        resourceType: 'team',
        resourceId: req.params.teamId,
        correlationId: corr(req),
      });
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update team');
    }
  });

  router.delete('/teams/:teamId', baseAuth, rbacService.requirePermission('team:write'), async (req, res) => {
    try {
      const oId = rbacService.orgKey(req.authContext);
      await rbacService.store.deleteTeam(req.authContext.appId, oId, req.params.teamId);
      await rbacService.recordAudit(req.authContext, {
        action: 'team.deleted',
        resourceType: 'team',
        resourceId: req.params.teamId,
        correlationId: corr(req),
      });
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete team');
    }
  });

  router.get('/audit-logs', baseAuth, rbacService.requirePermission('audit_logs:read'), async (req, res) => {
    try {
      const items = await rbacService.store.listAudits(req.authContext.appId, rbacService.orgKey(req.authContext), {
        action: req.query.action,
        resourceType: req.query.resourceType,
        limit: Math.min(200, Math.max(1, Number(req.query.limit || 100))),
      });
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list audit logs');
    }
  });
}

module.exports = { mountRbacRoutes };

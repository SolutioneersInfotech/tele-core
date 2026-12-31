const crypto = require('node:crypto');
const {
  OrganizationModel,
  OrgMemberModel,
  OrgInvitationModel,
  TeamModel,
  AuditLogModel,
} = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');

const ALL_DOMAINS = [
  'agents',
  'contacts',
  'campaigns',
  'inbound',
  'calls',
  'recordings',
  'transcripts',
  'analytics',
  'leads',
  'integrations',
  'automations',
  'api_keys',
  'webhooks',
  'billing',
  'team',
  'audit_logs',
];

const ALL_PERMISSIONS = ALL_DOMAINS.flatMap((d) => [`${d}:read`, `${d}:write`]);

const ROLE_DEFINITIONS = {
  owner: {
    id: 'owner',
    label: 'Owner',
    description: 'Full organizational control including ownership transfer, billing, team, and audit logs.',
    permissions: [...ALL_PERMISSIONS],
  },
  administrator: {
    id: 'administrator',
    label: 'Administrator',
    description: 'Full operational and team administration excluding ownership transfer.',
    permissions: [...ALL_PERMISSIONS],
  },
  manager: {
    id: 'manager',
    label: 'Manager',
    description: 'Manages agents, contacts, campaigns, inbound lines, leads, automations, and views analytics.',
    permissions: [
      'agents:read', 'agents:write', 'contacts:read', 'contacts:write', 'campaigns:read', 'campaigns:write',
      'inbound:read', 'inbound:write', 'calls:read', 'calls:write', 'recordings:read', 'transcripts:read',
      'analytics:read', 'leads:read', 'leads:write', 'integrations:read', 'automations:read', 'automations:write',
      'team:read', 'audit_logs:read',
    ],
  },
  campaign_operator: {
    id: 'campaign_operator',
    label: 'Campaign Operator',
    description: 'Operates outbound campaigns, contacts, calls, and lead follow-ups.',
    permissions: [
      'agents:read', 'contacts:read', 'contacts:write', 'campaigns:read', 'campaigns:write',
      'calls:read', 'calls:write', 'transcripts:read', 'analytics:read', 'leads:read', 'leads:write',
    ],
  },
  agent_designer: {
    id: 'agent_designer',
    label: 'Agent Designer',
    description: 'Designs AI agents, knowledge bases, inbound IVR, and post-call automations.',
    permissions: [
      'agents:read', 'agents:write', 'inbound:read', 'inbound:write', 'calls:read',
      'transcripts:read', 'automations:read', 'automations:write',
    ],
  },
  analyst: {
    id: 'analyst',
    label: 'Analyst',
    description: 'Read-only access to analytics, call history, transcripts, leads, and campaigns.',
    permissions: [
      'agents:read', 'contacts:read', 'campaigns:read', 'inbound:read', 'calls:read',
      'transcripts:read', 'analytics:read', 'leads:read',
    ],
  },
  billing_manager: {
    id: 'billing_manager',
    label: 'Billing Manager',
    description: 'Manages subscription plans, invoices, billing details, and usage analytics.',
    permissions: ['billing:read', 'billing:write', 'analytics:read', 'audit_logs:read'],
  },
  viewer: {
    id: 'viewer',
    label: 'Read-only Viewer',
    description: 'Read-only visibility across core operational dashboards without write privileges.',
    permissions: ['agents:read', 'contacts:read', 'campaigns:read', 'calls:read', 'analytics:read', 'leads:read'],
  },
};

const SENSITIVE_KEY_RE = /(secret|password|token|apikey|api_key|authtoken|authorization|credential|privatekey)/i;

function redactMetadata(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return obj;
  if (Array.isArray(obj)) return obj.slice(0, 20).map((v) => redactMetadata(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      out[k] = redactMetadata(v, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function orgKey(authContext) {
  return authContext.orgId || `personal_${authContext.userId || authContext.clientId || 'default'}`;
}

function createMemoryRbacStore() {
  const orgs = new Map();
  const members = new Map();
  const invitations = new Map();
  const teams = new Map();
  const audits = [];

  return {
    async getOrCreateOrg(appId, orgId, defaults = {}) {
      const k = `${appId}:${orgId}`;
      if (!orgs.has(k)) {
        orgs.set(k, {
          orgId,
          appId,
          name: defaults.name || `Organization ${orgId}`,
          slug: defaults.slug || orgId,
          domain: defaults.domain || null,
          timezone: defaults.timezone || 'Asia/Kolkata',
          defaultVisibility: 'organization',
          settings: {},
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
      return { ...orgs.get(k) };
    },
    async updateOrg(appId, orgId, patch) {
      const cur = await this.getOrCreateOrg(appId, orgId);
      const updated = { ...cur, ...patch, updatedAt: new Date().toISOString() };
      orgs.set(`${appId}:${orgId}`, updated);
      return { ...updated };
    },
    async upsertMember(doc) {
      const k = `${doc.appId}:${doc.orgId}:${doc.userId}`;
      const existing = members.get(k);
      const rec = {
        ...(existing || {}),
        ...doc,
        memberId: existing?.memberId || doc.memberId || `mem_${crypto.randomUUID()}`,
        updatedAt: new Date().toISOString(),
        createdAt: existing?.createdAt || new Date().toISOString(),
      };
      members.set(k, rec);
      return { ...rec };
    },
    async getMember(appId, orgId, userId) {
      const rec = members.get(`${appId}:${orgId}:${userId}`);
      return rec ? { ...rec } : null;
    },
    async getMemberById(appId, orgId, memberId) {
      for (const m of members.values()) {
        if (m.appId === appId && m.orgId === orgId && m.memberId === memberId) return { ...m };
      }
      return null;
    },
    async listMembers(appId, orgId) {
      return [...members.values()].filter((m) => m.appId === appId && m.orgId === orgId && m.status !== 'removed');
    },
    async countActiveOwners(appId, orgId) {
      return [...members.values()].filter((m) => m.appId === appId && m.orgId === orgId && m.role === 'owner' && m.status === 'active').length;
    },
    async createInvitation(doc) {
      const rec = { ...doc, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      invitations.set(rec.invitationId, rec);
      return { ...rec };
    },
    async listInvitations(appId, orgId) {
      return [...invitations.values()]
        .filter((i) => i.appId === appId && i.orgId === orgId)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    async findInvitationByTokenHash(tokenHash) {
      for (const inv of invitations.values()) {
        if (inv.tokenHash === tokenHash) return { ...inv };
      }
      return null;
    },
    async getInvitation(appId, orgId, invitationId) {
      const inv = invitations.get(invitationId);
      if (!inv || inv.appId !== appId || inv.orgId !== orgId) return null;
      return { ...inv };
    },
    async updateInvitation(invitationId, patch) {
      const inv = invitations.get(invitationId);
      if (!inv) return null;
      const updated = { ...inv, ...patch, updatedAt: new Date().toISOString() };
      invitations.set(invitationId, updated);
      return { ...updated };
    },
    async createTeam(doc) {
      const rec = { ...doc, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      teams.set(rec.teamId, rec);
      return { ...rec };
    },
    async listTeams(appId, orgId) {
      return [...teams.values()].filter((t) => t.appId === appId && t.orgId === orgId);
    },
    async getTeam(appId, orgId, teamId) {
      const t = teams.get(teamId);
      if (!t || t.appId !== appId || t.orgId !== orgId) return null;
      return { ...t };
    },
    async updateTeam(appId, orgId, teamId, patch) {
      const t = await this.getTeam(appId, orgId, teamId);
      if (!t) throw new AuthPolicyError(404, 'not_found', 'Team not found');
      const updated = { ...t, ...patch, updatedAt: new Date().toISOString() };
      teams.set(teamId, updated);
      return { ...updated };
    },
    async deleteTeam(appId, orgId, teamId) {
      const t = await this.getTeam(appId, orgId, teamId);
      if (!t) throw new AuthPolicyError(404, 'not_found', 'Team not found');
      teams.delete(teamId);
    },
    async appendAudit(doc) {
      const rec = { ...doc, createdAt: new Date().toISOString() };
      audits.unshift(rec);
      return { ...rec };
    },
    async listAudits(appId, orgId, { action, resourceType, limit = 100 } = {}) {
      return audits
        .filter(
          (a) =>
            a.appId === appId &&
            (a.orgId || null) === (orgId || null) &&
            (!action || a.action === action) &&
            (!resourceType || a.resourceType === resourceType),
        )
        .slice(0, limit);
    },
    clear() {
      orgs.clear();
      members.clear();
      invitations.clear();
      teams.clear();
      audits.length = 0;
    },
  };
}

function createMongoRbacStore() {
  return {
    async getOrCreateOrg(appId, orgId, defaults = {}) {
      return OrganizationModel.findOneAndUpdate(
        { appId, orgId },
        {
          $setOnInsert: {
            orgId,
            appId,
            name: defaults.name || `Organization ${orgId}`,
            slug: defaults.slug || orgId,
            timezone: defaults.timezone || 'Asia/Kolkata',
            defaultVisibility: 'organization',
          },
        },
        { upsert: true, new: true },
      ).lean();
    },
    async updateOrg(appId, orgId, patch) {
      await this.getOrCreateOrg(appId, orgId);
      return OrganizationModel.findOneAndUpdate({ appId, orgId }, { $set: patch }, { new: true }).lean();
    },
    async upsertMember(doc) {
      const { memberId: providedId, joinedAt: _j, _id: _oid, createdAt: _c, updatedAt: _u, ...setFields } = doc;
      const memberId = providedId || `mem_${crypto.randomUUID()}`;
      return OrgMemberModel.findOneAndUpdate(
        { appId: doc.appId, orgId: doc.orgId, userId: doc.userId },
        { $set: setFields, $setOnInsert: { memberId, joinedAt: new Date() } },
        { upsert: true, new: true },
      ).lean();
    },
    async getMember(appId, orgId, userId) {
      return OrgMemberModel.findOne({ appId, orgId, userId }).lean();
    },
    async getMemberById(appId, orgId, memberId) {
      return OrgMemberModel.findOne({ appId, orgId, memberId }).lean();
    },
    async listMembers(appId, orgId) {
      return OrgMemberModel.find({ appId, orgId, status: { $ne: 'removed' } }).sort({ createdAt: 1 }).lean();
    },
    async countActiveOwners(appId, orgId) {
      return OrgMemberModel.countDocuments({ appId, orgId, role: 'owner', status: 'active' });
    },
    async createInvitation(doc) {
      return (await OrgInvitationModel.create(doc)).toObject();
    },
    async listInvitations(appId, orgId) {
      return OrgInvitationModel.find({ appId, orgId }).sort({ createdAt: -1 }).lean();
    },
    async findInvitationByTokenHash(tokenHash) {
      return OrgInvitationModel.findOne({ tokenHash }).lean();
    },
    async getInvitation(appId, orgId, invitationId) {
      return OrgInvitationModel.findOne({ appId, orgId, invitationId }).lean();
    },
    async updateInvitation(invitationId, patch) {
      return OrgInvitationModel.findOneAndUpdate({ invitationId }, { $set: patch }, { new: true }).lean();
    },
    async createTeam(doc) {
      return (await TeamModel.create(doc)).toObject();
    },
    async listTeams(appId, orgId) {
      return TeamModel.find({ appId, orgId }).sort({ createdAt: 1 }).lean();
    },
    async getTeam(appId, orgId, teamId) {
      return TeamModel.findOne({ appId, orgId, teamId }).lean();
    },
    async updateTeam(appId, orgId, teamId, patch) {
      const updated = await TeamModel.findOneAndUpdate({ appId, orgId, teamId }, { $set: patch }, { new: true }).lean();
      if (!updated) throw new AuthPolicyError(404, 'not_found', 'Team not found');
      return updated;
    },
    async deleteTeam(appId, orgId, teamId) {
      const res = await TeamModel.deleteOne({ appId, orgId, teamId });
      if (!res.deletedCount) throw new AuthPolicyError(404, 'not_found', 'Team not found');
    },
    async appendAudit(doc) {
      return (await AuditLogModel.create(doc)).toObject();
    },
    async listAudits(appId, orgId, { action, resourceType, limit = 100 } = {}) {
      const q = { appId, orgId: orgId || null };
      if (action) q.action = action;
      if (resourceType) q.resourceType = resourceType;
      return AuditLogModel.find(q).sort({ createdAt: -1 }).limit(limit).lean();
    },
  };
}

function createRbacService(deps = {}) {
  const store = deps.store || (process.env.MONGODB_URI ? createMongoRbacStore() : createMemoryRbacStore());

  async function recordAudit(authContext, { action, resourceType, resourceId = null, result = 'success', correlationId = null, metadata = {} }) {
    return store.appendAudit({
      auditId: `aud_${crypto.randomUUID()}`,
      appId: authContext?.appId || 'tele-core',
      orgId: authContext ? orgKey(authContext) : null,
      actorUserId: authContext?.userId || authContext?.clientId || 'system',
      actorType: authContext?.flow === 'api_key' ? 'api_key' : authContext?.flow === 'service' ? 'service' : 'user',
      action,
      resourceType,
      resourceId,
      result,
      correlationId,
      metadata: redactMetadata(metadata),
    });
  }

  async function getEffectiveAccess(authContext) {
    const oId = orgKey(authContext);
    if (authContext.flow === 'service') {
      return { role: 'administrator', status: 'active', permissions: [...ALL_PERMISSIONS], orgId: oId, teamIds: [] };
    }
    const member = authContext.userId ? await store.getMember(authContext.appId, oId, authContext.userId) : null;
    if (member) {
      if (member.status !== 'active') {
        return { role: member.role, status: member.status, permissions: [], orgId: oId, teamIds: member.teamIds || [], explicitMember: true };
      }
      const rolePerms = ROLE_DEFINITIONS[member.role]?.permissions || [];
      return {
        role: member.role,
        status: member.status,
        permissions: [...new Set([...rolePerms, ...(member.customPermissions || [])])],
        orgId: oId,
        teamIds: member.teamIds || [],
        explicitMember: true,
      };
    }
    // Backward compatibility: existing standalone/OIDC users without explicit OrgMember row inherit admin/owner if JWT has admin, else manager
    const fallbackRole = authContext.isAdmin ? 'owner' : 'manager';
    return {
      role: fallbackRole,
      status: 'active',
      permissions: [...ROLE_DEFINITIONS[fallbackRole].permissions],
      orgId: oId,
      teamIds: [],
      explicitMember: false,
    };
  }

  async function assertPermission(authContext, permission, correlationId = null) {
    const access = await getEffectiveAccess(authContext);
    if (access.status !== 'active') {
      await recordAudit(authContext, { action: `permission.denied:${permission}`, resourceType: 'rbac', result: 'denied', correlationId });
      throw new AuthPolicyError(403, 'member_suspended', 'Organization membership is suspended or removed.');
    }
    if (!access.permissions.includes(permission)) {
      await recordAudit(authContext, { action: `permission.denied:${permission}`, resourceType: 'rbac', result: 'denied', correlationId });
      throw new AuthPolicyError(403, 'insufficient_org_permission', `Missing required permission: ${permission}`);
    }
    return access;
  }

  function requirePermission(permission) {
    return async (req, res, next) => {
      try {
        req.orgAccess = await assertPermission(req.authContext, permission, req.headers?.['x-correlation-id'] || null);
        return next();
      } catch (err) {
        if (err instanceof AuthPolicyError) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        return res.status(500).json({ code: 'internal_error', message: 'Authorization check failed' });
      }
    };
  }

  async function ensureBootstrappedMember(authContext) {
    if (!authContext.isAdmin) return;
    const oId = orgKey(authContext);
    const existing = await store.listMembers(authContext.appId, oId);
    if (existing.length === 0 && authContext.userId) {
      await store.getOrCreateOrg(authContext.appId, oId);
      await store.upsertMember({
        appId: authContext.appId,
        orgId: oId,
        userId: authContext.userId,
        email: authContext.email || null,
        displayName: authContext.name || authContext.userId,
        role: 'owner',
        status: 'active',
      });
    }
  }

  async function inviteMember(authContext, { email, role = 'viewer', teamIds = [], expiresInDays = 7 }, correlationId = null) {
    await ensureBootstrappedMember(authContext);
    if (!email || !String(email).includes('@')) {
      throw new AuthPolicyError(400, 'invalid_email', 'Valid email address is required.');
    }
    if (!ROLE_DEFINITIONS[role]) {
      throw new AuthPolicyError(400, 'invalid_role', `Unknown role: ${role}`);
    }
    const oId = orgKey(authContext);
    const rawToken = `inv_${crypto.randomBytes(24).toString('hex')}`;
    const inv = await store.createInvitation({
      invitationId: `invi_${crypto.randomUUID()}`,
      appId: authContext.appId,
      orgId: oId,
      email: String(email).trim().toLowerCase(),
      role,
      teamIds: Array.isArray(teamIds) ? teamIds : [],
      tokenHash: hashToken(rawToken),
      status: 'pending',
      invitedBy: authContext.userId || 'admin',
      expiresAt: new Date(Date.now() + Math.max(1, Math.min(30, Number(expiresInDays))) * 86400 * 1000),
    });
    await recordAudit(authContext, {
      action: 'member.invited',
      resourceType: 'invitation',
      resourceId: inv.invitationId,
      correlationId,
      metadata: { email: inv.email, role },
    });
    const { tokenHash: _h, ...safe } = inv;
    return { ...safe, inviteToken: rawToken };
  }

  async function acceptInvitation(authContext, rawToken, correlationId = null) {
    if (!rawToken) throw new AuthPolicyError(400, 'missing_token', 'Invitation token is required.');
    const inv = await store.findInvitationByTokenHash(hashToken(rawToken));
    if (!inv || inv.status !== 'pending') {
      throw new AuthPolicyError(404, 'invalid_invitation', 'Invitation is invalid or no longer active.');
    }
    if (new Date(inv.expiresAt).getTime() <= Date.now()) {
      await store.updateInvitation(inv.invitationId, { status: 'expired' });
      throw new AuthPolicyError(410, 'invitation_expired', 'Invitation has expired.');
    }
    if (inv.appId !== authContext.appId) {
      throw new AuthPolicyError(403, 'cross_app_forbidden', 'Invitation belongs to another application.');
    }
    const existingMember = await store.getMember(inv.appId, inv.orgId, authContext.userId);
    if (existingMember) {
      if (existingMember.status === 'suspended') {
        throw new AuthPolicyError(403, 'member_suspended', 'Suspended members cannot reactivate via invitation.');
      }
      if (existingMember.role === 'owner' && inv.role !== 'owner') {
        const owners = await store.countActiveOwners(inv.appId, inv.orgId);
        if (owners <= 1) {
          throw new AuthPolicyError(409, 'last_owner_protected', 'Sole owner cannot accept a lower-role invitation.');
        }
      }
    }
    const member = await store.upsertMember({
      appId: inv.appId,
      orgId: inv.orgId,
      userId: authContext.userId,
      email: authContext.email || inv.email,
      displayName: authContext.name || inv.email,
      role: inv.role,
      teamIds: inv.teamIds || [],
      status: 'active',
      invitedBy: inv.invitedBy,
    });
    await store.updateInvitation(inv.invitationId, {
      status: 'accepted',
      acceptedBy: authContext.userId,
      acceptedAt: new Date(),
    });
    await recordAudit(
      { ...authContext, orgId: inv.orgId },
      { action: 'member.joined', resourceType: 'member', resourceId: member.memberId, correlationId, metadata: { role: inv.role } },
    );
    return member;
  }

  async function revokeInvitation(authContext, invitationId, correlationId = null) {
    const oId = orgKey(authContext);
    const inv = await store.getInvitation(authContext.appId, oId, invitationId);
    if (!inv) throw new AuthPolicyError(404, 'not_found', 'Invitation not found.');
    const updated = await store.updateInvitation(invitationId, { status: 'revoked' });
    await recordAudit(authContext, { action: 'invitation.revoked', resourceType: 'invitation', resourceId: invitationId, correlationId });
    return updated;
  }

  async function updateMember(authContext, memberId, patch = {}, correlationId = null) {
    await ensureBootstrappedMember(authContext);
    const oId = orgKey(authContext);
    const target = await store.getMemberById(authContext.appId, oId, memberId);
    if (!target) throw new AuthPolicyError(404, 'not_found', 'Member not found.');

    const nextRole = patch.role !== undefined ? patch.role : target.role;
    const nextStatus = patch.status !== undefined ? patch.status : target.status;
    if (!ROLE_DEFINITIONS[nextRole]) {
      throw new AuthPolicyError(400, 'invalid_role', `Unknown role: ${nextRole}`);
    }
    if (!['active', 'suspended', 'removed'].includes(nextStatus)) {
      throw new AuthPolicyError(400, 'invalid_status', `Invalid member status: ${nextStatus}`);
    }

    // Last-owner protection
    if (target.role === 'owner' && target.status === 'active' && (nextRole !== 'owner' || nextStatus !== 'active')) {
      const owners = await store.countActiveOwners(authContext.appId, oId);
      if (owners <= 1) {
        throw new AuthPolicyError(409, 'last_owner_protected', 'Cannot demote, suspend, or remove the last active organization owner.');
      }
    }

    const updated = await store.upsertMember({
      ...target,
      role: nextRole,
      status: nextStatus,
      teamIds: Array.isArray(patch.teamIds) ? patch.teamIds : target.teamIds,
    });
    await recordAudit(authContext, {
      action: 'member.updated',
      resourceType: 'member',
      resourceId: memberId,
      correlationId,
      metadata: { role: nextRole, status: nextStatus },
    });
    return updated;
  }

  async function transferOwnership(authContext, targetMemberId, correlationId = null) {
    await ensureBootstrappedMember(authContext);
    const oId = orgKey(authContext);
    const actor = await store.getMember(authContext.appId, oId, authContext.userId);
    if (!actor || actor.role !== 'owner' || actor.status !== 'active') {
      throw new AuthPolicyError(403, 'owner_required', 'Only an active owner can transfer ownership.');
    }
    const target = await store.getMemberById(authContext.appId, oId, targetMemberId);
    if (!target || target.status !== 'active') {
      throw new AuthPolicyError(404, 'not_found', 'Target active member not found.');
    }
    if (target.userId === actor.userId) {
      throw new AuthPolicyError(400, 'cannot_transfer_to_self', 'Cannot transfer ownership to yourself.');
    }
    const newOwner = await store.upsertMember({ ...target, role: 'owner' });
    const prevOwner = await store.upsertMember({ ...actor, role: 'administrator' });
    await recordAudit(authContext, {
      action: 'org.ownership_transferred',
      resourceType: 'organization',
      resourceId: oId,
      correlationId,
      metadata: { newOwnerUserId: newOwner.userId },
    });
    return { newOwner, previousOwner: prevOwner };
  }

  return {
    store,
    ROLE_DEFINITIONS,
    ALL_DOMAINS,
    ALL_PERMISSIONS,
    redactMetadata,
    recordAudit,
    getEffectiveAccess,
    assertPermission,
    requirePermission,
    ensureBootstrappedMember,
    inviteMember,
    acceptInvitation,
    revokeInvitation,
    updateMember,
    transferOwnership,
    orgKey,
  };
}

module.exports = {
  ALL_DOMAINS,
  ALL_PERMISSIONS,
  ROLE_DEFINITIONS,
  redactMetadata,
  createMemoryRbacStore,
  createMongoRbacStore,
  createRbacService,
};

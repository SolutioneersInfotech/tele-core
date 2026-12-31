const crypto = require('node:crypto');
const { WorkflowModel, WorkflowExecutionModel } = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { assertResourceAccess } = require('./saasStore');

const SUPPORTED_TRIGGERS = [
  'call.completed',
  'call.failed',
  'lead.qualified',
  'customer.interested',
  'callback.requested',
  'contact.opted_out',
  'campaign.completed',
  'recording.available',
  'scheduled',
];

const SUPPORTED_ACTIONS = [
  'crm_upsert_lead',
  'add_contact_tags',
  'schedule_callback',
  'create_followup_task',
  'send_email',
  'send_whatsapp',
  'trigger_webhook',
  'update_lead_status',
  'assign_team_member',
];

const MAX_TRIGGER_DEPTH = 3;

function getField(obj, path) {
  if (!obj || !path) return undefined;
  return String(path)
    .split('.')
    .reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), obj);
}

function evaluateConditions(conditions = [], payload = {}) {
  for (const cond of conditions) {
    if (!cond || !cond.field) continue;
    const actual = getField(payload, cond.field);
    const op = cond.operator || 'eq';
    const expected = cond.value;

    if (op === 'eq' && actual !== expected) return false;
    if (op === 'neq' && actual === expected) return false;
    if (op === 'contains') {
      if (Array.isArray(actual)) {
        if (!actual.includes(expected)) return false;
      } else if (!String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase())) {
        return false;
      }
    }
    if (op === 'in' && (!Array.isArray(expected) || !expected.includes(actual))) return false;
    if (op === 'exists' && (actual === undefined || actual === null || actual === '')) return false;
    if (op === 'gt' && !(Number(actual) > Number(expected))) return false;
    if (op === 'lt' && !(Number(actual) < Number(expected))) return false;
  }
  return true;
}

function scopeFilter(authContext) {
  const f = { appId: authContext.appId, orgId: authContext.orgId || null };
  if (authContext.flow === 'user' && !authContext.isAdmin) {
    f.ownerUserId = authContext.userId;
  }
  return f;
}

function createMemoryWorkflowStore() {
  const workflows = new Map();
  const executions = new Map();
  const dedupeKeys = new Set();

  return {
    async createWorkflow(doc) {
      const now = new Date().toISOString();
      const rec = { ...doc, createdAt: now, updatedAt: now };
      workflows.set(rec.workflowId, rec);
      return rec;
    },
    async listWorkflows(authContext) {
      return [...workflows.values()]
        .filter((w) => w.appId === authContext.appId && (w.orgId || null) === (authContext.orgId || null) && (authContext.isAdmin || authContext.flow !== 'user' || w.ownerUserId === authContext.userId))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    async getWorkflow(workflowId, authContext) {
      const rec = workflows.get(workflowId);
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Workflow not found');
      if (authContext) assertResourceAccess(authContext, rec, 'workflow');
      return rec;
    },
    async updateWorkflow(workflowId, authContext, patch) {
      const rec = await this.getWorkflow(workflowId, authContext);
      const updated = { ...rec, ...patch, updatedAt: new Date().toISOString() };
      workflows.set(workflowId, updated);
      return updated;
    },
    async deleteWorkflow(workflowId, authContext) {
      await this.getWorkflow(workflowId, authContext);
      workflows.delete(workflowId);
    },
    async findPublishedByEvent(appId, orgId, eventType) {
      return [...workflows.values()].filter(
        (w) =>
          w.appId === appId &&
          (w.orgId || null) === (orgId || null) &&
          w.status === 'published' &&
          w.enabled === true &&
          w.trigger?.type === eventType,
      );
    },
    async enqueueExecution(doc) {
      if (doc.dedupeKey && dedupeKeys.has(doc.dedupeKey)) {
        return { duplicate: true, execution: null };
      }
      if (doc.dedupeKey) dedupeKeys.add(doc.dedupeKey);
      const now = new Date().toISOString();
      const rec = { ...doc, createdAt: now, updatedAt: now };
      executions.set(rec.executionId, rec);
      return { duplicate: false, execution: rec };
    },
    async claimNextExecution(workerId, leaseMs = 60000) {
      const now = Date.now();
      for (const ex of executions.values()) {
        const runnable =
          (ex.status === 'pending' && new Date(ex.nextRunAt).getTime() <= now) ||
          (ex.status === 'claimed' && ex.leaseExpiresAt && new Date(ex.leaseExpiresAt).getTime() <= now);
        if (runnable) {
          ex.status = 'claimed';
          ex.leaseOwner = workerId;
          ex.leaseExpiresAt = new Date(now + leaseMs).toISOString();
          ex.attempts = Number(ex.attempts || 0) + 1;
          ex.startedAt = ex.startedAt || new Date(now).toISOString();
          ex.updatedAt = new Date(now).toISOString();
          return { ...ex };
        }
      }
      return null;
    },
    async getExecution(executionId, authContext) {
      const rec = executions.get(executionId);
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Workflow execution not found');
      if (authContext) assertResourceAccess(authContext, rec, 'workflow');
      return rec;
    },
    async updateExecution(executionId, patch) {
      const rec = executions.get(executionId);
      if (!rec) return null;
      const updated = { ...rec, ...patch, updatedAt: new Date().toISOString() };
      executions.set(executionId, updated);
      return updated;
    },
    async listExecutions(authContext, { workflowId, status, limit = 50 } = {}) {
      return [...executions.values()]
        .filter(
          (e) =>
            e.appId === authContext.appId &&
            (e.orgId || null) === (authContext.orgId || null) &&
            (!workflowId || e.workflowId === workflowId) &&
            (!status || e.status === status),
        )
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .slice(0, limit);
    },
    clear() {
      workflows.clear();
      executions.clear();
      dedupeKeys.clear();
    },
  };
}

function createMongoWorkflowStore() {
  return {
    async createWorkflow(doc) {
      return (await WorkflowModel.create(doc)).toObject();
    },
    async listWorkflows(authContext) {
      return WorkflowModel.find(scopeFilter(authContext)).sort({ createdAt: -1 }).lean();
    },
    async getWorkflow(workflowId, authContext) {
      const rec = await WorkflowModel.findOne({ workflowId }).lean();
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Workflow not found');
      if (authContext) assertResourceAccess(authContext, rec, 'workflow');
      return rec;
    },
    async updateWorkflow(workflowId, authContext, patch) {
      await this.getWorkflow(workflowId, authContext);
      return WorkflowModel.findOneAndUpdate({ workflowId }, { $set: patch }, { new: true }).lean();
    },
    async deleteWorkflow(workflowId, authContext) {
      await this.getWorkflow(workflowId, authContext);
      await WorkflowModel.deleteOne({ workflowId });
    },
    async findPublishedByEvent(appId, orgId, eventType) {
      return WorkflowModel.find({
        appId,
        orgId: orgId || null,
        status: 'published',
        enabled: true,
        'trigger.type': eventType,
      }).lean();
    },
    async enqueueExecution(doc) {
      try {
        const created = (await WorkflowExecutionModel.create(doc)).toObject();
        return { duplicate: false, execution: created };
      } catch (err) {
        if (err?.code === 11000) return { duplicate: true, execution: null };
        throw err;
      }
    },
    async claimNextExecution(workerId, leaseMs = 60000) {
      const now = new Date();
      return WorkflowExecutionModel.findOneAndUpdate(
        {
          $or: [
            { status: 'pending', nextRunAt: { $lte: now } },
            { status: 'claimed', leaseExpiresAt: { $lte: now } },
          ],
        },
        {
          $set: { status: 'claimed', leaseOwner: workerId, leaseExpiresAt: new Date(now.getTime() + leaseMs) },
          $inc: { attempts: 1 },
        },
        { new: true, sort: { nextRunAt: 1 } },
      ).lean();
    },
    async getExecution(executionId, authContext) {
      const rec = await WorkflowExecutionModel.findOne({ executionId }).lean();
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Workflow execution not found');
      if (authContext) assertResourceAccess(authContext, rec, 'workflow');
      return rec;
    },
    async updateExecution(executionId, patch) {
      return WorkflowExecutionModel.findOneAndUpdate({ executionId }, { $set: patch }, { new: true }).lean();
    },
    async listExecutions(authContext, { workflowId, status, limit = 50 } = {}) {
      const q = { appId: authContext.appId, orgId: authContext.orgId || null };
      if (workflowId) q.workflowId = workflowId;
      if (status) q.status = status;
      return WorkflowExecutionModel.find(q).sort({ createdAt: -1 }).limit(limit).lean();
    },
  };
}

function createWorkflowService(deps = {}) {
  const store = deps.store || (process.env.MONGODB_URI ? createMongoWorkflowStore() : createMemoryWorkflowStore());
  const saasStore = deps.saasStore;
  const intelligenceStore = deps.intelligenceStore;
  const integrationService = deps.integrationService;
  const webhookService = deps.webhookService;
  const workerId = `wf_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;

  function validateWorkflowInput(body = {}) {
    const triggerType = body.trigger?.type;
    if (!SUPPORTED_TRIGGERS.includes(triggerType)) {
      throw new AuthPolicyError(400, 'invalid_trigger', `Unsupported trigger: ${triggerType}`);
    }
    const actions = Array.isArray(body.actions) ? body.actions : [];
    if (actions.length === 0) {
      throw new AuthPolicyError(400, 'missing_actions', 'At least one workflow action is required');
    }
    for (const a of actions) {
      if (!SUPPORTED_ACTIONS.includes(a.type)) {
        throw new AuthPolicyError(400, 'invalid_action', `Unsupported workflow action: ${a.type}`);
      }
    }
  }

  async function executeActions(workflow, execution, dryRun = false) {
    const maxActions = Number(workflow.executionBudget?.maxActionsPerRun || 10);
    const sourceActions = Array.isArray(execution.actionsSnapshot) && execution.actionsSnapshot.length > 0
      ? execution.actionsSnapshot
      : (workflow.actions || []);
    const actions = sourceActions.slice(0, maxActions);
    const ctx = {
      flow: 'user',
      appId: execution.appId,
      orgId: execution.orgId || null,
      userId: execution.ownerUserId || workflow.ownerUserId || 'workflow-engine',
      isAdmin: Boolean(execution.ownerIsAdmin),
    };
    const results = [];

    for (const action of actions) {
      const cfg = action.config || {};
      if (dryRun) {
        results.push({ actionType: action.type, status: 'simulated', config: cfg });
        continue;
      }

      if (action.type === 'add_contact_tags' && saasStore && execution.payload?.contactId) {
        const contact = await saasStore.getContact(execution.payload.contactId, ctx).catch(() => null);
        if (contact) {
          const tags = [...new Set([...(contact.tags || []), ...(Array.isArray(cfg.tags) ? cfg.tags : [cfg.tag].filter(Boolean))])];
          await saasStore.updateContact(contact.contactId, ctx, { tags });
        }
        results.push({ actionType: action.type, status: 'ok' });
      } else if ((action.type === 'update_lead_status' || action.type === 'schedule_callback' || action.type === 'create_followup_task' || action.type === 'assign_team_member') && intelligenceStore) {
        const phone = execution.payload?.phone || execution.payload?.toNumber || execution.payload?.fromNumber;
        if (phone) {
          const patch = {};
          if (action.type === 'update_lead_status' && cfg.status) patch.qualificationStatus = cfg.status;
          if (action.type === 'schedule_callback') {
            patch.qualificationStatus = 'callback_requested';
            patch.followUpDate = new Date(Date.now() + Number(cfg.offsetMinutes || 60) * 60 * 1000).toISOString();
          }
          if (action.type === 'create_followup_task' && cfg.note) {
            patch.lastSummary = String(cfg.note);
          }
          if (action.type === 'assign_team_member' && cfg.assigneeUserId) {
            patch.ownerUserId = String(cfg.assigneeUserId);
          }
          await intelligenceStore.upsertLeadByPhone(execution.appId, execution.orgId || null, phone, patch);
        }
        results.push({ actionType: action.type, status: 'ok' });
      } else if (action.type === 'crm_upsert_lead' && integrationService && cfg.connectionId) {
        const sync = await integrationService.syncConnection(ctx, cfg.connectionId, {
          direction: 'export',
          entityType: 'leads',
          dryRun: false,
        });
        results.push({ actionType: action.type, status: 'ok', syncRunId: sync.syncRunId });
      } else if ((action.type === 'send_email' || action.type === 'send_whatsapp') && integrationService && cfg.connectionId) {
        const channel = action.type === 'send_email' ? 'email' : 'whatsapp';
        const dispatch = await integrationService.sendChannelMessage(ctx, {
          connectionId: cfg.connectionId,
          channel,
          recipient: execution.payload?.email || execution.payload?.phone || cfg.recipient,
          templateId: cfg.templateId,
          variables: execution.payload || {},
          channelConsent: execution.payload?.channelConsent || {},
          dryRun: false,
        });
        results.push({ actionType: action.type, status: dispatch.status, dispatchId: dispatch.dispatchId });
      } else if (action.type === 'trigger_webhook' && webhookService && typeof webhookService.enqueueEvent === 'function') {
        await webhookService.enqueueEvent(
          cfg.eventType || execution.triggerEvent,
          { ...execution.payload, appId: execution.appId, orgId: execution.orgId || null, workflowId: workflow.workflowId },
        );
        results.push({ actionType: action.type, status: 'ok' });
      } else {
        results.push({ actionType: action.type, status: 'skipped_unconfigured' });
      }
    }
    return results;
  }

  async function dispatchEvent(tenantScope, eventType, payload = {}) {
    const depth = Number(payload._triggerDepth || 0);
    if (depth >= MAX_TRIGGER_DEPTH) {
      return { triggered: 0, reason: 'circular_trigger_limit' };
    }
    const workflows = await store.findPublishedByEvent(tenantScope.appId, tenantScope.orgId || null, eventType);
    const todayKey = new Date().toISOString().slice(0, 10);
    let triggered = 0;

    for (const wf of workflows) {
      if (!evaluateConditions(wf.conditions || [], payload)) continue;

      const runsToday = wf.runsDayKey === todayKey ? Number(wf.runsToday || 0) : 0;
      const maxRuns = Number(wf.executionBudget?.maxRunsPerDay || 500);
      if (runsToday >= maxRuns) continue;

      const delaySec = Math.max(0, Number(wf.actions?.[0]?.delaySeconds || 0));
      const needsApproval = (wf.actions || []).some((a) => a.requireApproval === true);
      const sourceId = payload.voiceSessionId || payload.campaignId || payload.leadId || payload.eventId || crypto.randomUUID();
      const dedupeKey = `${wf.workflowId}:${eventType}:${sourceId}`;

      const { duplicate } = await store.enqueueExecution({
        executionId: `wfe_${crypto.randomUUID()}`,
        workflowId: wf.workflowId,
        workflowVersion: wf.version || 1,
        appId: wf.appId,
        orgId: wf.orgId || null,
        ownerUserId: wf.ownerUserId || null,
        ownerIsAdmin: Boolean(wf.ownerIsAdmin),
        actionsSnapshot: JSON.parse(JSON.stringify(wf.actions || [])),
        triggerEvent: eventType,
        dedupeKey,
        triggerDepth: depth + 1,
        status: needsApproval ? 'awaiting_approval' : 'pending',
        dryRun: false,
        payload,
        actionResults: [],
        attempts: 0,
        maxAttempts: 3,
        nextRunAt: new Date(Date.now() + delaySec * 1000),
      });

      if (!duplicate) {
        triggered += 1;
        await store.updateWorkflow(wf.workflowId, null, { runsDayKey: todayKey, runsToday: runsToday + 1 });
      }
    }
    return { triggered };
  }

  async function processOne() {
    const execution = await store.claimNextExecution(workerId, 60000);
    if (!execution) return null;
    try {
      const workflow = await store.getWorkflow(execution.workflowId, null);
      const results = await executeActions(workflow, execution, false);
      return await store.updateExecution(execution.executionId, {
        status: 'completed',
        actionResults: results,
        leaseOwner: null,
        leaseExpiresAt: null,
        completedAt: new Date(),
      });
    } catch (err) {
      const dead = Number(execution.attempts || 1) >= Number(execution.maxAttempts || 3);
      const backoffMs = Math.min(300000, 5000 * Math.pow(2, Number(execution.attempts || 1)));
      return await store.updateExecution(execution.executionId, {
        status: dead ? 'dead_letter' : 'pending',
        lastError: err?.message || 'Workflow execution failed',
        leaseOwner: null,
        leaseExpiresAt: null,
        nextRunAt: new Date(Date.now() + backoffMs),
      });
    }
  }

  async function simulateWorkflow(authContext, workflowId, samplePayload = {}) {
    const wf = await store.getWorkflow(workflowId, authContext);
    const matched = evaluateConditions(wf.conditions || [], samplePayload);
    const actionResults = matched ? await executeActions(wf, { appId: wf.appId, orgId: wf.orgId, payload: samplePayload }, true) : [];
    const { execution } = await store.enqueueExecution({
      executionId: `wfe_${crypto.randomUUID()}`,
      workflowId: wf.workflowId,
      workflowVersion: wf.version || 1,
      appId: wf.appId,
      orgId: wf.orgId || null,
      ownerUserId: authContext.userId || null,
      triggerEvent: wf.trigger?.type || 'manual_test',
      triggerDepth: 0,
      status: 'dry_run',
      dryRun: true,
      payload: samplePayload,
      actionResults,
      attempts: 1,
      maxAttempts: 1,
      completedAt: new Date(),
    });
    return { matched, actionResults, execution };
  }

  function startWorker(pollMs = 5000) {
    const timer = setInterval(() => {
      processOne().catch(() => {});
    }, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
    return { stop: () => clearInterval(timer) };
  }

  return {
    store,
    SUPPORTED_TRIGGERS,
    SUPPORTED_ACTIONS,
    dispatchEvent,
    processOne,
    simulateWorkflow,
    startWorker,
    async createWorkflow(authContext, body = {}) {
      validateWorkflowInput(body);
      return store.createWorkflow({
        workflowId: `wf_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        ownerIsAdmin: Boolean(authContext.isAdmin),
        name: String(body.name || 'Untitled Workflow').trim().slice(0, 100),
        description: String(body.description || '').trim().slice(0, 500),
        status: body.publish ? 'published' : 'draft',
        version: 1,
        enabled: Boolean(body.publish),
        trigger: body.trigger,
        conditions: Array.isArray(body.conditions) ? body.conditions : [],
        actions: body.actions.map((a, idx) => ({ actionId: a.actionId || `act_${idx + 1}`, ...a })),
        executionBudget: {
          maxRunsPerDay: Math.max(1, Math.min(10000, Number(body.executionBudget?.maxRunsPerDay || 500))),
          maxActionsPerRun: Math.max(1, Math.min(20, Number(body.executionBudget?.maxActionsPerRun || 10))),
        },
      });
    },
    async updateWorkflow(authContext, workflowId, body = {}) {
      const existing = await store.getWorkflow(workflowId, authContext);
      const patch = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 100);
      if (typeof body.description === 'string') patch.description = body.description.trim().slice(0, 500);
      if (body.trigger) {
        validateWorkflowInput({ trigger: body.trigger, actions: body.actions || existing.actions });
        patch.trigger = body.trigger;
      }
      if (Array.isArray(body.conditions)) patch.conditions = body.conditions;
      if (Array.isArray(body.actions)) {
        validateWorkflowInput({ trigger: body.trigger || existing.trigger, actions: body.actions });
        patch.actions = body.actions;
        patch.version = Number(existing.version || 1) + 1;
      }
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (['draft', 'published', 'paused', 'archived'].includes(body.status)) patch.status = body.status;
      return store.updateWorkflow(workflowId, authContext, patch);
    },
    async duplicateWorkflow(authContext, workflowId) {
      const src = await store.getWorkflow(workflowId, authContext);
      return store.createWorkflow({
        workflowId: `wf_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        ownerIsAdmin: Boolean(authContext.isAdmin),
        name: `${src.name} (Copy)`.slice(0, 100),
        description: src.description,
        status: 'draft',
        version: 1,
        enabled: false,
        trigger: src.trigger,
        conditions: src.conditions,
        actions: src.actions,
        executionBudget: src.executionBudget,
      });
    },
    async approveExecution(authContext, executionId) {
      const ex = await store.getExecution(executionId, authContext);
      if (ex.status !== 'awaiting_approval') {
        throw new AuthPolicyError(409, 'not_awaiting_approval', 'Execution is not awaiting approval.');
      }
      return store.updateExecution(executionId, {
        status: 'pending',
        approvedBy: authContext.userId || authContext.clientId || 'admin',
        approvedAt: new Date(),
        nextRunAt: new Date(),
      });
    },
    async retryExecution(authContext, executionId) {
      const ex = await store.getExecution(executionId, authContext);
      if (!['failed', 'dead_letter'].includes(ex.status)) {
        throw new AuthPolicyError(409, 'not_retryable', 'Only failed or dead-letter executions can be retried.');
      }
      return store.updateExecution(executionId, {
        status: 'pending',
        attempts: 0,
        lastError: null,
        nextRunAt: new Date(),
      });
    },
    async cancelExecution(authContext, executionId) {
      const ex = await store.getExecution(executionId, authContext);
      if (['completed', 'cancelled'].includes(ex.status)) {
        throw new AuthPolicyError(409, 'already_terminal', 'Execution is already terminal.');
      }
      return store.updateExecution(executionId, { status: 'cancelled', leaseOwner: null, leaseExpiresAt: null });
    },
  };
}

module.exports = {
  SUPPORTED_TRIGGERS,
  SUPPORTED_ACTIONS,
  evaluateConditions,
  createMemoryWorkflowStore,
  createMongoWorkflowStore,
  createWorkflowService,
};

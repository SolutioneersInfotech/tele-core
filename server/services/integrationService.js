const crypto = require('node:crypto');
const {
  IntegrationConnectionModel,
  IntegrationSyncRunModel,
  CommunicationTemplateModel,
} = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { assertResourceAccess } = require('./saasStore');
const { normalizePhone } = require('./contactImport');
const { validateWebhookUrlSyntax } = require('./webhookService');

const INTEGRATION_CATALOG = [
  {
    provider: 'hubspot',
    name: 'HubSpot CRM',
    category: 'crm',
    authType: 'oauth2',
    description: 'Two-way contact & lead synchronization, AI call summaries, dispositions, and opt-out propagation.',
    capabilities: ['import_contacts', 'import_leads', 'upsert_lead', 'sync_call_outcomes', 'attach_summary', 'sync_callbacks', 'export_campaign', 'propagate_opt_out', 'oauth_refresh'],
    defaultFieldMappings: [
      { localField: 'name', externalField: 'firstname', direction: 'bidirectional' },
      { localField: 'phone', externalField: 'phone', direction: 'bidirectional' },
      { localField: 'email', externalField: 'email', direction: 'bidirectional' },
      { localField: 'disposition', externalField: 'hs_lead_status', direction: 'export' },
    ],
  },
  {
    provider: 'zoho_crm',
    name: 'Zoho CRM',
    category: 'crm',
    authType: 'oauth2',
    description: 'Sync Zoho CRM Leads & Contacts across US, India, and EU data centers with call outcome notes.',
    capabilities: ['import_contacts', 'import_leads', 'upsert_lead', 'sync_call_outcomes', 'attach_summary', 'sync_callbacks', 'export_campaign', 'propagate_opt_out', 'oauth_refresh'],
    defaultFieldMappings: [
      { localField: 'name', externalField: 'Last_Name', direction: 'bidirectional' },
      { localField: 'phone', externalField: 'Phone', direction: 'bidirectional' },
      { localField: 'email', externalField: 'Email', direction: 'bidirectional' },
      { localField: 'disposition', externalField: 'Lead_Status', direction: 'export' },
    ],
  },
  {
    provider: 'google_sheets',
    name: 'Google Sheets',
    category: 'spreadsheet',
    authType: 'oauth2',
    description: 'Import contact rows and export campaign outcomes, AI summaries, and qualified leads to spreadsheets.',
    capabilities: ['import_contacts', 'export_campaign', 'sync_call_outcomes', 'attach_summary'],
    defaultFieldMappings: [
      { localField: 'name', externalField: 'Name', direction: 'bidirectional' },
      { localField: 'phone', externalField: 'Phone', direction: 'bidirectional' },
      { localField: 'disposition', externalField: 'Disposition', direction: 'export' },
      { localField: 'summary', externalField: 'AI Summary', direction: 'export' },
    ],
  },
  {
    provider: 'generic_rest',
    name: 'Generic REST API',
    category: 'rest',
    authType: 'api_key_or_bearer',
    description: 'Connect any CRM, ERP, or internal HTTP API with SSRF protection, custom headers, and field mapping.',
    capabilities: ['import_contacts', 'upsert_lead', 'sync_call_outcomes', 'export_campaign', 'propagate_opt_out'],
    defaultFieldMappings: [
      { localField: 'name', externalField: 'name', direction: 'bidirectional' },
      { localField: 'phone', externalField: 'phone', direction: 'bidirectional' },
      { localField: 'disposition', externalField: 'disposition', direction: 'export' },
    ],
  },
  {
    provider: 'email_smtp',
    name: 'Email (SMTP / Relay)',
    category: 'communication',
    authType: 'credentials',
    description: 'Send consent-verified follow-up emails using tenant-managed SMTP or transactional email credentials.',
    capabilities: ['send_email', 'templates', 'channel_consent_enforced'],
    defaultFieldMappings: [],
  },
  {
    provider: 'whatsapp_cloud',
    name: 'WhatsApp Business Cloud API',
    category: 'communication',
    authType: 'bearer_token',
    description: 'Send Meta-approved WhatsApp template messages with strict WhatsApp channel opt-in enforcement.',
    capabilities: ['send_whatsapp_template', 'approved_templates_only', 'channel_consent_enforced'],
    defaultFieldMappings: [],
  },
];

const CATALOG_MAP = new Map(INTEGRATION_CATALOG.map((c) => [c.provider, c]));

function getEncryptionKey() {
  const raw =
    process.env.TELECORE_INTEGRATION_SECRET_KEY ||
    process.env.TELECORE_STREAM_SIGNING_SECRET ||
    'dev-telecore-integration-key-do-not-use-in-prod!!';
  return crypto.hkdfSync('sha256', Buffer.from(raw), Buffer.from('telecore-integrations-v1'), Buffer.from('aes-256-gcm'), 32);
}

function encryptCredentials(obj) {
  if (!obj || typeof obj !== 'object' || Object.keys(obj).length === 0) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptCredentials(ciphertext) {
  if (!ciphertext) return null;
  const buf = Buffer.from(ciphertext, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8'));
}

function sanitizeConnection(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const hasCredentials = Boolean(o.encryptedCredentials);
  delete o.encryptedCredentials;
  return {
    ...o,
    hasCredentials,
    capabilities: CATALOG_MAP.get(o.provider)?.capabilities || [],
    lastSyncedAt: o.lastSyncedAt instanceof Date ? o.lastSyncedAt.toISOString() : o.lastSyncedAt || null,
    lastHealthCheckAt: o.lastHealthCheckAt instanceof Date ? o.lastHealthCheckAt.toISOString() : o.lastHealthCheckAt || null,
    createdAt: o.createdAt instanceof Date ? o.createdAt.toISOString() : o.createdAt || null,
    updatedAt: o.updatedAt instanceof Date ? o.updatedAt.toISOString() : o.updatedAt || null,
  };
}

function scopeFilter(authContext) {
  const f = { appId: authContext.appId, orgId: authContext.orgId || null };
  if (authContext.flow === 'user' && !authContext.isAdmin) {
    f.ownerUserId = authContext.userId;
  }
  return f;
}

function createMemoryIntegrationStore() {
  const connections = new Map();
  const syncRuns = [];
  const templates = new Map();

  return {
    async createConnection(doc) {
      const now = new Date().toISOString();
      const rec = { ...doc, createdAt: now, updatedAt: now };
      connections.set(rec.connectionId, rec);
      return rec;
    },
    async listConnections(authContext) {
      return [...connections.values()]
        .filter((c) => c.appId === authContext.appId && (c.orgId || null) === (authContext.orgId || null) && (authContext.isAdmin || authContext.flow !== 'user' || c.ownerUserId === authContext.userId))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    async getConnection(connectionId, authContext) {
      const rec = connections.get(connectionId);
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Integration connection not found');
      if (authContext) assertResourceAccess(authContext, rec, 'integration resource');
      return rec;
    },
    async updateConnection(connectionId, authContext, patch) {
      const rec = await this.getConnection(connectionId, authContext);
      const updated = { ...rec, ...patch, updatedAt: new Date().toISOString() };
      connections.set(connectionId, updated);
      return updated;
    },
    async deleteConnection(connectionId, authContext) {
      await this.getConnection(connectionId, authContext);
      connections.delete(connectionId);
    },
    async recordSyncRun(run) {
      const rec = { ...run, createdAt: new Date().toISOString() };
      syncRuns.unshift(rec);
      return rec;
    },
    async listSyncRuns(connectionId, authContext, limit = 30) {
      await this.getConnection(connectionId, authContext);
      return syncRuns.filter((r) => r.connectionId === connectionId).slice(0, limit);
    },
    async createTemplate(doc) {
      const now = new Date().toISOString();
      const rec = { ...doc, createdAt: now, updatedAt: now };
      templates.set(rec.templateId, rec);
      return rec;
    },
    async listTemplates(authContext, channel) {
      return [...templates.values()].filter(
        (t) =>
          t.appId === authContext.appId &&
          (t.orgId || null) === (authContext.orgId || null) &&
          (!channel || t.channel === channel),
      );
    },
    async getTemplate(templateId, authContext) {
      const rec = templates.get(templateId);
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Communication template not found');
      if (authContext) assertResourceAccess(authContext, rec, 'integration resource');
      return rec;
    },
    async deleteTemplate(templateId, authContext) {
      await this.getTemplate(templateId, authContext);
      templates.delete(templateId);
    },
    clear() {
      connections.clear();
      syncRuns.length = 0;
      templates.clear();
    },
  };
}

function createMongoIntegrationStore() {
  return {
    async createConnection(doc) {
      return (await IntegrationConnectionModel.create(doc)).toObject();
    },
    async listConnections(authContext) {
      return IntegrationConnectionModel.find(scopeFilter(authContext)).sort({ createdAt: -1 }).lean();
    },
    async getConnection(connectionId, authContext) {
      const rec = await IntegrationConnectionModel.findOne({ connectionId }).lean();
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Integration connection not found');
      if (authContext) assertResourceAccess(authContext, rec, 'integration resource');
      return rec;
    },
    async updateConnection(connectionId, authContext, patch) {
      await this.getConnection(connectionId, authContext);
      return IntegrationConnectionModel.findOneAndUpdate({ connectionId }, { $set: patch }, { new: true }).lean();
    },
    async deleteConnection(connectionId, authContext) {
      await this.getConnection(connectionId, authContext);
      await IntegrationConnectionModel.deleteOne({ connectionId });
    },
    async recordSyncRun(run) {
      return (await IntegrationSyncRunModel.create(run)).toObject();
    },
    async listSyncRuns(connectionId, authContext, limit = 30) {
      await this.getConnection(connectionId, authContext);
      return IntegrationSyncRunModel.find({ connectionId }).sort({ createdAt: -1 }).limit(limit).lean();
    },
    async createTemplate(doc) {
      return (await CommunicationTemplateModel.create(doc)).toObject();
    },
    async listTemplates(authContext, channel) {
      const q = { appId: authContext.appId, orgId: authContext.orgId || null };
      if (channel) q.channel = channel;
      return CommunicationTemplateModel.find(q).sort({ createdAt: -1 }).lean();
    },
    async getTemplate(templateId, authContext) {
      const rec = await CommunicationTemplateModel.findOne({ templateId }).lean();
      if (!rec) throw new AuthPolicyError(404, 'not_found', 'Communication template not found');
      if (authContext) assertResourceAccess(authContext, rec, 'integration resource');
      return rec;
    },
    async deleteTemplate(templateId, authContext) {
      await this.getTemplate(templateId, authContext);
      await CommunicationTemplateModel.deleteOne({ templateId });
    },
  };
}

function createIntegrationService(deps = {}) {
  const store = deps.store || (process.env.MONGODB_URI ? createMongoIntegrationStore() : createMemoryIntegrationStore());
  const saasStore = deps.saasStore;
  const intelligenceStore = deps.intelligenceStore;

  async function connect(authContext, body = {}) {
    const provider = String(body.provider || '').trim();
    const meta = CATALOG_MAP.get(provider);
    if (!meta) {
      throw new AuthPolicyError(400, 'invalid_provider', `Unsupported integration provider: ${provider}`);
    }
    const config = body.config && typeof body.config === 'object' ? { ...body.config } : {};
    if (provider === 'generic_rest' && config.baseUrl) {
      validateWebhookUrlSyntax(config.baseUrl);
    }
    const syncDirection = ['import', 'export', 'bidirectional'].includes(body.syncDirection) ? body.syncDirection : 'bidirectional';
    const sourceOfTruth = ['telecore', 'external', 'newest'].includes(body.sourceOfTruth) ? body.sourceOfTruth : 'telecore';

    const created = await store.createConnection({
      connectionId: `int_${crypto.randomUUID()}`,
      appId: authContext.appId,
      orgId: authContext.orgId || null,
      ownerUserId: authContext.userId || null,
      provider,
      category: meta.category,
      name: String(body.name || meta.name).trim().slice(0, 80),
      status: body.credentials && Object.keys(body.credentials).length > 0 ? 'connected' : 'pending_oauth',
      encryptedCredentials: encryptCredentials(body.credentials),
      config,
      syncDirection,
      sourceOfTruth,
      fieldMappings: Array.isArray(body.fieldMappings) && body.fieldMappings.length > 0 ? body.fieldMappings : meta.defaultFieldMappings,
      syncCursor: null,
      auditLog: [{ action: 'connected', actor: authContext.userId || authContext.clientId || 'system', at: new Date().toISOString() }],
    });
    return sanitizeConnection(created);
  }

  async function updateConnection(authContext, connectionId, body = {}) {
    const existing = await store.getConnection(connectionId, authContext);
    const patch = {};
    if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 80);
    if (['import', 'export', 'bidirectional'].includes(body.syncDirection)) patch.syncDirection = body.syncDirection;
    if (['telecore', 'external', 'newest'].includes(body.sourceOfTruth)) patch.sourceOfTruth = body.sourceOfTruth;
    if (Array.isArray(body.fieldMappings)) patch.fieldMappings = body.fieldMappings;
    if (body.config && typeof body.config === 'object') {
      if (existing.provider === 'generic_rest' && body.config.baseUrl) {
        validateWebhookUrlSyntax(body.config.baseUrl);
      }
      patch.config = { ...(existing.config || {}), ...body.config };
    }
    if (body.credentials && typeof body.credentials === 'object' && Object.keys(body.credentials).length > 0) {
      patch.encryptedCredentials = encryptCredentials(body.credentials);
      patch.status = 'connected';
    }
    if (['connected', 'disconnected'].includes(body.status)) patch.status = body.status;
    patch.auditLog = [
      ...(existing.auditLog || []).slice(-19),
      { action: 'updated', actor: authContext.userId || authContext.clientId || 'system', at: new Date().toISOString() },
    ];
    const updated = await store.updateConnection(connectionId, authContext, patch);
    return sanitizeConnection(updated);
  }

  async function verifyConnection(authContext, connectionId) {
    const conn = await store.getConnection(connectionId, authContext);
    const creds = decryptCredentials(conn.encryptedCredentials);
    let healthy = false;
    let message = 'Missing credentials';

    if (conn.provider === 'generic_rest') {
      if (!conn.config?.baseUrl) {
        message = 'Base URL is required for Generic REST integration.';
      } else {
        validateWebhookUrlSyntax(conn.config.baseUrl);
        healthy = Boolean(creds?.apiKey || creds?.bearerToken || conn.config?.allowUnauthenticated);
        message = healthy ? 'REST endpoint URL validated (SSRF-checked) and credentials encrypted.' : 'API key or bearer token required.';
      }
    } else if (conn.provider === 'email_smtp') {
      healthy = Boolean(conn.config?.host && conn.config?.fromEmail && creds?.password);
      message = healthy ? 'SMTP host, sender email, and encrypted credentials configured.' : 'SMTP host, fromEmail, and password are required.';
    } else if (conn.provider === 'whatsapp_cloud') {
      healthy = Boolean(conn.config?.phoneNumberId && creds?.accessToken);
      message = healthy ? 'WhatsApp Business phoneNumberId and encrypted access token configured.' : 'phoneNumberId and accessToken are required.';
    } else {
      healthy = Boolean(creds?.accessToken || creds?.apiKey || creds?.refreshToken);
      message = healthy
        ? `${CATALOG_MAP.get(conn.provider)?.name} credentials stored encrypted; OAuth/API ready.`
        : 'Provide OAuth access/refresh token or API key.';
    }

    const updated = await store.updateConnection(connectionId, authContext, {
      status: healthy ? 'connected' : 'error',
      lastHealthCheckAt: new Date(),
      lastError: healthy ? null : message,
    });
    return { healthy, message, connection: sanitizeConnection(updated) };
  }

  function applyMapping(record, mappings, direction) {
    const out = {};
    for (const m of mappings || []) {
      if (m.direction !== 'bidirectional' && m.direction !== direction) continue;
      if (direction === 'import' && record[m.externalField] !== undefined) {
        out[m.localField] = record[m.externalField];
      } else if (direction === 'export' && record[m.localField] !== undefined) {
        out[m.externalField] = record[m.localField];
      }
    }
    return out;
  }

  async function syncConnection(authContext, connectionId, options = {}) {
    const conn = await store.getConnection(connectionId, authContext);
    if (conn.status === 'disconnected') {
      throw new AuthPolicyError(409, 'integration_disconnected', 'Reconnect this integration before syncing.');
    }
    const direction = options.direction || conn.syncDirection || 'import';
    const entityType = options.entityType || 'contacts';
    const dryRun = options.dryRun === true;
    const incomingRecords = Array.isArray(options.records) ? options.records : [];
    const cursorBefore = conn.syncCursor || null;

    let importedCount = 0;
    let exportedCount = 0;
    let skippedCount = 0;
    let conflictCount = 0;
    const exportedPayload = [];

    if ((direction === 'import' || direction === 'bidirectional') && saasStore) {
      const existingContacts = await saasStore.listContacts(authContext, { limit: 1000 });
      const byPhone = new Map((existingContacts.items || existingContacts || []).map((c) => [c.phone, c]));

      for (const ext of incomingRecords) {
        // Loop prevention: skip records originated from TeleCore
        if (ext.syncOrigin === 'telecore') {
          skippedCount += 1;
          continue;
        }
        const mapped = applyMapping(ext, conn.fieldMappings, 'import');
        const phone = normalizePhone(mapped.phone || ext.phone);
        if (!phone) {
          skippedCount += 1;
          continue;
        }
        const existing = byPhone.get(phone);
        if (existing) {
          // Monotonic safety: always propagate incoming opt-out regardless of sourceOfTruth
          if (ext.optedOut === true && existing.optedOut !== true && !dryRun) {
            await saasStore.updateContact(existing.contactId, authContext, { optedOut: true });
          }
          if (conn.sourceOfTruth === 'telecore') {
            conflictCount += 1;
            skippedCount += 1;
            continue;
          }
          // Safety: NEVER clear an existing opt-out from external CRM
          if (!dryRun) {
            await saasStore.updateContact(existing.contactId, authContext, {
              name: mapped.name || existing.name,
              email: mapped.email || existing.email,
              optedOut: existing.optedOut === true ? true : Boolean(ext.optedOut),
            });
          }
          importedCount += 1;
        } else {
          if (!dryRun) {
            const created = await saasStore.createContact(authContext, {
              name: mapped.name || ext.name || phone,
              phone,
              email: mapped.email || ext.email || null,
              consentStatus: 'pending', // NEVER infer voice consent from CRM import
              optedOut: Boolean(ext.optedOut),
              tags: ['crm_import', conn.provider],
            });
            byPhone.set(phone, created);
          }
          importedCount += 1;
        }
      }
    }

    if (direction === 'export' || direction === 'bidirectional') {
      if (!dryRun && typeof deps.providerTransport !== 'function') {
        throw new AuthPolicyError(
          501,
          'provider_transport_not_configured',
          'Live external CRM export requires a configured provider transport; use dryRun: true to preview export payloads.',
        );
      }
      const leadsResult = intelligenceStore ? await intelligenceStore.listLeads(authContext, { limit: 100 }) : { items: [] };
      const leads = leadsResult.items || [];
      for (const lead of leads) {
        const mapped = applyMapping(
          {
            name: lead.name,
            phone: lead.phone,
            email: lead.email,
            disposition: lead.disposition,
            summary: lead.lastSummary,
          },
          conn.fieldMappings,
          'export',
        );
        exportedPayload.push({
          ...mapped,
          optedOut: lead.disposition === 'do_not_call',
          syncOrigin: 'telecore',
          telecoreLeadId: lead.leadId,
        });
        exportedCount += 1;
      }
      if (!dryRun && typeof deps.providerTransport === 'function') {
        await deps.providerTransport({ connection: conn, direction: 'export', records: exportedPayload });
      }
    }

    const cursorAfter = `cur_${Date.now()}`;
    const run = await store.recordSyncRun({
      syncRunId: `sync_${crypto.randomUUID()}`,
      connectionId: conn.connectionId,
      appId: conn.appId,
      orgId: conn.orgId || null,
      direction,
      entityType,
      status: dryRun ? 'dry_run' : 'completed',
      dryRun,
      importedCount,
      exportedCount,
      skippedCount,
      conflictCount,
      cursorBefore,
      cursorAfter: dryRun ? cursorBefore : cursorAfter,
      details: { exportedPreview: exportedPayload.slice(0, 10) },
      startedAt: new Date(),
      completedAt: new Date(),
    });

    if (!dryRun) {
      await store.updateConnection(conn.connectionId, authContext, {
        syncCursor: cursorAfter,
        lastSyncedAt: new Date(),
        lastError: null,
      });
    }
    return run;
  }

  /**
   * Channel-specific follow-up dispatch (Email / WhatsApp).
   * Voice consent NEVER authorizes email or WhatsApp communication.
   * Never sends live external messages unless INTEGRATIONS_LIVE_SEND_ENABLED === 'true' and dryRun !== true.
   */
  async function sendChannelMessage(authContext, { connectionId, channel, recipient, templateId, variables = {}, channelConsent = {}, dryRun = false }) {
    if (channel === 'email' && channelConsent.emailConsent !== true) {
      throw new AuthPolicyError(403, 'email_consent_required', 'Explicit email channel consent is required; voice consent does not authorize email.');
    }
    if (channel === 'whatsapp' && channelConsent.whatsappConsent !== true) {
      throw new AuthPolicyError(403, 'whatsapp_consent_required', 'Explicit WhatsApp channel consent is required; voice consent does not authorize WhatsApp.');
    }
    if (channelConsent.optedOut === true) {
      throw new AuthPolicyError(403, 'contact_opted_out', 'Contact has opted out of communications.');
    }

    const conn = await store.getConnection(connectionId, authContext);
    if (channel === 'email' && conn.provider !== 'email_smtp') {
      throw new AuthPolicyError(400, 'provider_mismatch', 'Selected connection is not an email provider.');
    }
    if (channel === 'whatsapp' && conn.provider !== 'whatsapp_cloud') {
      throw new AuthPolicyError(400, 'provider_mismatch', 'Selected connection is not a WhatsApp Business Cloud provider.');
    }

    let renderedSubject = null;
    let renderedBody = '';
    if (templateId) {
      const tpl = await store.getTemplate(templateId, authContext);
      if (tpl.channel !== channel) {
        throw new AuthPolicyError(400, 'template_channel_mismatch', 'Template channel does not match dispatch channel.');
      }
      if (channel === 'whatsapp' && tpl.approved !== true) {
        throw new AuthPolicyError(403, 'whatsapp_template_unapproved', 'WhatsApp Cloud API requires a Meta-approved template.');
      }
      renderedSubject = tpl.subject || null;
      renderedBody = tpl.body;
      for (const [k, v] of Object.entries(variables)) {
        renderedBody = renderedBody.replaceAll(`{{${k}}}`, String(v ?? ''));
        if (renderedSubject) renderedSubject = renderedSubject.replaceAll(`{{${k}}}`, String(v ?? ''));
      }
    }

    const liveRequested = process.env.INTEGRATIONS_LIVE_SEND_ENABLED === 'true' && !dryRun;
    if (liveRequested) {
      if (typeof deps.channelTransport !== 'function') {
        throw new AuthPolicyError(
          501,
          'live_channel_dispatch_not_configured',
          'Live external email/WhatsApp dispatch transport is not configured in this environment; run with dryRun: true or disable INTEGRATIONS_LIVE_SEND_ENABLED.',
        );
      }
      await deps.channelTransport({ connection: conn, channel, recipient, subject: renderedSubject, body: renderedBody });
    }
    return {
      dispatchId: `msg_${crypto.randomUUID()}`,
      channel,
      provider: conn.provider,
      recipient,
      subject: renderedSubject,
      bodyPreview: renderedBody.slice(0, 200),
      simulated: !liveRequested,
      status: liveRequested ? 'dispatched_live' : 'simulated_sandbox',
      consentVerified: true,
    };
  }

  return {
    store,
    catalog: INTEGRATION_CATALOG,
    connect,
    updateConnection,
    verifyConnection,
    syncConnection,
    sendChannelMessage,
    sanitizeConnection,
    async listConnections(authContext) {
      const rows = await store.listConnections(authContext);
      return rows.map(sanitizeConnection);
    },
    async getConnection(authContext, connectionId) {
      return sanitizeConnection(await store.getConnection(connectionId, authContext));
    },
    async deleteConnection(authContext, connectionId) {
      return store.deleteConnection(connectionId, authContext);
    },
    async listSyncRuns(authContext, connectionId, limit) {
      return store.listSyncRuns(connectionId, authContext, limit);
    },
    async createTemplate(authContext, body = {}) {
      const channel = ['email', 'whatsapp'].includes(body.channel) ? body.channel : null;
      if (!channel) throw new AuthPolicyError(400, 'invalid_channel', 'channel must be email or whatsapp');
      if (!body.name || !body.body) throw new AuthPolicyError(400, 'invalid_template', 'name and body are required');
      return store.createTemplate({
        templateId: `ctpl_${crypto.randomUUID()}`,
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        ownerUserId: authContext.userId || null,
        channel,
        name: String(body.name).trim().slice(0, 100),
        subject: body.subject ? String(body.subject).trim().slice(0, 200) : null,
        body: String(body.body).slice(0, 4000),
        externalTemplateName: body.externalTemplateName ? String(body.externalTemplateName).trim().slice(0, 120) : null,
        language: body.language || 'en',
        approved: Boolean(body.approved),
        variables: Array.isArray(body.variables) ? body.variables.map(String) : [],
      });
    },
    async listTemplates(authContext, channel) {
      return store.listTemplates(authContext, channel);
    },
    async deleteTemplate(authContext, templateId) {
      return store.deleteTemplate(templateId, authContext);
    },
  };
}

module.exports = {
  INTEGRATION_CATALOG,
  createMemoryIntegrationStore,
  createMongoIntegrationStore,
  createIntegrationService,
  encryptCredentials,
  decryptCredentials,
};

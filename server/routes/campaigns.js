const { AuthPolicyError } = require('../auth/authService');
const {
  defaultCampaignStore,
  isValidTimeZone,
  isWithinCallingWindow,
  estimateCampaignCost,
} = require('../services/campaignStore');
const { buildImportPreview, normalizePhone, toCsv } = require('../services/contactImport');
const { phoneProviders, callbackReady } = require('../services/phoneProviders');
const { phoneVault } = require('../services/phoneVault');

function buildAgentSnapshot(agent) {
  if (!agent) return null;
  return {
    agentId: agent.agentId,
    version: agent.version,
    name: agent.name,
    useCase: agent.useCase,
    systemPrompt: agent.systemPrompt,
    greeting: agent.greeting,
    language: agent.language,
    ttsProvider: agent.ttsProvider,
    voiceId: agent.voiceId,
    modelTier: agent.modelTier,
    personality: agent.personality || '',
    speakingStyle: agent.speakingStyle || '',
    llmProvider: agent.llmProvider || '',
    objectives: Array.isArray(agent.objectives) ? agent.objectives : [],
    maxTurns: agent.maxTurns || 12,
    variables: agent.variables || {},
    knowledgeBase: Array.isArray(agent.knowledgeBase) ? agent.knowledgeBase : [],
    capturedAt: new Date().toISOString(),
  };
}

function buildTemplateSnapshot(template) {
  if (!template) return null;
  return {
    templateId: template.templateId,
    title: template.title,
    type: template.type,
    description: template.description || '',
    callContext: template.callContext || '',
    questions: Array.isArray(template.questions) ? template.questions : [],
    desiredOutcome: template.desiredOutcome || '',
    capturedAt: new Date().toISOString(),
  };
}

function mountCampaignRoutes(router, deps = {}) {
  const {
    authService,
    saasStore,
    campaignStore = defaultCampaignStore,
    campaignWorker,
    vault = phoneVault,
    handleRouteError,
  } = deps;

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

  async function buildPreflight(authContext, campaign) {
    const recipientsRes = await campaignStore.listRecipients(campaign.campaignId, { limit: 10000, offset: 0 });
    const recipients = recipientsRes.items;
    const checks = [];

    // 1. Agent snapshot check
    checks.push({
      id: 'agent_snapshot',
      label: 'AI Agent & Version Snapshot',
      ok: Boolean(campaign.agentSnapshot?.agentId),
      detail: campaign.agentSnapshot
        ? `${campaign.agentSnapshot.name} (v${campaign.agentSnapshot.version})`
        : 'Select an AI agent before starting.',
    });

    // 2. Recipients & consent check
    const eligible = recipients.filter((r) => ['pending', 'queued', 'retry_scheduled'].includes(r.status) && r.consentGranted);
    const missingConsent = recipients.filter((r) => !r.consentGranted && r.status !== 'opted_out').length;
    const optedOutCount = recipients.filter((r) => r.status === 'opted_out').length;
    checks.push({
      id: 'recipients',
      label: 'Eligible Consented Recipients',
      ok: eligible.length > 0,
      detail: `${eligible.length} eligible, ${missingConsent} missing consent, ${optedOutCount} opted out / suppressed`,
    });

    // 3. Persistent provider credentials check (skipped in dryRun)
    if (campaign.dryRun) {
      checks.push({
        id: 'provider',
        label: 'Execution Mode',
        ok: true,
        detail: 'Dry-run mode enabled (zero real calls and zero paid provider requests).',
      });
    } else {
      let providerOk = false;
      let providerDetail = 'No persistent telephony provider configured.';
      try {
        if (campaign.providerRef) {
          const creds = await vault.resolve(authContext, campaign.providerRef);
          if (creds && creds.mode === 'database') {
            providerOk = true;
            providerDetail = `Saved ${creds.provider} account (••••${creds.from.slice(-4)})`;
          } else {
            providerDetail = 'Temporary credentials cannot be used for campaigns. Save a persistent database account.';
          }
        } else {
          const adapter = phoneProviders.resolve(campaign.providerType || undefined);
          if (adapter.configured()) {
            providerOk = true;
            providerDetail = `Server-configured ${adapter.id} provider`;
          } else {
            const saved = authContext.flow === 'user' ? await vault.resolve(authContext, null).catch(() => null) : null;
            if (saved && saved.mode === 'database' && (!campaign.providerType || saved.provider === campaign.providerType)) {
              providerOk = true;
              providerDetail = `Saved default ${saved.provider} account (••••${saved.from.slice(-4)})`;
            }
          }
        }
      } catch (err) {
        providerDetail = err.message || providerDetail;
      }
      checks.push({
        id: 'provider',
        label: 'Persistent Telephony Credentials',
        ok: providerOk,
        detail: providerDetail,
      });

      const cbOk = process.env.NODE_ENV !== 'production' || callbackReady();
      checks.push({
        id: 'callback_url',
        label: 'Public HTTPS Callback URL',
        ok: cbOk,
        detail: cbOk ? 'Callback address is ready.' : 'Configure PUBLIC_BASE_URL with a valid HTTPS URL.',
      });
    }

    // 4. Budget vs estimated cost
    const est = estimateCampaignCost({
      eligibleRecipients: eligible.length,
      maxCallDurationSeconds: campaign.limits?.maxCallDurationSeconds || 300,
      dryRun: campaign.dryRun,
    });
    const budgetOk =
      campaign.dryRun ||
      !campaign.limits?.campaignSpendLimitUsd ||
      est.estimatedCostUsd <= campaign.limits.campaignSpendLimitUsd;
    checks.push({
      id: 'budget',
      label: 'Estimated Cost vs Campaign Limit',
      ok: budgetOk,
      detail: campaign.dryRun
        ? '$0.00 (dry-run)'
        : `Estimated $${est.estimatedCostUsd.toFixed(2)} vs $${Number(campaign.limits?.campaignSpendLimitUsd || 0).toFixed(2)} limit`,
    });

    // 5. Schedule / calling window info (advisory)
    const win = isWithinCallingWindow(campaign.schedule);
    checks.push({
      id: 'schedule',
      label: 'Calling Window & Timezone',
      ok: true,
      detail: win.allowed
        ? `Within calling window (${campaign.schedule?.timezone || 'Asia/Kolkata'})`
        : `Outside current window (${win.reason}); worker will automatically wait until window opens.`,
    });

    return {
      ready: checks.every((c) => c.ok),
      checks,
      estimatedCost: est,
      eligibleCount: eligible.length,
      missingConsentCount: missingConsent,
      optedOutCount,
    };
  }

  // --- Contact Import (CSV & XLSX) ---
  router.post('/contacts/import/preview', writeAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const format = body.format === 'xlsx' ? 'xlsx' : 'csv';
      if (!body.content || typeof body.content !== 'string') {
        throw new AuthPolicyError(400, 'invalid_import', 'content (CSV text or base64 XLSX) is required');
      }
      const existing = await saasStore.listContacts(req.authContext);
      const existingPhones = new Set(existing.map((c) => c.phone));
      const preview = buildImportPreview({
        format,
        content: body.content,
        mapping: body.mapping || null,
        defaultCountryCode: body.defaultCountryCode || '+91',
        defaultConsentStatus: ['granted', 'pending', 'revoked'].includes(body.defaultConsentStatus)
          ? body.defaultConsentStatus
          : 'pending',
        defaultTags: Array.isArray(body.tags) ? body.tags : body.group ? [body.group] : [],
        existingPhones,
      });
      res.json(preview);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to preview contact import');
    }
  });

  router.post('/contacts/import/commit', writeAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const rows = Array.isArray(body.rows) ? body.rows : [];
      if (rows.length === 0) {
        throw new AuthPolicyError(400, 'empty_import', 'At least one validated contact row is required');
      }
      if (rows.length > 5000) {
        throw new AuthPolicyError(400, 'import_limit_exceeded', 'Maximum 5000 contacts per import batch');
      }
      const existing = await saasStore.listContacts(req.authContext);
      const existingPhones = new Set(existing.map((c) => c.phone));
      const extraTags = [
        ...(Array.isArray(body.tags) ? body.tags : []),
        ...(typeof body.group === 'string' && body.group.trim() ? [body.group.trim()] : []),
      ];

      const created = [];
      const skipped = [];
      for (const row of rows) {
        const phone = normalizePhone(row.phone, body.defaultCountryCode || '+91');
        if (!phone || !row.name || !String(row.name).trim()) {
          skipped.push({ phone: row.phone, reason: 'invalid_row' });
          continue;
        }
        if (existingPhones.has(phone)) {
          skipped.push({ phone, reason: 'duplicate' });
          continue;
        }
        existingPhones.add(phone);
        const contact = await saasStore.createContact(req.authContext, {
          name: String(row.name).trim().slice(0, 120),
          phone,
          email: row.email || null,
          company: row.company || null,
          tags: [...new Set([...(Array.isArray(row.tags) ? row.tags : []), ...extraTags])],
          consentStatus: ['granted', 'pending', 'revoked'].includes(row.consentStatus) ? row.consentStatus : 'pending',
          optedOut: Boolean(row.optedOut || row.consentStatus === 'revoked'),
          metadata: row.variables && typeof row.variables === 'object' ? { variables: row.variables } : {},
        });
        created.push(contact);
      }

      res.status(201).json({
        createdCount: created.length,
        skippedCount: skipped.length,
        items: created,
        skipped: skipped.slice(0, 100),
      });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to commit contact import');
    }
  });

  // --- Suppression List ---
  router.get('/suppressions', readAuth, async (req, res) => {
    try {
      const items = await campaignStore.listSuppressions(req.authContext.appId, req.authContext.orgId);
      res.json({ items, total: items.length });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list suppressions');
    }
  });

  router.post('/suppressions', writeAuth, async (req, res) => {
    try {
      const phone = normalizePhone(req.body?.phone, req.body?.defaultCountryCode || '+91');
      if (!phone) {
        throw new AuthPolicyError(400, 'invalid_phone', 'Valid E.164 phone number is required');
      }
      const entry = await campaignStore.addSuppression({
        appId: req.authContext.appId,
        orgId: req.authContext.orgId,
        phone,
        reason: typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : 'Do not call',
        source: ['manual', 'opt_out', 'dnc', 'api'].includes(req.body?.source) ? req.body.source : 'manual',
        createdByUserId: req.authContext.userId,
      });
      res.status(201).json(entry);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to add suppression entry');
    }
  });

  router.delete('/suppressions/:suppressionId', writeAuth, async (req, res) => {
    try {
      const ok = await campaignStore.removeSuppression(
        req.params.suppressionId,
        req.authContext.appId,
        req.authContext.orgId,
      );
      if (!ok) throw new AuthPolicyError(404, 'not_found', 'Suppression entry not found');
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to remove suppression entry');
    }
  });

  // --- Campaigns CRUD & Lifecycle ---
  router.get('/campaigns', readAuth, async (req, res) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 100);
      const offset = Math.max(Number(req.query.offset || 0), 0);
      const result = await campaignStore.listCampaigns(req.authContext, {
        status: typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        limit,
        offset,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list campaigns');
    }
  });

  router.post('/campaigns', writeAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 140) {
        throw new AuthPolicyError(400, 'invalid_campaign', 'Campaign name (1-140 chars) is required');
      }

      if (body.schedule?.timezone && !isValidTimeZone(body.schedule.timezone)) {
        throw new AuthPolicyError(400, 'invalid_timezone', `Invalid IANA timezone: ${body.schedule.timezone}`);
      }

      let agent = null;
      if (body.agentId) {
        agent = await saasStore.getAgent(body.agentId, req.authContext);
      }
      let template = null;
      if (body.templateId) {
        template = await saasStore.getTemplate(body.templateId, req.authContext);
      }

      // Validate persistent providerRef if supplied for non-dry-run campaigns
      let providerType = typeof body.providerType === 'string' && body.providerType ? body.providerType : null;
      if (body.providerRef) {
        const creds = await vault.resolve(req.authContext, body.providerRef);
        if (!creds || creds.mode !== 'database') {
          throw new AuthPolicyError(
            400,
            'persistent_credentials_required',
            'Campaigns require a saved persistent telephony account (not a temporary session credential).',
          );
        }
        providerType = creds.provider;
      }

      // Build recipient list from contactIds, contactGroup/tags, and/or inline recipients
      const allContacts = await saasStore.listContacts(req.authContext);
      const selectedMap = new Map();

      if (Array.isArray(body.contactIds) && body.contactIds.length > 0) {
        const wanted = new Set(body.contactIds);
        for (const c of allContacts) {
          if (wanted.has(c.contactId)) selectedMap.set(c.phone, c);
        }
      }

      const groupTags = [
        ...(Array.isArray(body.tags) ? body.tags : []),
        ...(typeof body.contactGroup === 'string' && body.contactGroup.trim() ? [body.contactGroup.trim()] : []),
      ];
      if (groupTags.length > 0 && body.includeTaggedContacts !== false && (!Array.isArray(body.contactIds) || body.contactIds.length === 0)) {
        for (const c of allContacts) {
          if (Array.isArray(c.tags) && c.tags.some((t) => groupTags.includes(t))) {
            selectedMap.set(c.phone, c);
          }
        }
      }

      const initialRecipients = [];
      for (const c of selectedMap.values()) {
        const suppressed = await campaignStore.isSuppressed(req.authContext.appId, req.authContext.orgId, c.phone);
        const optedOut = Boolean(c.optedOut || c.consentStatus === 'revoked' || suppressed);
        initialRecipients.push({
          contactId: c.contactId,
          name: c.name,
          phone: c.phone,
          email: c.email,
          company: c.company,
          tags: c.tags || [],
          variables: c.metadata?.variables || {},
          consentGranted: c.consentStatus === 'granted' && !optedOut,
          status: optedOut ? 'opted_out' : 'pending',
          skipReason: optedOut ? (suppressed ? 'suppressed_dnc' : 'contact_opted_out') : null,
        });
      }

      if (Array.isArray(body.recipients)) {
        for (const r of body.recipients) {
          const phone = normalizePhone(r.phone, body.defaultCountryCode || '+91');
          if (!phone || selectedMap.has(phone)) continue;
          selectedMap.set(phone, r);
          const suppressed = await campaignStore.isSuppressed(req.authContext.appId, req.authContext.orgId, phone);
          const optedOut = Boolean(r.optedOut || r.consentStatus === 'revoked' || suppressed);
          initialRecipients.push({
            contactId: r.contactId || null,
            name: String(r.name || 'Contact').trim().slice(0, 120),
            phone,
            email: r.email || null,
            company: r.company || null,
            tags: Array.isArray(r.tags) ? r.tags : [],
            variables: r.variables && typeof r.variables === 'object' ? r.variables : {},
            consentGranted: Boolean(r.consentGranted || r.consentStatus === 'granted') && !optedOut,
            status: optedOut ? 'opted_out' : 'pending',
            skipReason: optedOut ? (suppressed ? 'suppressed_dnc' : 'contact_opted_out') : null,
          });
        }
      }

      const campaign = await campaignStore.createCampaign(
        req.authContext,
        {
          name,
          description: typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : '',
          status: 'draft',
          dryRun: Boolean(body.dryRun),
          agentId: agent?.agentId || null,
          agentVersion: agent?.version || null,
          agentSnapshot: buildAgentSnapshot(agent),
          templateId: template?.templateId || null,
          templateSnapshot: buildTemplateSnapshot(template),
          providerRef: body.providerRef ?? null,
          providerType,
          contactGroup: typeof body.contactGroup === 'string' ? body.contactGroup.trim() : null,
          tags: groupTags,
          variables: body.variables && typeof body.variables === 'object' ? body.variables : {},
          schedule: body.schedule || {},
          limits: body.limits || {},
          retryPolicy: body.retryPolicy || {},
        },
        initialRecipients,
      );

      const preflight = await buildPreflight(req.authContext, campaign);
      res.status(201).json({ ...campaign, preflight });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to create campaign');
    }
  });

  router.get('/campaigns/:campaignId', readAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      const preflight = await buildPreflight(req.authContext, campaign);
      res.json({ ...campaign, preflight });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load campaign');
    }
  });

  router.get('/campaigns/:campaignId/preflight', readAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      const preflight = await buildPreflight(req.authContext, campaign);
      res.json(preflight);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to evaluate campaign preflight');
    }
  });

  router.put('/campaigns/:campaignId', writeAuth, async (req, res) => {
    try {
      const existing = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      if (!['draft', 'paused', 'scheduled'].includes(existing.status)) {
        throw new AuthPolicyError(409, 'invalid_state', `Cannot edit a campaign in "${existing.status}" state`);
      }
      const body = req.body || {};
      const patch = {};
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 140);
      if (typeof body.description === 'string') patch.description = body.description.trim().slice(0, 1000);
      if (typeof body.dryRun === 'boolean') patch.dryRun = body.dryRun;
      if (body.schedule && typeof body.schedule === 'object') {
        if (body.schedule.timezone && !isValidTimeZone(body.schedule.timezone)) {
          throw new AuthPolicyError(400, 'invalid_timezone', `Invalid IANA timezone: ${body.schedule.timezone}`);
        }
        patch.schedule = { ...existing.schedule, ...body.schedule };
      }
      if (body.limits && typeof body.limits === 'object') {
        patch.limits = { ...existing.limits, ...body.limits };
      }
      if (body.retryPolicy && typeof body.retryPolicy === 'object') {
        patch.retryPolicy = { ...existing.retryPolicy, ...body.retryPolicy };
      }
      if (body.variables && typeof body.variables === 'object') {
        patch.variables = body.variables;
      }
      const updated = await campaignStore.updateCampaign(existing.campaignId, req.authContext, patch);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update campaign');
    }
  });

  router.delete('/campaigns/:campaignId', writeAuth, async (req, res) => {
    try {
      const existing = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      if (existing.status === 'running') {
        throw new AuthPolicyError(409, 'campaign_running', 'Pause or cancel a running campaign before deleting');
      }
      await campaignStore.deleteCampaign(existing.campaignId, req.authContext);
      res.status(204).send();
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete campaign');
    }
  });

  router.post('/campaigns/:campaignId/start', writeAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      if (!['draft', 'scheduled'].includes(campaign.status)) {
        throw new AuthPolicyError(409, 'invalid_state', `Cannot start campaign in "${campaign.status}" state`);
      }
      const preflight = await buildPreflight(req.authContext, campaign);
      if (!preflight.ready) {
        const failed = preflight.checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail}`);
        throw new AuthPolicyError(400, 'preflight_failed', failed.join(' | '));
      }

      const now = new Date();
      const startAt = campaign.schedule?.startAt ? new Date(campaign.schedule.startAt) : null;
      const isFuture = startAt && startAt.getTime() > now.getTime();

      if (isFuture) {
        const updated = await campaignStore.updateCampaign(campaign.campaignId, req.authContext, {
          status: 'scheduled',
          estimatedCost: preflight.estimatedCost,
          lastError: null,
        });
        return res.json({ ...updated, preflight });
      }

      await campaignStore.enqueuePendingRecipients(campaign.campaignId);
      let updated = await campaignStore.updateCampaign(campaign.campaignId, req.authContext, {
        status: 'running',
        startedAt: now.toISOString(),
        estimatedCost: preflight.estimatedCost,
        lastError: null,
      });
      updated = await campaignStore.refreshCampaignMetrics(campaign.campaignId);
      if (campaignWorker && req.body?.runImmediateTick !== false) {
        await campaignWorker.tick(new Date()).catch(() => {});
        updated = await campaignStore.getCampaign(campaign.campaignId, req.authContext);
      }
      res.json({ ...updated, preflight });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to start campaign');
    }
  });

  router.post('/campaigns/:campaignId/pause', writeAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      if (!['running', 'scheduled'].includes(campaign.status)) {
        throw new AuthPolicyError(409, 'invalid_state', `Cannot pause campaign in "${campaign.status}" state`);
      }
      const updated = await campaignStore.updateCampaign(campaign.campaignId, req.authContext, {
        status: 'paused',
        pausedAt: new Date().toISOString(),
      });
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to pause campaign');
    }
  });

  router.post('/campaigns/:campaignId/resume', writeAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      if (campaign.status !== 'paused') {
        throw new AuthPolicyError(409, 'invalid_state', `Cannot resume campaign in "${campaign.status}" state`);
      }
      const preflight = await buildPreflight(req.authContext, campaign);
      if (!preflight.ready) {
        const failed = preflight.checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail}`);
        throw new AuthPolicyError(400, 'preflight_failed', failed.join(' | '));
      }
      await campaignStore.enqueuePendingRecipients(campaign.campaignId);
      let updated = await campaignStore.updateCampaign(campaign.campaignId, req.authContext, {
        status: 'running',
        pausedAt: null,
        lastError: null,
      });
      updated = await campaignStore.refreshCampaignMetrics(campaign.campaignId);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to resume campaign');
    }
  });

  router.post('/campaigns/:campaignId/cancel', writeAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      if (['completed', 'cancelled'].includes(campaign.status)) {
        throw new AuthPolicyError(409, 'invalid_state', `Campaign is already "${campaign.status}"`);
      }
      await campaignStore.cancelRemainingRecipients(campaign.campaignId);
      await campaignStore.updateCampaign(campaign.campaignId, req.authContext, {
        status: 'cancelled',
        cancelledAt: new Date().toISOString(),
      });
      const updated = await campaignStore.refreshCampaignMetrics(campaign.campaignId);
      res.json(updated);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to cancel campaign');
    }
  });

  router.post('/campaigns/:campaignId/duplicate', writeAuth, async (req, res) => {
    try {
      const source = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      const sourceRecs = await campaignStore.listRecipients(source.campaignId, { limit: 10000, offset: 0 });
      const clonedRecs = sourceRecs.items.map((r) => ({
        contactId: r.contactId,
        name: r.name,
        phone: r.phone,
        email: r.email,
        company: r.company,
        tags: r.tags,
        variables: r.variables,
        consentGranted: r.consentGranted,
        status: r.status === 'opted_out' ? 'opted_out' : 'pending',
        skipReason: r.status === 'opted_out' ? r.skipReason : null,
      }));
      const copy = await campaignStore.createCampaign(
        req.authContext,
        {
          name: `${source.name} (Copy)`.slice(0, 140),
          description: source.description,
          status: 'draft',
          dryRun: source.dryRun,
          agentId: source.agentId,
          agentVersion: source.agentVersion,
          agentSnapshot: source.agentSnapshot,
          templateId: source.templateId,
          templateSnapshot: source.templateSnapshot,
          providerRef: source.providerRef,
          providerType: source.providerType,
          contactGroup: source.contactGroup,
          tags: source.tags,
          variables: source.variables,
          schedule: { ...source.schedule, startAt: null },
          limits: source.limits,
          retryPolicy: source.retryPolicy,
        },
        clonedRecs,
      );
      res.status(201).json(copy);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to duplicate campaign');
    }
  });

  router.get('/campaigns/:campaignId/recipients', readAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 200);
      const offset = Math.max(Number(req.query.offset || 0), 0);
      const result = await campaignStore.listRecipients(campaign.campaignId, {
        status: typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        limit,
        offset,
      });
      res.json(result);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to list campaign recipients');
    }
  });

  router.post('/campaigns/:campaignId/recipients/:recipientId/reconcile', writeAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      const recipient = await campaignStore.getRecipient(req.params.recipientId);
      if (!recipient || recipient.campaignId !== campaign.campaignId) {
        throw new AuthPolicyError(404, 'not_found', 'Campaign recipient not found');
      }
      if (recipient.status !== 'ambiguous') {
        throw new AuthPolicyError(409, 'not_ambiguous', 'Only ambiguous recipients require reconciliation');
      }
      const resolution = req.body?.resolution;
      if (!['completed', 'failed', 'retry'].includes(resolution)) {
        throw new AuthPolicyError(400, 'invalid_resolution', 'resolution must be one of: completed, failed, retry');
      }
      const attempts = await campaignStore.listAttempts(campaign.campaignId, recipient.recipientId);
      const latest = attempts[attempts.length - 1];
      const nowIso = new Date().toISOString();
      if (latest) {
        await campaignStore.updateAttempt(latest.attemptId, {
          status: resolution === 'completed' ? 'completed' : 'failed',
          reconciled: true,
          reconciledAt: nowIso,
          endedAt: nowIso,
        });
      }
      const updatedRec = await campaignStore.updateRecipient(recipient.recipientId, {
        status: resolution === 'retry' ? 'retry_scheduled' : resolution,
        nextAttemptAt: resolution === 'retry' ? nowIso : null,
        lastError: resolution === 'completed' ? null : `Reconciled as ${resolution}`,
        outcome: resolution === 'completed' ? 'reconciled_completed' : resolution,
      });
      if (recipient.lastSessionId && deps.sessionStore) {
        const ended = await deps.sessionStore.terminateSession(recipient.lastSessionId, {
          callStatus: resolution === 'completed' ? 'completed' : 'failed',
          outcome: resolution === 'completed' ? 'reconciled_completed' : 'reconciled_failed',
        });
        if (ended?.justEnded) {
          await saasStore.releaseCallSlot(campaign.appId, campaign.orgId, 0, resolution !== 'completed');
        }
      }
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      await campaignStore.refreshCampaignMetrics(campaign.campaignId);
      res.json(updatedRec);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to reconcile recipient attempt');
    }
  });

  router.get('/campaigns/:campaignId/export.csv', readAuth, async (req, res) => {
    try {
      const campaign = await campaignStore.getCampaign(req.params.campaignId, req.authContext);
      const result = await campaignStore.listRecipients(campaign.campaignId, { limit: 10000, offset: 0 });
      const headers = [
        'recipientId',
        'name',
        'phone',
        'company',
        'status',
        'attemptsCount',
        'lastCallStatus',
        'outcome',
        'durationSeconds',
        'estimatedCostUsd',
        'actualCostUsd',
        'currency',
        'skipReason',
        'lastError',
      ];
      const rows = result.items.map((r) => [
        r.recipientId,
        r.name,
        r.phone,
        r.company || '',
        r.status,
        r.attemptsCount,
        r.lastCallStatus || '',
        r.outcome || '',
        r.durationSeconds || 0,
        r.estimatedCostUsd ?? 0,
        r.actualCostUsd ?? '',
        r.currency || 'USD',
        r.skipReason || '',
        r.lastError || '',
      ]);
      const csv = toCsv(headers, rows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="campaign-${campaign.campaignId}.csv"`);
      res.send(csv);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to export campaign CSV');
    }
  });
}

module.exports = {
  mountCampaignRoutes,
  buildAgentSnapshot,
  buildTemplateSnapshot,
};

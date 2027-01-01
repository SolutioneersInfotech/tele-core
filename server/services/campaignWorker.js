const crypto = require('node:crypto');
const { defaultCampaignStore, isWithinCallingWindow } = require('./campaignStore');
const { defaultSaasStore, getQuotaConfig } = require('./saasStore');
const { defaultSessionStore } = require('../sessions/sessionStore');
const { defaultTelephonyService, resolvePublicBaseUrl } = require('./telephonyService');
const { phoneProviders, callbackReady } = require('./phoneProviders');
const { phoneVault } = require('./phoneVault');

function createCampaignWorker(deps = {}) {
  const campaignStore = deps.campaignStore || defaultCampaignStore;
  const saasStore = deps.saasStore || defaultSaasStore;
  const sessionStore = deps.sessionStore || defaultSessionStore;
  const telephonyService = deps.telephonyService || defaultTelephonyService;
  const vault = deps.vault || phoneVault;
  const providers = deps.phoneProviders || phoneProviders;
  const onEvent = deps.onEvent || (() => {});
  const workerId = deps.workerId || `wrk_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  const pollIntervalMs = Math.max(500, Number(deps.pollIntervalMs || process.env.CAMPAIGN_WORKER_POLL_MS || 5000));
  const leaseMs = Math.max(10000, Number(deps.leaseMs || process.env.CAMPAIGN_LEASE_MS || 90000));

  let timer = null;
  let running = false;

  async function resolvePersistentCredentials(campaign) {
    // Scheduled/background campaigns MUST use persistent authorized credentials.
    // Never silently substitute another provider or expired temporary credentials.
    const ctx = {
      flow: 'user',
      appId: campaign.appId,
      orgId: campaign.orgId || null,
      userId: campaign.ownerUserId,
    };

    if (campaign.providerRef !== null && campaign.providerRef !== undefined) {
      const creds = await vault.resolve(ctx, campaign.providerRef);
      if (!creds || creds.mode !== 'database') {
        const err = new Error('Persistent telephony credentials are missing or expired. Reconnect a saved account.');
        err.code = 'persistent_credentials_required';
        throw err;
      }
      if (campaign.providerType && creds.provider !== campaign.providerType) {
        const err = new Error(`Provider mismatch: expected ${campaign.providerType} but credential is for ${creds.provider}.`);
        err.code = 'provider_mismatch';
        throw err;
      }
      return { credentials: creds, adapter: providers.resolve(creds.provider) };
    }

    if (campaign.providerType) {
      // Explicit providerType without ref: check user's default database credential first, then server env for that exact provider only
      const saved = campaign.ownerUserId ? await vault.resolve(ctx, null).catch(() => null) : null;
      if (saved && saved.mode === 'database' && saved.provider === campaign.providerType) {
        return { credentials: saved, adapter: providers.resolve(saved.provider) };
      }
      const adapter = providers.resolve(campaign.providerType);
      if (adapter.configured()) {
        return { credentials: null, adapter };
      }
      const err = new Error(`Configured provider "${campaign.providerType}" is unavailable; refusing silent substitution.`);
      err.code = 'provider_unavailable';
      throw err;
    }

    // When both providerRef and providerType are omitted, resolve user's saved default database account first
    if (campaign.ownerUserId) {
      const savedDefault = await vault.resolve(ctx, null).catch(() => null);
      if (savedDefault && savedDefault.mode === 'database') {
        return { credentials: savedDefault, adapter: providers.resolve(savedDefault.provider) };
      }
    }

    const defaultAdapter = providers.resolve();
    if (!defaultAdapter.configured()) {
      const err = new Error('No persistent telephony provider is configured.');
      err.code = 'telephony_unconfigured';
      throw err;
    }
    return { credentials: null, adapter: defaultAdapter };
  }

  async function checkPreDialCompliance(campaign, recipient) {
    // 1. Suppression list check
    if (await campaignStore.isSuppressed(campaign.appId, campaign.orgId, recipient.phone)) {
      return { ok: false, status: 'opted_out', reason: 'suppressed_dnc' };
    }

    // 2. Contact consent & opt-out check (re-read latest contact state)
    const adminCtx = {
      flow: 'user',
      isAdmin: true,
      appId: campaign.appId,
      orgId: campaign.orgId || null,
      userId: campaign.ownerUserId,
    };
    const allContacts = await saasStore.listContacts(adminCtx);
    const matchingContacts = allContacts.filter((c) => c.phone === recipient.phone);
    if (matchingContacts.some((c) => c.optedOut || c.consentStatus === 'revoked')) {
      return { ok: false, status: 'opted_out', reason: 'contact_opted_out' };
    }
    const contactMatch = recipient.contactId
      ? matchingContacts.find((c) => c.contactId === recipient.contactId)
      : matchingContacts[0];
    const hasConsent = contactMatch
      ? contactMatch.consentStatus === 'granted' && !contactMatch.optedOut
      : Boolean(recipient.consentGranted);
    if (!hasConsent) {
      return { ok: false, status: 'skipped', reason: 'missing_consent' };
    }

    // 3. Duplicate active call check
    if (!campaign.dryRun) {
      const active = await sessionStore.hasActiveCallTo(campaign.appId, campaign.orgId, recipient.phone);
      if (active) {
        return { ok: false, status: 'retry_scheduled', reason: 'active_call_in_progress' };
      }
    }

    return { ok: true, contact: contactMatch || null };
  }

  async function processRecipient(campaign, recipient, now = new Date()) {
    // Recheck live campaign state immediately before dispatch so pause/cancel takes effect immediately
    const latestCampaign = await campaignStore.getCampaign(campaign.campaignId);
    if (!latestCampaign || latestCampaign.status !== 'running') {
      await campaignStore.updateRecipient(recipient.recipientId, {
        status: 'queued',
        attemptsCount: Math.max(0, recipient.attemptsCount - 1),
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      return;
    }

    const compliance = await checkPreDialCompliance(campaign, recipient);
    if (!compliance.ok) {
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      if (compliance.status === 'retry_scheduled') {
        const nextAt = new Date(now.getTime() + (campaign.retryPolicy?.retryDelaySeconds || 300) * 1000).toISOString();
        await campaignStore.updateRecipient(recipient.recipientId, {
          status: 'retry_scheduled',
          nextAttemptAt: nextAt,
          lastError: compliance.reason,
          leaseOwner: null,
          leaseExpiresAt: null,
        });
        return;
      }
      await campaignStore.createAttempt({
        campaignId: campaign.campaignId,
        recipientId: recipient.recipientId,
        appId: campaign.appId,
        orgId: campaign.orgId,
        attemptNumber: recipient.attemptsCount,
        status: 'skipped',
        dryRun: campaign.dryRun,
        errorCode: compliance.reason,
        errorMessage: `Skipped before dial: ${compliance.reason}`,
        endedAt: now.toISOString(),
      });
      await campaignStore.updateRecipient(recipient.recipientId, {
        status: compliance.status,
        skipReason: compliance.reason,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      return;
    }

    // Dry-run mode: zero real calls and zero paid provider requests
    if (campaign.dryRun) {
      await campaignStore.createAttempt({
        campaignId: campaign.campaignId,
        recipientId: recipient.recipientId,
        appId: campaign.appId,
        orgId: campaign.orgId,
        attemptNumber: recipient.attemptsCount,
        status: 'dry_run_completed',
        carrier: campaign.providerType || 'dry-run',
        dryRun: true,
        durationSeconds: 0,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        endedAt: now.toISOString(),
      });
      await campaignStore.updateRecipient(recipient.recipientId, {
        status: 'completed',
        lastCallStatus: 'dry_run',
        outcome: 'dry_run_verified',
        durationSeconds: 0,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      return;
    }

    // Live execution: verify persistent credentials & callback readiness
    let credBundle;
    try {
      credBundle = await resolvePersistentCredentials(campaign);
      require('../exotelMedia').preflight(credBundle.credentials,campaign.agentSnapshot);
    } catch (credErr) {
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      await campaignStore.updateCampaign(campaign.campaignId, null, {
        status: 'paused',
        pausedAt: now.toISOString(),
        lastError: credErr.message,
      });
      await campaignStore.updateRecipient(recipient.recipientId, {
        status: 'queued',
        attemptsCount: Math.max(0, recipient.attemptsCount - 1),
        lastError: credErr.message,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      return;
    }

    if (process.env.NODE_ENV === 'production' && !callbackReady()) {
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      await campaignStore.updateCampaign(campaign.campaignId, null, {
        status: 'paused',
        pausedAt: now.toISOString(),
        lastError: 'Public HTTPS callback URL is not configured.',
      });
      await campaignStore.updateRecipient(recipient.recipientId, {
        status: 'queued',
        attemptsCount: Math.max(0, recipient.attemptsCount - 1),
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      return;
    }

    // Reserve tenant quota
    try {
      await saasStore.checkAndReserveCallQuota(campaign.appId, campaign.orgId);
    } catch (quotaErr) {
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      // Requeue recipient & pause campaign if quota/cost ceiling exceeded
      const isCeiling = ['quota_exceeded', 'cost_ceiling_exceeded'].includes(quotaErr.code);
      await campaignStore.updateRecipient(recipient.recipientId, {
        status: 'queued',
        attemptsCount: Math.max(0, recipient.attemptsCount - 1),
        nextAttemptAt: new Date(now.getTime() + 60000).toISOString(),
        lastError: quotaErr.message,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      if (isCeiling) {
        await campaignStore.updateCampaign(campaign.campaignId, null, {
          status: 'paused',
          pausedAt: now.toISOString(),
          lastError: quotaErr.message,
        });
      }
      return;
    }

    const quotaCfg = getQuotaConfig();
    const maxDurationSeconds = Math.min(
      Number(campaign.limits?.maxCallDurationSeconds || quotaCfg.maxCallDurationSeconds),
      quotaCfg.maxCallDurationSeconds,
    );
    const mergedVars = {
      ...(campaign.agentSnapshot?.variables || {}),
      ...(campaign.variables || {}),
      ...(recipient.variables || {}),
    };

    const attempt = await campaignStore.createAttempt({
      campaignId: campaign.campaignId,
      recipientId: recipient.recipientId,
      appId: campaign.appId,
      orgId: campaign.orgId,
      attemptNumber: recipient.attemptsCount,
      status: 'claiming',
      carrier: credBundle.adapter.id,
      dryRun: false,
    });

    const refund = () => saasStore.releaseCallSlot(campaign.appId, campaign.orgId, 0, true);
    let session;
    try {
      const created = await sessionStore.createSession({
        appId: campaign.appId,
        orgId: campaign.orgId,
        ownerUserId: campaign.ownerUserId,
        subjectUserId: recipient.contactId || recipient.recipientId,
        createdByClientId: campaign.createdByClientId || 'campaign-worker',
        privateProvider: Boolean(credBundle.credentials),
        carrier: credBundle.adapter.id,
        direction: 'outbound',
        agentId: campaign.agentId,
        agentVersion: campaign.agentVersion,
        contactId: recipient.contactId,
        templateId: campaign.templateId,
        campaignId: campaign.campaignId,
        recipientId: recipient.recipientId,
        toNumber: recipient.phone,
        isTestCall: false,
        callStatus: 'queued',
        status: 'created',
        language: campaign.agentSnapshot?.language || 'en-IN',
        consentGranted: true,
        maxDurationSeconds,
        metadata: {
          campaignId: campaign.campaignId,
          recipientId: recipient.recipientId,
          attemptId: attempt.attemptId,
          variables: mergedVars,
          agentSnapshot: campaign.agentSnapshot || null,
        },
        idempotencyKey: `cmp:${campaign.campaignId}:${recipient.recipientId}:${recipient.attemptsCount}`,
      });
      session = created.session;
      // Link attempt to voiceSessionId BEFORE calling provider dial so immediate callbacks or errors can always reconcile it
      await campaignStore.updateAttempt(attempt.attemptId, {
        voiceSessionId: session.voiceSessionId,
      });
      await campaignStore.updateRecipient(recipient.recipientId, {
        lastSessionId: session.voiceSessionId,
      });
    } catch (err) {
      await refund();
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
      await campaignStore.updateAttempt(attempt.attemptId, {
        status: 'failed',
        errorCode: err.code || 'session_create_failed',
        errorMessage: err.message,
        endedAt: new Date().toISOString(),
      });
      await campaignStore.updateRecipient(recipient.recipientId, {
        status: 'failed',
        lastError: err.message,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      return;
    }

    let callResult = null;
    try {
      if (credBundle.credentials) {
        await vault.bind(session.voiceSessionId, credBundle.credentials, maxDurationSeconds);
      }
      await campaignStore.renewLease(recipient.recipientId, workerId, leaseMs);
      const publicBase = resolvePublicBaseUrl();
      callResult = await credBundle.adapter.dial(telephonyService, {
        credentials: credBundle.credentials,
        to: recipient.phone,
        publicBase,
        id: session.voiceSessionId,
        timeLimit: maxDurationSeconds,
      });

      await sessionStore.updateSession(session.voiceSessionId, {
        providerCallSid: callResult.providerCallSid,
        fromNumber: callResult.from,
        callStatus: callResult.status || 'initiated',
        status: 'active',
      });

      await campaignStore.updateAttempt(attempt.attemptId, {
        status: 'dispatched',
        voiceSessionId: session.voiceSessionId,
        providerCallSid: callResult.providerCallSid,
      });

      await campaignStore.updateRecipient(recipient.recipientId, {
        lastSessionId: session.voiceSessionId,
        lastProviderCallSid: callResult.providerCallSid,
        lastCallStatus: callResult.status || 'initiated',
        // Extend lease to max call duration + buffer while call is live
        leaseExpiresAt: new Date(Date.now() + (maxDurationSeconds + 120) * 1000).toISOString(),
      });

      onEvent('call.initiated', {
        appId: campaign.appId,
        orgId: campaign.orgId,
        campaignId: campaign.campaignId,
        recipientId: recipient.recipientId,
        voiceSessionId: session.voiceSessionId,
        providerCallSid: callResult.providerCallSid,
        toNumber: recipient.phone,
      });
    } catch (dialErr) {
      // Ambiguous submission: provider may have accepted the call (timeout, network drop, or post-dial error)
      const isAmbiguous =
        Boolean(callResult) ||
        dialErr?.ambiguous === true ||
        ['ETIMEDOUT', 'ECONNRESET', 'UND_ERR_HEADERS_TIMEOUT', 'AbortError'].includes(dialErr?.code || dialErr?.name);

      if (isAmbiguous) {
        // Retain concurrency reservation until terminal callback or explicit manual reconciliation
        await campaignStore.updateAttempt(attempt.attemptId, {
          status: 'ambiguous',
          voiceSessionId: session.voiceSessionId,
          providerCallSid: callResult?.providerCallSid || null,
          errorCode: dialErr?.code || 'ambiguous_submission',
          errorMessage: 'Provider submission outcome is uncertain; reconciliation required before retrying.',
          reconciled: false,
        });
        await campaignStore.updateRecipient(recipient.recipientId, {
          status: 'ambiguous',
          lastSessionId: session.voiceSessionId,
          lastProviderCallSid: callResult?.providerCallSid || null,
          lastError: 'Ambiguous provider submission; reconcile before retry',
          leaseOwner: null,
          leaseExpiresAt: null,
        });
        return;
      }

      // Definite pre-acceptance rejection: safe to mark failed & schedule retry if eligible
      const message = credBundle.adapter.failureMessage ? credBundle.adapter.failureMessage(dialErr) : dialErr.message;
      await sessionStore.terminateSession(session.voiceSessionId, {
        callStatus: 'failed',
        failureReason: message,
        outcome: 'dial_failed',
      });
      await refund();
      await handleCallTerminalOutcome({
        voiceSessionId: session.voiceSessionId,
        callStatus: 'failed',
        durationSeconds: 0,
        failureReason: message,
      });
    }
  }

  async function handleCallTerminalOutcome({
    voiceSessionId,
    callStatus,
    durationSeconds = 0,
    outcome = null,
    failureReason = null,
    carrierCost = null,
  }) {
    const attempt = await campaignStore.findAttemptBySessionId(voiceSessionId);
    if (!attempt) return null;

    const campaign = await campaignStore.getCampaign(attempt.campaignId);
    const recipient = await campaignStore.getRecipient(attempt.recipientId);
    if (!campaign || !recipient) return null;

    const quotaCfg = getQuotaConfig();
    const estimatedCostUsd = Number(((Math.max(0, durationSeconds) / 60) * quotaCfg.estimatedCostPerMinuteUsd).toFixed(6));
    const actualCostUsd = carrierCost?.amount != null ? Number(carrierCost.amount) : null;
    const currency = carrierCost?.currency || 'USD';
    const nowIso = new Date().toISOString();

    await campaignStore.updateAttempt(attempt.attemptId, {
      status: ['completed', 'failed', 'busy', 'no-answer', 'canceled'].includes(callStatus) ? callStatus : 'failed',
      durationSeconds: Number(durationSeconds || 0),
      estimatedCostUsd,
      actualCostUsd,
      currency,
      errorMessage: failureReason || null,
      endedAt: nowIso,
    });

    const retryPolicy = campaign.retryPolicy || { maxRetries: 1, retryDelaySeconds: 300, retryOn: ['busy', 'no-answer', 'failed'] };
    const retryable =
      outcome !== 'opted_out' &&
      Array.isArray(retryPolicy.retryOn) &&
      retryPolicy.retryOn.includes(callStatus) &&
      recipient.attemptsCount <= Number(retryPolicy.maxRetries || 0);

    let nextStatus = callStatus === 'completed' ? 'completed' : 'failed';
    let nextAttemptAt = null;
    if (outcome === 'opted_out') {
      nextStatus = 'opted_out';
      await campaignStore.addSuppression({
        appId: campaign.appId,
        orgId: campaign.orgId,
        phone: recipient.phone,
        reason: 'Spoken opt-out during campaign call',
        source: 'opt_out',
      });
    } else if (retryable) {
      nextStatus = 'retry_scheduled';
      nextAttemptAt = new Date(Date.now() + Number(retryPolicy.retryDelaySeconds || 300) * 1000).toISOString();
    }

    const wasHoldingSlot = recipient.status === 'calling' || recipient.status === 'ambiguous';
    await campaignStore.updateRecipient(recipient.recipientId, {
      status: nextStatus,
      lastCallStatus: callStatus,
      outcome: outcome || callStatus,
      lastError: failureReason || null,
      durationSeconds: Number(recipient.durationSeconds || 0) + Number(durationSeconds || 0),
      estimatedCostUsd: Number((Number(recipient.estimatedCostUsd || 0) + estimatedCostUsd).toFixed(6)),
      actualCostUsd:
        actualCostUsd != null
          ? Number((Number(recipient.actualCostUsd || 0) + actualCostUsd).toFixed(6))
          : recipient.actualCostUsd,
      currency,
      nextAttemptAt,
      leaseOwner: null,
      leaseExpiresAt: null,
    });

    if (wasHoldingSlot) {
      await campaignStore.releaseCampaignConcurrency?.(campaign.campaignId);
    }
    const refreshed = await campaignStore.refreshCampaignMetrics(campaign.campaignId);
    await maybeCompleteCampaign(refreshed);
    return refreshed;
  }

  async function maybeCompleteCampaign(campaign) {
    if (!campaign || campaign.status !== 'running') return campaign;
    const m = campaign.metrics || {};
    const remaining = (m.pending || 0) + (m.queued || 0) + (m.calling || 0) + (m.retryScheduled || 0) + (m.ambiguous || 0);
    if (remaining === 0) {
      const done = await campaignStore.updateCampaign(campaign.campaignId, null, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      onEvent('campaign.completed', {
        appId: campaign.appId,
        orgId: campaign.orgId,
        campaignId: campaign.campaignId,
        name: campaign.name,
        metrics: done.metrics,
      });
      return done;
    }
    return campaign;
  }

  async function tick(now = new Date()) {
    if (running) return { skipped: true };
    running = true;
    try {
      // 1. Crash recovery: reclaim expired leases (marking uncertain in-flight calls ambiguous) & reconcile persisted concurrency
      const reclaimed = await campaignStore.reclaimExpiredLeases(now);
      for (const r of reclaimed) {
        await campaignStore.refreshCampaignMetrics(r.campaignId);
        await campaignStore.syncCampaignConcurrency?.(r.campaignId);
      }

      // 2. Promote due scheduled campaigns
      const due = await campaignStore.findDueScheduledCampaigns(now);
      for (const camp of due) {
        await campaignStore.enqueuePendingRecipients(camp.campaignId);
        const updated = await campaignStore.updateCampaign(camp.campaignId, null, {
          status: 'running',
          startedAt: camp.startedAt || now.toISOString(),
        });
        await campaignStore.refreshCampaignMetrics(camp.campaignId);
        onEvent('campaign.started', {
          appId: updated.appId,
          orgId: updated.orgId,
          campaignId: updated.campaignId,
          name: updated.name,
          dryRun: updated.dryRun,
        });
      }

      // 3. Process running campaigns
      const activeCampaigns = await campaignStore.listRunningCampaigns();
      let dispatched = 0;

      for (const camp of activeCampaigns) {
        const windowCheck = isWithinCallingWindow(camp.schedule, now);
        if (!windowCheck.allowed) {
          if (windowCheck.reason === 'past_end_time') {
            await campaignStore.cancelRemainingRecipients(camp.campaignId);
            const refreshed = await campaignStore.refreshCampaignMetrics(camp.campaignId);
            await maybeCompleteCampaign(refreshed);
          }
          continue;
        }

        // Enforce campaign & daily spending limits before claiming
        if (!camp.dryRun) {
          const currentCampaignSpend = Number(camp.metrics?.actualSpendUsd || camp.metrics?.estimatedSpendUsd || 0);
          if (camp.limits?.campaignSpendLimitUsd > 0 && currentCampaignSpend >= camp.limits.campaignSpendLimitUsd) {
            await campaignStore.updateCampaign(camp.campaignId, null, {
              status: 'paused',
              pausedAt: now.toISOString(),
              lastError: `Campaign spending limit ($${camp.limits.campaignSpendLimitUsd}) reached.`,
            });
            continue;
          }
          const dailySpend = await campaignStore.getDailySpendUsd(camp.appId, camp.orgId, now);
          if (camp.limits?.dailySpendLimitUsd > 0 && dailySpend >= camp.limits.dailySpendLimitUsd) {
            continue; // Wait until next day window without failing campaign
          }
        }

        const maxConcurrent = Math.max(1, Number(camp.limits?.maxConcurrentCalls || 2));

        while (await campaignStore.reserveCampaignConcurrency(camp.campaignId, maxConcurrent)) {
          const claimed = await campaignStore.claimNextRecipient(camp.campaignId, workerId, leaseMs, now);
          if (!claimed) {
            await campaignStore.releaseCampaignConcurrency(camp.campaignId);
            break;
          }
          dispatched++;
          await processRecipient(camp, claimed, now);
        }

        const refreshed = await campaignStore.refreshCampaignMetrics(camp.campaignId);
        await maybeCompleteCampaign(refreshed);
      }

      return { reclaimed: reclaimed.length, promoted: due.length, dispatched };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      void tick().catch(() => {});
    }, pollIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    workerId,
    tick,
    start,
    stop,
    handleCallTerminalOutcome,
    resolvePersistentCredentials,
  };
}

module.exports = {
  createCampaignWorker,
};

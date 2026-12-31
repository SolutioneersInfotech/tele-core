const { assertSessionAccess, AuthPolicyError } = require('../auth/authService');
const { defaultRecordingService } = require('../services/recordingService');

function mountRecordingRoutes(router, deps = {}) {
  const {
    authService,
    sessionStore,
    recordingService = defaultRecordingService,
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

  // --- Recording Settings & Storage Stats ---
  router.get('/recordings/settings', readAuth, async (req, res) => {
    try {
      const [settings, stats, storageCheck] = await Promise.all([
        recordingService.store.getSettings(req.authContext.appId, req.authContext.orgId),
        recordingService.store.getStorageStats(req.authContext.appId, req.authContext.orgId),
        recordingService.storage.verifyConnection(),
      ]);
      res.json({ settings, stats, storage: storageCheck });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load recording settings');
    }
  });

  router.put('/recordings/settings', writeAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const patch = { updatedByUserId: req.authContext.userId || req.authContext.clientId };
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (['none', 'r2', 's3', 'memory_test'].includes(body.storageProvider)) patch.storageProvider = body.storageProvider;
      if (body.retentionDays !== undefined) {
        const days = Number(body.retentionDays);
        if (!Number.isInteger(days) || days < 1 || days > 365) {
          throw new AuthPolicyError(400, 'invalid_retention', 'retentionDays must be an integer between 1 and 365');
        }
        patch.retentionDays = days;
      }
      if (typeof body.allowDownload === 'boolean') patch.allowDownload = body.allowDownload;
      if (typeof body.deleteFromProviderAfterIngest === 'boolean') {
        patch.deleteFromProviderAfterIngest = body.deleteFromProviderAfterIngest;
      }
      if (typeof body.disclosureText === 'string') patch.disclosureText = body.disclosureText.trim().slice(0, 500);

      const saved = await recordingService.store.saveSettings(req.authContext.appId, req.authContext.orgId, patch);
      res.json(saved);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to save recording settings');
    }
  });

  router.post('/recordings/settings/verify', writeAuth, async (_req, res) => {
    try {
      const status = await recordingService.storage.verifyConnection();
      res.json(status);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to verify recording storage');
    }
  });

  // --- Session Recording Lifecycle ---
  router.get('/sessions/:sessionId/recording', readAuth, async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.params.sessionId);
      if (!session) throw new AuthPolicyError(404, 'session_not_found', 'Voice session not found');
      assertSessionAccess(req.authContext, session, { requestedOrgId: req.query.orgId });
      const data = await recordingService.buildSignedPlayback(session, req.authContext, {
        download: req.query.download === 'true',
      });
      res.json(data);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to fetch recording');
    }
  });

  router.post('/sessions/:sessionId/recording/consent', writeAuth, async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.params.sessionId);
      if (!session) throw new AuthPolicyError(404, 'session_not_found', 'Voice session not found');
      assertSessionAccess(req.authContext, session);
      const rec = await recordingService.recordConsent(session, req.authContext, {
        consentGranted: Boolean(req.body?.consentGranted),
        evidence: req.body?.evidence || 'Explicit caller consent',
      });
      res.json(rec);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update recording consent');
    }
  });

  router.post('/sessions/:sessionId/recording/ingest', writeAuth, async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.params.sessionId);
      if (!session) throw new AuthPolicyError(404, 'session_not_found', 'Voice session not found');
      assertSessionAccess(req.authContext, session);
      if (typeof req.body?.audioBase64 !== 'string' || !req.body.audioBase64) {
        throw new AuthPolicyError(400, 'invalid_media', 'audioBase64 is required');
      }
      const audioBuffer = Buffer.from(req.body.audioBase64, 'base64');
      const rec = await recordingService.ingestRecording(session, req.authContext, {
        audioBuffer,
        contentType: req.body?.contentType || 'audio/mpeg',
        durationSeconds: Number(req.body?.durationSeconds || session.durationSeconds || 0),
        provider: req.body?.provider || session.carrier,
        providerRecordingSid: req.body?.providerRecordingSid || null,
      });
      res.status(201).json(rec);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to ingest recording');
    }
  });

  router.delete('/sessions/:sessionId/recording', writeAuth, async (req, res) => {
    try {
      const session = await sessionStore.getSession(req.params.sessionId);
      if (!session) throw new AuthPolicyError(404, 'session_not_found', 'Voice session not found');
      assertSessionAccess(req.authContext, session);
      const deleted = await recordingService.deleteRecording(session, req.authContext);
      res.json(deleted);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete recording');
    }
  });

  // Short-lived HMAC-signed private media stream (never permanent public URL)
  router.get('/recordings/:recordingId/media', async (req, res) => {
    try {
      const media = await recordingService.readSignedMedia(req.params.recordingId, {
        exp: req.query.exp,
        sig: req.query.sig,
        disposition: req.query.disposition,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Type', media.contentType);
      res.setHeader(
        'Content-Disposition',
        `${media.mode}; filename="recording-${media.recordingId}.mp3"`,
      );
      res.send(media.buffer);
    } catch (err) {
      return handleRouteError(res, err, 'Failed to stream recording media');
    }
  });
}

module.exports = {
  mountRecordingRoutes,
};

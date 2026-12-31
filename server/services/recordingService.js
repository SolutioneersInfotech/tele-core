const crypto = require('node:crypto');
const { RecordingSettingsModel, CallRecordingModel } = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');
const { signMediaPath, verifyMediaSignature } = require('../auth/mediaToken');
const { getDefaultRecordingStorage } = require('./recordingStorage');

const ALLOWED_AUDIO_TYPES = new Set(['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4', 'audio/webm']);
const MAX_RECORDING_BYTES = 25 * 1024 * 1024;

function toIso(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

function scopeKey(appId, orgId) {
  return `${appId}:${orgId || 'null'}`;
}

function normalizeSettings(doc, appId, orgId) {
  const o = doc && typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    appId,
    orgId: orgId || null,
    enabled: Boolean(o?.enabled),
    storageProvider: o?.storageProvider || 'none',
    retentionDays: Number(o?.retentionDays || 30),
    allowDownload: o?.allowDownload !== false,
    deleteFromProviderAfterIngest: Boolean(o?.deleteFromProviderAfterIngest),
    disclosureText: o?.disclosureText || 'This call may be recorded for quality and training purposes.',
    updatedAt: toIso(o?.updatedAt),
  };
}

function normalizeRecording(doc) {
  if (!doc) return null;
  const o = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    recordingId: o.recordingId,
    voiceSessionId: o.voiceSessionId,
    appId: o.appId,
    orgId: o.orgId ?? null,
    ownerUserId: o.ownerUserId ?? null,
    status: o.status,
    consentGranted: Boolean(o.consentGranted),
    consentEvidence: o.consentEvidence ?? null,
    consentTimestamp: toIso(o.consentTimestamp),
    consentWithdrawnAt: toIso(o.consentWithdrawnAt),
    provider: o.provider ?? null,
    storageProvider: o.storageProvider ?? null,
    contentType: o.contentType || 'audio/mpeg',
    sizeBytes: Number(o.sizeBytes || 0),
    durationSeconds: Number(o.durationSeconds || 0),
    encrypted: Boolean(o.encrypted),
    sha256: o.sha256 ?? null,
    expiresAt: toIso(o.expiresAt),
    deletedAt: toIso(o.deletedAt),
    auditLog: Array.isArray(o.auditLog)
      ? o.auditLog.map((e) => ({ action: e.action, actorUserId: e.actorUserId, detail: e.detail, at: toIso(e.at) }))
      : [],
    createdAt: toIso(o.createdAt),
    updatedAt: toIso(o.updatedAt),
  };
}

function createMemoryRecordingStore() {
  const settingsMap = new Map();
  const bySession = new Map();
  const byId = new Map();

  return {
    async getSettings(appId, orgId) {
      return normalizeSettings(settingsMap.get(scopeKey(appId, orgId)), appId, orgId);
    },
    async saveSettings(appId, orgId, patch) {
      const k = scopeKey(appId, orgId);
      const cur = settingsMap.get(k) || { appId, orgId: orgId || null };
      const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
      settingsMap.set(k, next);
      return normalizeSettings(next, appId, orgId);
    },
    async getBySession(voiceSessionId) {
      const doc = bySession.get(voiceSessionId) || null;
      return doc ? { ...doc } : null;
    },
    async getById(recordingId) {
      const doc = byId.get(recordingId) || null;
      return doc ? { ...doc } : null;
    },
    async upsertRecording(voiceSessionId, data, auditEntry = null) {
      const existing = bySession.get(voiceSessionId);
      const now = new Date().toISOString();
      const rec = {
        recordingId: existing?.recordingId || `rec_${crypto.randomUUID()}`,
        voiceSessionId,
        ...existing,
        ...data,
        auditLog: [
          ...(existing?.auditLog || []),
          ...(auditEntry ? [{ ...auditEntry, at: now }] : []),
        ],
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      bySession.set(voiceSessionId, rec);
      byId.set(rec.recordingId, rec);
      return { ...rec };
    },
    async appendAudit(recordingId, entry) {
      const rec = byId.get(recordingId);
      if (!rec) return null;
      rec.auditLog = [...(rec.auditLog || []), { ...entry, at: new Date().toISOString() }];
      rec.updatedAt = new Date().toISOString();
      return { ...rec };
    },
    async getStorageStats(appId, orgId) {
      let count = 0;
      let totalBytes = 0;
      for (const r of byId.values()) {
        if (r.appId === appId && (r.orgId || null) === (orgId || null) && r.status === 'available') {
          count++;
          totalBytes += Number(r.sizeBytes || 0);
        }
      }
      return { availableCount: count, totalBytes };
    },
    async findExpired(now = new Date()) {
      const nowMs = now.getTime();
      return Array.from(byId.values()).filter(
        (r) => r.status === 'available' && r.expiresAt && new Date(r.expiresAt).getTime() <= nowMs,
      );
    },
    clear() {
      settingsMap.clear();
      bySession.clear();
      byId.clear();
    },
  };
}

function createMongoRecordingStore(models = {}) {
  const Settings = models.RecordingSettingsModel || RecordingSettingsModel;
  const Recordings = models.CallRecordingModel || CallRecordingModel;

  return {
    async getSettings(appId, orgId) {
      const doc = await Settings.findOne({ scopeKey: scopeKey(appId, orgId) }).lean();
      return normalizeSettings(doc, appId, orgId);
    },
    async saveSettings(appId, orgId, patch) {
      const k = scopeKey(appId, orgId);
      const doc = await Settings.findOneAndUpdate(
        { scopeKey: k },
        { $setOnInsert: { scopeKey: k, appId, orgId: orgId || null }, $set: patch },
        { upsert: true, new: true },
      ).lean();
      return normalizeSettings(doc, appId, orgId);
    },
    async getBySession(voiceSessionId) {
      return Recordings.findOne({ voiceSessionId }).lean();
    },
    async getById(recordingId) {
      return Recordings.findOne({ recordingId }).lean();
    },
    async upsertRecording(voiceSessionId, data, auditEntry = null) {
      const { _id, recordingId: _rid, voiceSessionId: _vsid, createdAt: _c, updatedAt: _u, auditLog: _al, ...safe } = data || {};
      const update = {
        $setOnInsert: { recordingId: `rec_${crypto.randomUUID()}`, voiceSessionId },
        $set: safe,
      };
      if (auditEntry) update.$push = { auditLog: { ...auditEntry, at: new Date() } };
      return Recordings.findOneAndUpdate({ voiceSessionId }, update, { upsert: true, new: true }).lean();
    },
    async appendAudit(recordingId, entry) {
      return Recordings.findOneAndUpdate(
        { recordingId },
        { $push: { auditLog: { ...entry, at: new Date() } } },
        { new: true },
      ).lean();
    },
    async getStorageStats(appId, orgId) {
      const [row] = await Recordings.aggregate([
        { $match: { appId, orgId: orgId || null, status: 'available' } },
        { $group: { _id: null, availableCount: { $sum: 1 }, totalBytes: { $sum: '$sizeBytes' } } },
      ]);
      return { availableCount: row?.availableCount || 0, totalBytes: row?.totalBytes || 0 };
    },
    async findExpired(now = new Date()) {
      return Recordings.find({ status: 'available', expiresAt: { $ne: null, $lte: now } }).limit(50).lean();
    },
    clear() {},
  };
}

function getDefaultRecordingStore() {
  if (process.env.MONGODB_URI) return createMongoRecordingStore();
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory recording store is prohibited.');
  }
  return createMemoryRecordingStore();
}

const defaultRecordingStore = getDefaultRecordingStore();

function createRecordingService(deps = {}) {
  const store = deps.store || defaultRecordingStore;
  const storage = deps.storage || getDefaultRecordingStorage();

  async function recordConsent(session, authContext, { consentGranted, evidence = 'Explicit recording consent' }) {
    const settings = await store.getSettings(session.appId, session.orgId);
    if (!settings.enabled && consentGranted) {
      throw new AuthPolicyError(409, 'recording_disabled', 'Call recording is disabled in tenant settings.');
    }
    const nowIso = new Date().toISOString();
    const rec = await store.upsertRecording(
      session.voiceSessionId,
      {
        appId: session.appId,
        orgId: session.orgId || null,
        ownerUserId: session.ownerUserId || authContext.userId || null,
        status: consentGranted ? 'recording' : 'disabled',
        consentGranted: Boolean(consentGranted),
        consentEvidence: consentGranted ? String(evidence).slice(0, 300) : null,
        consentTimestamp: consentGranted ? nowIso : null,
        consentWithdrawnAt: consentGranted ? null : nowIso,
      },
      {
        action: consentGranted ? 'consent_granted' : 'consent_withdrawn',
        actorUserId: authContext.userId || authContext.clientId || 'system',
        detail: String(evidence).slice(0, 200),
      },
    );
    return normalizeRecording(rec);
  }

  async function ingestRecording(session, authContext, { audioBuffer, contentType = 'audio/mpeg', durationSeconds = 0, provider = null, providerRecordingSid = null }) {
    const settings = await store.getSettings(session.appId, session.orgId);
    if (!settings.enabled) {
      throw new AuthPolicyError(409, 'recording_disabled', 'Call recording is disabled in tenant settings.');
    }
    const existing = await store.getBySession(session.voiceSessionId);
    if (!existing?.consentGranted || existing.consentWithdrawnAt) {
      throw new AuthPolicyError(403, 'recording_consent_required', 'Cannot store recording without active explicit recording consent.');
    }
    if (existing.status === 'available' && existing.storageKey) {
      return normalizeRecording(existing); // idempotent ingestion
    }
    if (!storage.isConfigured()) {
      throw new AuthPolicyError(503, 'storage_unconfigured', 'Private object storage is not configured.');
    }
    if (!ALLOWED_AUDIO_TYPES.has(contentType)) {
      throw new AuthPolicyError(400, 'invalid_media_type', `Unsupported recording content type: ${contentType}`);
    }
    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0 || audioBuffer.length > MAX_RECORDING_BYTES) {
      throw new AuthPolicyError(400, 'invalid_media_size', 'Recording media must be between 1 byte and 25 MB.');
    }

    const storageKey = `recordings/${session.appId}/${session.orgId || 'personal'}/${session.voiceSessionId}.enc`;
    const putRes = await storage.putObject(storageKey, audioBuffer, contentType);
    const expiresAt = new Date(Date.now() + Number(settings.retentionDays || 30) * 86400000).toISOString();

    const updated = await store.upsertRecording(
      session.voiceSessionId,
      {
        status: 'available',
        provider: provider || session.carrier || 'unknown',
        providerRecordingSid,
        storageProvider: storage.provider,
        storageKey: putRes.storageKey,
        contentType,
        sizeBytes: putRes.sizeBytes,
        durationSeconds: Number(durationSeconds || session.durationSeconds || 0),
        encrypted: true,
        sha256: putRes.sha256,
        expiresAt,
      },
      {
        action: 'ingested',
        actorUserId: authContext?.userId || authContext?.clientId || 'system',
        detail: `Stored ${putRes.sizeBytes} bytes encrypted in ${storage.provider}`,
      },
    );
    return normalizeRecording(updated);
  }

  async function buildSignedPlayback(session, authContext, { download = false } = {}) {
    const rec = await store.getBySession(session.voiceSessionId);
    const settings = await store.getSettings(session.appId, session.orgId);
    if (!rec) {
      if (!settings.enabled) {
        throw new AuthPolicyError(501, 'recording_disabled', 'Call recordings are disabled by default until enabled and configured in Recording Settings.');
      }
      throw new AuthPolicyError(404, 'recording_not_found', 'No recording available for this session.');
    }
    if (rec.status !== 'available' || !rec.storageKey) {
      return { ...normalizeRecording(rec), playbackUrl: null, downloadUrl: null, allowDownload: settings.allowDownload };
    }
    if (rec.expiresAt && new Date(rec.expiresAt).getTime() <= Date.now()) {
      throw new AuthPolicyError(410, 'recording_expired', 'Recording retention period has expired.');
    }
    if (download && !settings.allowDownload) {
      throw new AuthPolicyError(403, 'download_forbidden', 'Recording downloads are disabled by tenant policy.');
    }
    const playbackToken = signMediaPath(`rec_${rec.recordingId}_inline.mp3`, 120);
    const downloadToken = settings.allowDownload ? signMediaPath(`rec_${rec.recordingId}_attachment.mp3`, 120) : null;
    await store.appendAudit(rec.recordingId, {
      action: download ? 'download_signed' : 'playback_signed',
      actorUserId: authContext.userId || authContext.clientId || 'system',
      detail: 'Issued 120s signed media URL',
    });
    const latest = await store.getById(rec.recordingId);
    return {
      ...normalizeRecording(latest),
      allowDownload: settings.allowDownload,
      retentionDays: settings.retentionDays,
      playbackUrl: `/api/v1/recordings/${encodeURIComponent(rec.recordingId)}/media?exp=${playbackToken.exp}&sig=${encodeURIComponent(playbackToken.sig)}&disposition=inline`,
      downloadUrl: downloadToken
        ? `/api/v1/recordings/${encodeURIComponent(rec.recordingId)}/media?exp=${downloadToken.exp}&sig=${encodeURIComponent(downloadToken.sig)}&disposition=attachment`
        : null,
    };
  }

  async function readSignedMedia(recordingId, { exp, sig, disposition = 'inline' }) {
    const mode = disposition === 'attachment' ? 'attachment' : 'inline';
    const check = verifyMediaSignature(`rec_${recordingId}_${mode}.mp3`, exp, sig);
    if (!check.valid) {
      throw new AuthPolicyError(403, 'forbidden_media', 'Invalid or expired signed recording URL');
    }
    const rec = await store.getById(recordingId);
    if (!rec || rec.status !== 'available' || !rec.storageKey) {
      throw new AuthPolicyError(404, 'recording_not_found', 'Recording not found or no longer available');
    }
    if (rec.expiresAt && new Date(rec.expiresAt).getTime() <= Date.now()) {
      throw new AuthPolicyError(410, 'recording_expired', 'Recording retention period has expired.');
    }
    const buffer = await storage.getObject(rec.storageKey);
    return { buffer, contentType: rec.contentType || 'audio/mpeg', recordingId: rec.recordingId, mode };
  }

  async function deleteRecording(session, authContext) {
    const rec = await store.getBySession(session.voiceSessionId);
    if (!rec) throw new AuthPolicyError(404, 'recording_not_found', 'Recording not found');
    if (rec.storageKey) {
      const removed = await storage.deleteObject(rec.storageKey);
      if (!removed) {
        throw new AuthPolicyError(502, 'storage_delete_failed', 'Failed to delete recording from private storage; retry again.');
      }
    }
    const updated = await store.upsertRecording(
      session.voiceSessionId,
      { status: 'deleted', storageKey: null, deletedAt: new Date().toISOString() },
      { action: 'deleted', actorUserId: authContext.userId || authContext.clientId || 'system', detail: 'Recording deleted by authorized user' },
    );
    return normalizeRecording(updated);
  }

  async function cleanupExpiredRecordings(now = new Date()) {
    const expired = await store.findExpired(now);
    let cleaned = 0;
    for (const rec of expired) {
      if (rec.storageKey) {
        const removed = await storage.deleteObject(rec.storageKey).catch(() => false);
        if (!removed) continue; // retain storageKey for retry on next sweep
      }
      await store.upsertRecording(
        rec.voiceSessionId,
        { status: 'expired', storageKey: null },
        { action: 'expired', actorUserId: 'retention-worker', detail: 'Retention period elapsed; media purged' },
      );
      cleaned++;
    }
    return cleaned;
  }

  let cleanupTimer = null;
  function startRetentionWorker(intervalMs = 3600000) {
    if (cleanupTimer) return;
    cleanupTimer = setInterval(() => {
      void cleanupExpiredRecordings().catch(() => {});
    }, intervalMs);
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
  }
  function stopRetentionWorker() {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }

  return {
    store,
    storage,
    recordConsent,
    ingestRecording,
    buildSignedPlayback,
    readSignedMedia,
    deleteRecording,
    cleanupExpiredRecordings,
    startRetentionWorker,
    stopRetentionWorker,
  };
}

const defaultRecordingService = createRecordingService();

module.exports = {
  createMemoryRecordingStore,
  createMongoRecordingStore,
  defaultRecordingStore,
  createRecordingService,
  defaultRecordingService,
};

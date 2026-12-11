const mongoose = require('mongoose');

const voiceSessionSchema = new mongoose.Schema(
  {
    voiceSessionId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    subjectUserId: { type: String, default: null, index: true },
    createdByClientId: { type: String, required: true, index: true },
    externalSessionId: { type: String, default: null },
    interviewSessionId: { type: String, default: null },
    targetRole: { type: String, default: null },
    language: { type: String, required: true, default: 'en-IN' },
    consentGranted: { type: Boolean, required: true, default: true },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['created', 'active', 'ended'], default: 'created' },
    endedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'voice_sessions',
  },
);

const idempotencyRecordSchema = new mongoose.Schema(
  {
    scopeKey: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true },
    payloadHash: { type: String, required: true },
    voiceSessionId: { type: String, required: true },
    createdAt: { type: Date, default: Date.now, expires: 86400 },
  },
  {
    collection: 'idempotency_records',
  },
);

const messageDispatchSchema = new mongoose.Schema(
  {
    messageId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null },
    createdByClientId: { type: String, required: true },
    to: { type: String, required: true },
    channel: { type: String, default: 'voice' },
    template: { type: mongoose.Schema.Types.Mixed, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, default: 'accepted' },
  },
  {
    timestamps: true,
    collection: 'message_dispatches',
  },
);

const VoiceSessionModel =
  mongoose.models.VoiceSession || mongoose.model('VoiceSession', voiceSessionSchema);
const IdempotencyRecordModel =
  mongoose.models.IdempotencyRecord || mongoose.model('IdempotencyRecord', idempotencyRecordSchema);
const MessageDispatchModel =
  mongoose.models.MessageDispatch || mongoose.model('MessageDispatch', messageDispatchSchema);

module.exports = {
  VoiceSessionModel,
  IdempotencyRecordModel,
  MessageDispatchModel,
};

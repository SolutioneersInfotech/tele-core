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
    direction: { type: String, enum: ['browser', 'outbound', 'inbound'], default: 'browser' },
    agentId: { type: String, default: null, index: true },
    agentVersion: { type: Number, default: null },
    contactId: { type: String, default: null, index: true },
    templateId: { type: String, default: null },
    toNumber: { type: String, default: null, index: true },
    fromNumber: { type: String, default: null },
    privateProvider: { type: Boolean, default: false },
    carrier: String, carrierCost: { type: Object, default: null }, carrierLeg: String,
    providerCallSid: { type: String, default: null, index: true },
    isTestCall: { type: Boolean, default: false },
    callStatus: {
      type: String,
      enum: ['created', 'queued', 'initiated', 'ringing', 'in-progress', 'completed', 'failed', 'busy', 'no-answer', 'canceled', 'ended'],
      default: 'created',
    },
    status: { type: String, enum: ['created', 'active', 'ended'], default: 'created' },
    outcome: { type: String, default: null },
    failureReason: { type: String, default: null },
    durationSeconds: { type: Number, default: 0 },
    maxDurationSeconds: { type: Number, default: 600 },
    silenceCount: { type: Number, default: 0 },
    endedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'voice_sessions',
  },
);

const conversationTurnSchema = new mongoose.Schema(
  {
    turnId: { type: String, required: true, unique: true },
    voiceSessionId: { type: String, required: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null },
    sequence: { type: Number, required: true },
    role: { type: String, enum: ['system', 'assistant', 'user'], required: true },
    text: { type: String, required: true },
    intent: { type: String, default: null },
    entities: { type: mongoose.Schema.Types.Mixed, default: {} },
    latencyMs: { type: Number, default: null },
  },
  {
    timestamps: true,
    collection: 'conversation_turns',
  },
);
conversationTurnSchema.index({ voiceSessionId: 1, sequence: 1 }, { unique: true });

const agentSchema = new mongoose.Schema(
  {
    agentId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    name: { type: String, required: true },
    useCase: {
      type: String,
      enum: ['lead_qualification', 'appointment_reminder', 'customer_followup', 'custom'],
      default: 'lead_qualification',
    },
    personality: { type: String, default: '' },
    speakingStyle: { type: String, default: '' },
    llmProvider: { type: String, default: '' },
    variables: { type: mongoose.Schema.Types.Mixed, default: {} },
    knowledgeBase: [{ _id: false, title: String, text: String }],
    revisions: { type: [mongoose.Schema.Types.Mixed], select: false, default: undefined },
    systemPrompt: { type: String, required: true },
    greeting: { type: String, default: 'Hello! How can I assist you today?' },
    language: { type: String, default: 'en-IN' },
    ttsProvider: { type: String, enum: ['google', 'sarvam', 'elevenlabs', 'mock'], default: 'google' },
    voiceId: { type: String, default: null },
    modelTier: { type: String, default: null },
    objectives: { type: [String], default: [] },
    maxTurns: { type: Number, default: 12 },
    version: { type: Number, default: 1 },
    status: { type: String, enum: ['active', 'archived'], default: 'active' },
  },
  {
    timestamps: true,
    collection: 'agents',
  },
);

const contactSchema = new mongoose.Schema(
  {
    contactId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    name: { type: String, required: true },
    phone: { type: String, required: true, index: true },
    email: { type: String, default: null },
    company: { type: String, default: null },
    tags: { type: [String], default: [] },
    consentStatus: { type: String, enum: ['granted', 'pending', 'revoked'], default: 'pending' },
    optedOut: { type: Boolean, default: false },
    consentGrantedAt: { type: Date, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'contacts',
  },
);

const callTemplateSchema = new mongoose.Schema(
  {
    templateId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    title: { type: String, required: true },
    type: {
      type: String,
      enum: ['lead_qualification', 'appointment_reminder', 'customer_followup', 'custom'],
      default: 'lead_qualification',
    },
    description: { type: String, default: '' },
    callContext: { type: String, default: '' },
    questions: { type: [String], default: [] },
    desiredOutcome: { type: String, default: '' },
    agentId: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: 'call_templates',
  },
);

const usageMeterSchema = new mongoose.Schema(
  {
    scopeKey: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null },
    periodKey: { type: String, required: true },
    callsCount: { type: Number, default: 0 },
    activeCallsCount: { type: Number, default: 0 },
    totalDurationSeconds: { type: Number, default: 0 },
    ttsCharacters: { type: Number, default: 0 },
    estimatedCostUsd: { type: Number, default: 0 },
  },
  {
    timestamps: true,
    collection: 'usage_meters',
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
const ConversationTurnModel =
  mongoose.models.ConversationTurn || mongoose.model('ConversationTurn', conversationTurnSchema);
const AgentModel = mongoose.models.Agent || mongoose.model('Agent', agentSchema);
const ContactModel = mongoose.models.Contact || mongoose.model('Contact', contactSchema);
const CallTemplateModel =
  mongoose.models.CallTemplate || mongoose.model('CallTemplate', callTemplateSchema);
const UsageMeterModel =
  mongoose.models.UsageMeter || mongoose.model('UsageMeter', usageMeterSchema);
const IdempotencyRecordModel =
  mongoose.models.IdempotencyRecord || mongoose.model('IdempotencyRecord', idempotencyRecordSchema);
const MessageDispatchModel =
  mongoose.models.MessageDispatch || mongoose.model('MessageDispatch', messageDispatchSchema);

module.exports = {
  VoiceSessionModel,
  ConversationTurnModel,
  AgentModel,
  ContactModel,
  CallTemplateModel,
  UsageMeterModel,
  IdempotencyRecordModel,
  MessageDispatchModel,
};

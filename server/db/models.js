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
    campaignId: { type: String, default: null, index: true },
    recipientId: { type: String, default: null, index: true },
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

const campaignSchema = new mongoose.Schema(
  {
    campaignId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    createdByClientId: { type: String, default: 'tele-core-web' },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    status: {
      type: String,
      enum: ['draft', 'scheduled', 'running', 'paused', 'completed', 'cancelled', 'failed'],
      default: 'draft',
      index: true,
    },
    dryRun: { type: Boolean, default: false },
    agentId: { type: String, default: null, index: true },
    agentVersion: { type: Number, default: null },
    agentSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    templateId: { type: String, default: null },
    templateSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    providerRef: { type: String, default: null },
    providerType: { type: String, default: null },
    contactGroup: { type: String, default: null },
    tags: { type: [String], default: [] },
    variables: { type: mongoose.Schema.Types.Mixed, default: {} },
    schedule: {
      timezone: { type: String, default: 'Asia/Kolkata' },
      startAt: { type: Date, default: null },
      endAt: { type: Date, default: null },
      callingWindows: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },
    limits: {
      maxConcurrentCalls: { type: Number, default: 2 },
      dailySpendLimitUsd: { type: Number, default: 25 },
      campaignSpendLimitUsd: { type: Number, default: 50 },
      maxCallDurationSeconds: { type: Number, default: 300 },
    },
    retryPolicy: {
      maxRetries: { type: Number, default: 1 },
      retryDelaySeconds: { type: Number, default: 300 },
      retryOn: { type: [String], default: ['busy', 'no-answer', 'failed'] },
    },
    estimatedCost: { type: mongoose.Schema.Types.Mixed, default: null },
    metrics: { type: mongoose.Schema.Types.Mixed, default: {} },
    startedAt: { type: Date, default: null },
    pausedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: 'campaigns',
  },
);
campaignSchema.index({ appId: 1, orgId: 1, status: 1, createdAt: -1 });
campaignSchema.index({ status: 1, 'schedule.startAt': 1 });

const campaignRecipientSchema = new mongoose.Schema(
  {
    recipientId: { type: String, required: true, unique: true, index: true },
    campaignId: { type: String, required: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    contactId: { type: String, default: null },
    name: { type: String, required: true },
    phone: { type: String, required: true, index: true },
    email: { type: String, default: null },
    company: { type: String, default: null },
    tags: { type: [String], default: [] },
    variables: { type: mongoose.Schema.Types.Mixed, default: {} },
    consentGranted: { type: Boolean, default: false },
    status: {
      type: String,
      enum: [
        'pending',
        'queued',
        'calling',
        'retry_scheduled',
        'ambiguous',
        'completed',
        'failed',
        'skipped',
        'opted_out',
        'cancelled',
      ],
      default: 'pending',
      index: true,
    },
    skipReason: { type: String, default: null },
    lastError: { type: String, default: null },
    attemptsCount: { type: Number, default: 0 },
    maxRetries: { type: Number, default: 1 },
    nextAttemptAt: { type: Date, default: null, index: true },
    lastSessionId: { type: String, default: null },
    lastProviderCallSid: { type: String, default: null },
    lastCallStatus: { type: String, default: null },
    outcome: { type: String, default: null },
    durationSeconds: { type: Number, default: 0 },
    estimatedCostUsd: { type: Number, default: 0 },
    actualCostUsd: { type: Number, default: null },
    currency: { type: String, default: 'USD' },
    leaseOwner: { type: String, default: null },
    leaseExpiresAt: { type: Date, default: null, index: true },
    heartbeatAt: { type: Date, default: null },
    claimedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'campaign_recipients',
  },
);
campaignRecipientSchema.index({ campaignId: 1, phone: 1 }, { unique: true });
campaignRecipientSchema.index({ campaignId: 1, status: 1, nextAttemptAt: 1, leaseExpiresAt: 1 });

const campaignAttemptSchema = new mongoose.Schema(
  {
    attemptId: { type: String, required: true, unique: true, index: true },
    campaignId: { type: String, required: true, index: true },
    recipientId: { type: String, required: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null },
    attemptNumber: { type: Number, required: true },
    status: {
      type: String,
      enum: [
        'claiming',
        'dispatched',
        'in_progress',
        'completed',
        'failed',
        'busy',
        'no-answer',
        'canceled',
        'ambiguous',
        'skipped',
        'dry_run_completed',
      ],
      default: 'claiming',
    },
    voiceSessionId: { type: String, default: null },
    providerCallSid: { type: String, default: null },
    carrier: { type: String, default: null },
    dryRun: { type: Boolean, default: false },
    errorCode: { type: String, default: null },
    errorMessage: { type: String, default: null },
    reconciled: { type: Boolean, default: false },
    reconciledAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: 0 },
    estimatedCostUsd: { type: Number, default: 0 },
    actualCostUsd: { type: Number, default: null },
    currency: { type: String, default: 'USD' },
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'campaign_attempts',
  },
);
campaignAttemptSchema.index({ campaignId: 1, recipientId: 1, attemptNumber: 1 });

const suppressionEntrySchema = new mongoose.Schema(
  {
    suppressionId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    phone: { type: String, required: true },
    reason: { type: String, default: 'Do not call' },
    source: { type: String, enum: ['manual', 'opt_out', 'dnc', 'api'], default: 'manual' },
    createdByUserId: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: 'suppression_entries',
  },
);
suppressionEntrySchema.index({ appId: 1, orgId: 1, phone: 1 }, { unique: true });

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
const CampaignModel =
  mongoose.models.Campaign || mongoose.model('Campaign', campaignSchema);
const CampaignRecipientModel =
  mongoose.models.CampaignRecipient || mongoose.model('CampaignRecipient', campaignRecipientSchema);
const CampaignAttemptModel =
  mongoose.models.CampaignAttempt || mongoose.model('CampaignAttempt', campaignAttemptSchema);
const SuppressionEntryModel =
  mongoose.models.SuppressionEntry || mongoose.model('SuppressionEntry', suppressionEntrySchema);

module.exports = {
  VoiceSessionModel,
  ConversationTurnModel,
  AgentModel,
  ContactModel,
  CallTemplateModel,
  UsageMeterModel,
  IdempotencyRecordModel,
  MessageDispatchModel,
  CampaignModel,
  CampaignRecipientModel,
  CampaignAttemptModel,
  SuppressionEntryModel,
};

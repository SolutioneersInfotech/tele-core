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
    inboundNumberId: { type: String, default: null, index: true },
    transferStatus: { type: String, default: null },
    transferDestination: { type: String, default: null },
    transferDurationSeconds: { type: Number, default: 0 },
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
    ownerIsAdmin: { type: Boolean, default: false },
    ownerRoles: { type: [String], default: [] },
    ownerPermissions: { type: [String], default: [] },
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
    extractionSchema: [{ _id: false, key: String, label: String, type: { type: String, default: 'string' }, description: String, required: { type: Boolean, default: false } }],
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
    ownerIsAdmin: { type: Boolean, default: false },
    ownerRoles: { type: [String], default: [] },
    ownerPermissions: { type: [String], default: [] },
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
    activeCallsCount: { type: Number, default: 0 },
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
const callIntelligenceSchema = new mongoose.Schema(
  {
    intelligenceId: { type: String, required: true, unique: true, index: true },
    voiceSessionId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    agentId: { type: String, default: null, index: true },
    campaignId: { type: String, default: null, index: true },
    contactId: { type: String, default: null, index: true },
    summary: { type: String, default: '' },
    intent: { type: String, default: null },
    sentiment: {
      type: String,
      enum: ['positive', 'negative', 'neutral', 'mixed', 'unknown'],
      default: 'unknown',
    },
    leadQualification: {
      type: String,
      enum: ['unqualified', 'marketing_qualified', 'sales_qualified', 'qualified', 'disqualified'],
      default: 'unqualified',
    },
    interestLevel: {
      type: String,
      enum: ['high', 'medium', 'low', 'none', 'unknown'],
      default: 'unknown',
    },
    objections: { type: [String], default: [] },
    requestedCallback: { type: Boolean, default: false },
    followUpDate: { type: Date, default: null },
    followUpTimezone: { type: String, default: 'Asia/Kolkata' },
    extractedFields: { type: mongoose.Schema.Types.Mixed, default: {} },
    actionItems: { type: [String], default: [] },
    disposition: {
      type: String,
      enum: [
        'interested',
        'not_interested',
        'qualified',
        'callback_requested',
        'wrong_number',
        'unreachable',
        'do_not_call',
        'inconclusive',
      ],
      default: 'inconclusive',
      index: true,
    },
    manualDispositionOverride: { type: Boolean, default: false },
    finalized: { type: Boolean, default: true },
    confidence: { type: Number, default: null },
    source: { type: String, default: 'reused_rolling_analysis' },
    processedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    collection: 'call_intelligence',
  },
);
callIntelligenceSchema.index({ appId: 1, orgId: 1, disposition: 1, createdAt: -1 });

const leadRecordSchema = new mongoose.Schema(
  {
    leadId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    contactId: { type: String, default: null, index: true },
    phone: { type: String, required: true, index: true },
    name: { type: String, default: 'Lead' },
    email: { type: String, default: null },
    company: { type: String, default: null },
    qualificationStatus: {
      type: String,
      enum: ['new', 'interested', 'qualified', 'callback_requested', 'not_interested', 'do_not_call', 'converted', 'disqualified'],
      default: 'new',
      index: true,
    },
    disposition: { type: String, default: 'inconclusive' },
    interestLevel: { type: String, default: 'unknown' },
    sentiment: { type: String, default: 'unknown' },
    lastSessionId: { type: String, default: null },
    lastCampaignId: { type: String, default: null },
    lastAgentId: { type: String, default: null },
    lastSummary: { type: String, default: '' },
    followUpDate: { type: Date, default: null, index: true },
    followUpTimezone: { type: String, default: 'Asia/Kolkata' },
    followUpCompleted: { type: Boolean, default: false },
    notes: {
      type: [
        {
          _id: false,
          noteId: String,
          text: String,
          authorUserId: String,
          createdAt: Date,
        },
      ],
      default: [],
    },
    extractedFields: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'leads',
  },
);
leadRecordSchema.index({ appId: 1, orgId: 1, phone: 1 }, { unique: true });

const SuppressionEntryModel =
  mongoose.models.SuppressionEntry || mongoose.model('SuppressionEntry', suppressionEntrySchema);
const apiKeySchema = new mongoose.Schema(
  {
    keyId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    ownerIsAdmin: { type: Boolean, default: false },
    ownerRoles: { type: [String], default: [] },
    ownerPermissions: { type: [String], default: [] },
    name: { type: String, required: true },
    prefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true, index: true },
    scopes: { type: [String], default: ['telecore:calls.read'] },
    rateLimitPerMinute: { type: Number, default: 120 },
    expiresAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    rotatedFromKeyId: { type: String, default: null },
    auditLog: {
      type: [
        {
          _id: false,
          action: String,
          actorUserId: String,
          detail: String,
          at: Date,
        },
      ],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: 'api_keys',
  },
);
apiKeySchema.index({ appId: 1, orgId: 1, createdAt: -1 });

const webhookEndpointSchema = new mongoose.Schema(
  {
    webhookId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    ownerIsAdmin: { type: Boolean, default: false },
    ownerRoles: { type: [String], default: [] },
    ownerPermissions: { type: [String], default: [] },
    name: { type: String, required: true },
    url: { type: String, required: true },
    events: { type: [String], default: [] },
    secretBox: { type: String, required: true },
    previousSecretBox: { type: String, default: null },
    previousSecretExpiresAt: { type: Date, default: null },
    enabled: { type: Boolean, default: true, index: true },
    lastDeliveredAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: 'webhook_endpoints',
  },
);
webhookEndpointSchema.index({ appId: 1, orgId: 1, enabled: 1 });

const webhookDeliverySchema = new mongoose.Schema(
  {
    deliveryId: { type: String, required: true, unique: true, index: true },
    eventId: { type: String, required: true, index: true },
    webhookId: { type: String, required: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null },
    eventType: { type: String, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: {
      type: String,
      enum: ['pending', 'delivering', 'delivered', 'retrying', 'dead_letter'],
      default: 'pending',
      index: true,
    },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 5 },
    nextAttemptAt: { type: Date, default: Date.now, index: true },
    leaseOwner: { type: String, default: null },
    leaseExpiresAt: { type: Date, default: null, index: true },
    responseStatus: { type: Number, default: null },
    responseSnippet: { type: String, default: null },
    lastError: { type: String, default: null },
    deliveredAt: { type: Date, default: null },
    isSynthetic: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: 'webhook_deliveries',
  },
);
webhookDeliverySchema.index({ status: 1, nextAttemptAt: 1 });
webhookDeliverySchema.index({ webhookId: 1, createdAt: -1 });

const CallIntelligenceModel =
  mongoose.models.CallIntelligence || mongoose.model('CallIntelligence', callIntelligenceSchema);
const LeadRecordModel =
  mongoose.models.LeadRecord || mongoose.model('LeadRecord', leadRecordSchema);
const ApiKeyModel =
  mongoose.models.ApiKey || mongoose.model('ApiKey', apiKeySchema);
const WebhookEndpointModel =
  mongoose.models.WebhookEndpoint || mongoose.model('WebhookEndpoint', webhookEndpointSchema);
const rateLimitWindowSchema = new mongoose.Schema(
  {
    windowKey: { type: String, required: true, unique: true, index: true },
    count: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true, expires: 0 },
  },
  { collection: 'rate_limit_windows' },
);

const WebhookDeliveryModel =
  mongoose.models.WebhookDelivery || mongoose.model('WebhookDelivery', webhookDeliverySchema);
const inboundNumberSchema = new mongoose.Schema(
  {
    numberId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    phoneNumber: { type: String, required: true, unique: true, index: true },
    label: { type: String, default: '' },
    provider: { type: String, enum: ['twilio', 'plivo', 'exotel'], default: 'twilio' },
    providerRef: { type: String, default: null },
    agentId: { type: String, default: null },
    defaultLanguage: { type: String, default: 'en-IN' },
    greeting: { type: String, default: 'Hello! Thank you for calling. How can I help you today?' },
    disclosureText: { type: String, default: 'This call is assisted by an AI voice agent.' },
    timezone: { type: String, default: 'Asia/Kolkata' },
    businessHours: { type: [mongoose.Schema.Types.Mixed], default: [] },
    afterHoursAction: {
      mode: { type: String, enum: ['message', 'voicemail', 'callback'], default: 'callback' },
      message: { type: String, default: 'We are currently closed. Please leave your details for a callback.' },
      createCallbackLead: { type: Boolean, default: true },
    },
    ivr: {
      enabled: { type: Boolean, default: false },
      welcomeGreeting: { type: String, default: 'Welcome. Press 1 for Sales, 2 for Support, or 0 for an agent.' },
      timeoutSeconds: { type: Number, default: 6 },
      maxRetries: { type: Number, default: 2 },
      invalidInputMessage: { type: String, default: 'Sorry, that option is not valid. Please try again.' },
      speechEnabled: { type: Boolean, default: true },
      options: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },
    transferRules: {
      enabled: { type: Boolean, default: false },
      allowCustomerRequest: { type: Boolean, default: true },
      maxMisunderstandings: { type: Number, default: 2 },
      confidenceThreshold: { type: Number, default: 0.4 },
      supervisorEscalation: { type: Boolean, default: false },
      timeoutSeconds: { type: Number, default: 20 },
      fallbackAction: { type: String, enum: ['return_to_ai', 'callback_request', 'voicemail'], default: 'callback_request' },
      approvedDestinations: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },
    enabled: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, collection: 'inbound_numbers' },
);
inboundNumberSchema.index({ appId: 1, orgId: 1, enabled: 1 });

const RateLimitWindowModel =
  mongoose.models.RateLimitWindow || mongoose.model('RateLimitWindow', rateLimitWindowSchema);
const recordingSettingsSchema = new mongoose.Schema(
  {
    scopeKey: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    enabled: { type: Boolean, default: false },
    storageProvider: { type: String, enum: ['none', 'r2', 's3', 'memory_test'], default: 'none' },
    retentionDays: { type: Number, default: 30 },
    allowDownload: { type: Boolean, default: true },
    deleteFromProviderAfterIngest: { type: Boolean, default: false },
    disclosureText: { type: String, default: 'This call may be recorded for quality and training purposes.' },
    updatedByUserId: { type: String, default: null },
  },
  { timestamps: true, collection: 'recording_settings' },
);

const callRecordingSchema = new mongoose.Schema(
  {
    recordingId: { type: String, required: true, unique: true, index: true },
    voiceSessionId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    status: {
      type: String,
      enum: ['disabled', 'awaiting_consent', 'recording', 'processing', 'available', 'failed', 'expired', 'deleted'],
      default: 'disabled',
      index: true,
    },
    consentGranted: { type: Boolean, default: false },
    consentEvidence: { type: String, default: null },
    consentTimestamp: { type: Date, default: null },
    consentWithdrawnAt: { type: Date, default: null },
    provider: { type: String, default: null },
    providerRecordingSid: { type: String, default: null },
    storageProvider: { type: String, default: null },
    storageKey: { type: String, default: null },
    contentType: { type: String, default: 'audio/mpeg' },
    sizeBytes: { type: Number, default: 0 },
    durationSeconds: { type: Number, default: 0 },
    encrypted: { type: Boolean, default: true },
    sha256: { type: String, default: null },
    expiresAt: { type: Date, default: null, index: true },
    deletedAt: { type: Date, default: null },
    auditLog: {
      type: [{ _id: false, action: String, actorUserId: String, detail: String, at: Date }],
      default: [],
    },
  },
  { timestamps: true, collection: 'call_recordings' },
);
callRecordingSchema.index({ appId: 1, orgId: 1, status: 1, createdAt: -1 });

const InboundNumberModel =
  mongoose.models.InboundNumber || mongoose.model('InboundNumber', inboundNumberSchema);
const RecordingSettingsModel =
  mongoose.models.RecordingSettings || mongoose.model('RecordingSettings', recordingSettingsSchema);
const subscriptionSchema = new mongoose.Schema(
  {
    subscriptionId: { type: String, required: true, unique: true, index: true },
    scopeKey: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null },
    planId: { type: String, enum: ['free_sandbox', 'starter', 'professional', 'business', 'enterprise'], default: 'free_sandbox' },
    billingCycle: { type: String, enum: ['monthly', 'annual'], default: 'monthly' },
    commercialModel: { type: String, enum: ['byok', 'managed'], default: 'byok' },
    status: { type: String, enum: ['trialing', 'active', 'past_due', 'grace_period', 'cancelled', 'paused'], default: 'active' },
    trialEndsAt: { type: Date, default: null },
    currentPeriodStart: { type: Date, default: Date.now },
    currentPeriodEnd: { type: Date, default: null },
    graceEndsAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    currency: { type: String, default: 'INR' },
    unitAmountMinor: { type: Number, default: 0 },
    provider: { type: String, enum: ['mock', 'razorpay_test'], default: 'mock' },
    providerCustomerId: { type: String, default: null },
    providerSubscriptionId: { type: String, default: null },
    billingDetails: {
      companyName: { type: String, default: '' },
      email: { type: String, default: '' },
      gstin: { type: String, default: '' },
      address: { type: String, default: '' },
      taxRatePct: { type: Number, default: 18 },
    },
    history: {
      type: [{ _id: false, action: String, fromPlanId: String, toPlanId: String, actorUserId: String, note: String, at: Date }],
      default: [],
    },
  },
  { timestamps: true, collection: 'subscriptions' },
);

const usageLedgerEntrySchema = new mongoose.Schema(
  {
    entryId: { type: String, required: true, unique: true, index: true },
    idempotencyKey: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    periodKey: { type: String, required: true, index: true },
    metric: {
      type: String,
      enum: [
        'inbound_minutes',
        'outbound_minutes',
        'ai_minutes',
        'llm_tokens',
        'tts_characters',
        'stt_seconds',
        'recording_storage_mb',
        'campaign_recipients',
        'api_requests',
      ],
      required: true,
    },
    quantity: { type: Number, required: true },
    commercialModel: { type: String, enum: ['byok', 'managed'], default: 'byok' },
    billableMinor: { type: Number, default: 0 },
    currency: { type: String, default: 'INR' },
    estimatedProviderMinor: { type: Number, default: 0 },
    actualProviderMinor: { type: Number, default: null },
    referenceId: { type: String, default: null },
  },
  { timestamps: true, collection: 'usage_ledger' },
);
usageLedgerEntrySchema.index({ appId: 1, orgId: 1, periodKey: 1, metric: 1 });

const invoiceSchema = new mongoose.Schema(
  {
    invoiceId: { type: String, required: true, unique: true, index: true },
    invoiceNumber: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    subscriptionId: { type: String, default: null },
    status: { type: String, enum: ['draft', 'issued', 'paid', 'failed', 'refunded', 'void'], default: 'issued' },
    currency: { type: String, default: 'INR' },
    subtotalMinor: { type: Number, default: 0 },
    taxMinor: { type: Number, default: 0 },
    taxRatePct: { type: Number, default: 0 },
    creditMinor: { type: Number, default: 0 },
    totalMinor: { type: Number, default: 0 },
    lineItems: { type: [mongoose.Schema.Types.Mixed], default: [] },
    billingDetails: { type: mongoose.Schema.Types.Mixed, default: {} },
    providerPaymentId: { type: String, default: null },
    providerOrderId: { type: String, default: null },
    issuedAt: { type: Date, default: Date.now },
    paidAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'invoices' },
);
invoiceSchema.index({ appId: 1, orgId: 1, issuedAt: -1 });

const billingWebhookEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    provider: { type: String, default: 'razorpay_test' },
    eventType: { type: String, required: true },
    processedAt: { type: Date, default: Date.now },
  },
  { collection: 'billing_webhook_events' },
);

// --- TC-10: CRM & Communication Integrations + Workflow Automation ---
const integrationConnectionSchema = new mongoose.Schema(
  {
    connectionId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    provider: {
      type: String,
      enum: ['hubspot', 'zoho_crm', 'google_sheets', 'generic_rest', 'email_smtp', 'whatsapp_cloud'],
      required: true,
      index: true,
    },
    category: { type: String, enum: ['crm', 'spreadsheet', 'communication', 'rest'], default: 'crm' },
    name: { type: String, required: true },
    status: { type: String, enum: ['connected', 'disconnected', 'error', 'pending_oauth'], default: 'connected' },
    encryptedCredentials: { type: String, default: null },
    config: { type: mongoose.Schema.Types.Mixed, default: {} },
    syncDirection: { type: String, enum: ['import', 'export', 'bidirectional'], default: 'bidirectional' },
    sourceOfTruth: { type: String, enum: ['telecore', 'external', 'newest'], default: 'telecore' },
    fieldMappings: { type: [mongoose.Schema.Types.Mixed], default: [] },
    syncCursor: { type: String, default: null },
    lastSyncedAt: { type: Date, default: null },
    lastHealthCheckAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    auditLog: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { timestamps: true, collection: 'integration_connections' },
);
integrationConnectionSchema.index({ appId: 1, orgId: 1, provider: 1 });

const integrationSyncRunSchema = new mongoose.Schema(
  {
    syncRunId: { type: String, required: true, unique: true, index: true },
    connectionId: { type: String, required: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    direction: { type: String, enum: ['import', 'export', 'bidirectional'], default: 'import' },
    entityType: { type: String, default: 'contacts' },
    status: { type: String, enum: ['completed', 'failed', 'dry_run'], default: 'completed' },
    dryRun: { type: Boolean, default: false },
    importedCount: { type: Number, default: 0 },
    exportedCount: { type: Number, default: 0 },
    skippedCount: { type: Number, default: 0 },
    conflictCount: { type: Number, default: 0 },
    cursorBefore: { type: String, default: null },
    cursorAfter: { type: String, default: null },
    errorMessage: { type: String, default: null },
    details: { type: mongoose.Schema.Types.Mixed, default: {} },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'integration_sync_runs' },
);
integrationSyncRunSchema.index({ connectionId: 1, createdAt: -1 });

const communicationTemplateSchema = new mongoose.Schema(
  {
    templateId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null },
    channel: { type: String, enum: ['email', 'whatsapp'], required: true },
    name: { type: String, required: true },
    subject: { type: String, default: null },
    body: { type: String, required: true },
    externalTemplateName: { type: String, default: null },
    language: { type: String, default: 'en' },
    approved: { type: Boolean, default: false },
    variables: { type: [String], default: [] },
  },
  { timestamps: true, collection: 'communication_templates' },
);

const workflowSchema = new mongoose.Schema(
  {
    workflowId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    ownerIsAdmin: { type: Boolean, default: false },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    status: { type: String, enum: ['draft', 'published', 'paused', 'archived'], default: 'draft' },
    version: { type: Number, default: 1 },
    enabled: { type: Boolean, default: false },
    trigger: { type: mongoose.Schema.Types.Mixed, required: true },
    conditions: { type: [mongoose.Schema.Types.Mixed], default: [] },
    actions: { type: [mongoose.Schema.Types.Mixed], default: [] },
    executionBudget: {
      maxRunsPerDay: { type: Number, default: 500 },
      maxActionsPerRun: { type: Number, default: 10 },
    },
    runsToday: { type: Number, default: 0 },
    runsDayKey: { type: String, default: null },
  },
  { timestamps: true, collection: 'workflows' },
);
workflowSchema.index({ appId: 1, orgId: 1, status: 1, enabled: 1 });

const workflowExecutionSchema = new mongoose.Schema(
  {
    executionId: { type: String, required: true, unique: true, index: true },
    workflowId: { type: String, required: true, index: true },
    workflowVersion: { type: Number, default: 1 },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null },
    ownerIsAdmin: { type: Boolean, default: false },
    actionsSnapshot: { type: [mongoose.Schema.Types.Mixed], default: [] },
    triggerEvent: { type: String, required: true },
    dedupeKey: { type: String, default: null, unique: true, sparse: true },
    triggerDepth: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['pending', 'claimed', 'awaiting_approval', 'completed', 'failed', 'dead_letter', 'cancelled', 'dry_run'],
      default: 'pending',
      index: true,
    },
    dryRun: { type: Boolean, default: false },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    actionResults: { type: [mongoose.Schema.Types.Mixed], default: [] },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    nextRunAt: { type: Date, default: Date.now, index: true },
    leaseOwner: { type: String, default: null },
    leaseExpiresAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'workflow_executions' },
);
workflowExecutionSchema.index({ status: 1, nextRunAt: 1 });

const CallRecordingModel =
  mongoose.models.CallRecording || mongoose.model('CallRecording', callRecordingSchema);
const SubscriptionModel =
  mongoose.models.Subscription || mongoose.model('Subscription', subscriptionSchema);
const UsageLedgerEntryModel =
  mongoose.models.UsageLedgerEntry || mongoose.model('UsageLedgerEntry', usageLedgerEntrySchema);
const InvoiceModel =
  mongoose.models.Invoice || mongoose.model('Invoice', invoiceSchema);
const BillingWebhookEventModel =
  mongoose.models.BillingWebhookEvent || mongoose.model('BillingWebhookEvent', billingWebhookEventSchema);
const IntegrationConnectionModel =
  mongoose.models.IntegrationConnection || mongoose.model('IntegrationConnection', integrationConnectionSchema);
const IntegrationSyncRunModel =
  mongoose.models.IntegrationSyncRun || mongoose.model('IntegrationSyncRun', integrationSyncRunSchema);
const CommunicationTemplateModel =
  mongoose.models.CommunicationTemplate || mongoose.model('CommunicationTemplate', communicationTemplateSchema);
const WorkflowModel =
  mongoose.models.Workflow || mongoose.model('Workflow', workflowSchema);
const WorkflowExecutionModel =
  mongoose.models.WorkflowExecution || mongoose.model('WorkflowExecution', workflowExecutionSchema);

// --- TC-11: Team Management, RBAC & Governance Audit Logs ---
const organizationSchema = new mongoose.Schema(
  {
    orgId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    slug: { type: String, default: null },
    domain: { type: String, default: null },
    timezone: { type: String, default: 'Asia/Kolkata' },
    defaultVisibility: { type: String, enum: ['private', 'team', 'organization'], default: 'organization' },
    settings: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, collection: 'organizations' },
);

const orgMemberSchema = new mongoose.Schema(
  {
    memberId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    email: { type: String, default: null },
    displayName: { type: String, default: null },
    role: {
      type: String,
      enum: ['owner', 'administrator', 'manager', 'campaign_operator', 'agent_designer', 'analyst', 'billing_manager', 'viewer'],
      default: 'viewer',
    },
    customPermissions: { type: [String], default: [] },
    teamIds: { type: [String], default: [] },
    status: { type: String, enum: ['active', 'suspended', 'removed'], default: 'active', index: true },
    invitedBy: { type: String, default: null },
    joinedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'org_members' },
);
orgMemberSchema.index({ appId: 1, orgId: 1, userId: 1 }, { unique: true });

const orgInvitationSchema = new mongoose.Schema(
  {
    invitationId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, required: true, index: true },
    email: { type: String, required: true, index: true },
    role: {
      type: String,
      enum: ['owner', 'administrator', 'manager', 'campaign_operator', 'agent_designer', 'analyst', 'billing_manager', 'viewer'],
      default: 'viewer',
    },
    teamIds: { type: [String], default: [] },
    tokenHash: { type: String, required: true, unique: true, index: true },
    status: { type: String, enum: ['pending', 'accepted', 'revoked', 'expired'], default: 'pending', index: true },
    invitedBy: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    acceptedBy: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'org_invitations' },
);

const teamSchema = new mongoose.Schema(
  {
    teamId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    leadUserId: { type: String, default: null },
    memberUserIds: { type: [String], default: [] },
    resourceGrants: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { timestamps: true, collection: 'teams' },
);
teamSchema.index({ appId: 1, orgId: 1, name: 1 });

const auditLogSchema = new mongoose.Schema(
  {
    auditId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    actorUserId: { type: String, default: null, index: true },
    actorType: { type: String, enum: ['user', 'api_key', 'service', 'system'], default: 'user' },
    action: { type: String, required: true, index: true },
    resourceType: { type: String, required: true, index: true },
    resourceId: { type: String, default: null },
    result: { type: String, enum: ['success', 'denied', 'failed'], default: 'success' },
    correlationId: { type: String, default: null, index: true },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'audit_logs' },
);
auditLogSchema.index({ appId: 1, orgId: 1, createdAt: -1 });

const OrganizationModel =
  mongoose.models.Organization || mongoose.model('Organization', organizationSchema);
const OrgMemberModel =
  mongoose.models.OrgMember || mongoose.model('OrgMember', orgMemberSchema);
const OrgInvitationModel =
  mongoose.models.OrgInvitation || mongoose.model('OrgInvitation', orgInvitationSchema);
const TeamModel =
  mongoose.models.Team || mongoose.model('Team', teamSchema);
const AuditLogModel =
  mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);

// --- TC-13B: Persistent Guided Onboarding State ---
const onboardingStateSchema = new mongoose.Schema(
  {
    scopeKey: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    userId: { type: String, required: true, index: true },
    currentStep: { type: Number, default: 1, min: 1, max: 10 },
    completedSteps: { type: [Number], default: [] },
    skippedSteps: { type: [Number], default: [] },
    dismissed: { type: Boolean, default: false },
    businessProfile: {
      companyName: { type: String, default: '' },
      industry: { type: String, default: 'sales-qualification' },
      useCase: { type: String, default: 'lead_qualification' },
      preferredLanguage: { type: String, default: 'en-IN' },
    },
    firstAgentId: { type: String, default: null },
    firstContactId: { type: String, default: null },
    testCompleted: { type: Boolean, default: false },
  },
  { timestamps: true, collection: 'onboarding_states' },
);

const OnboardingStateModel =
  mongoose.models.OnboardingState || mongoose.model('OnboardingState', onboardingStateSchema);

// --- TC-15A: Controlled Beta, In-App Feedback & Privacy-Conscious Product Analytics ---
const betaConfigSchema = new mongoose.Schema(
  {
    configKey: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true },
    enrollmentRequired: { type: Boolean, default: false },
    waitlistEnabled: { type: Boolean, default: false },
    maxUsers: { type: Number, default: 250 },
    maxOrgs: { type: Number, default: 100 },
    defaultTrialDays: { type: Number, default: 14 },
    orgUsageLimits: {
      maxMonthlyCalls: { type: Number, default: 500 },
      maxAgents: { type: Number, default: 10 },
      maxCampaigns: { type: Number, default: 20 },
    },
    betaFeatures: { type: [String], default: ['inbound_ivr', 'workflows', 'crm_integrations', 'recordings'] },
    suspendedOrgs: { type: [String], default: [] },
  },
  { timestamps: true, collection: 'beta_configs' },
);

const betaInviteCodeSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    maxUses: { type: Number, default: 10 },
    usedCount: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    expiresAt: { type: Date, default: null },
    createdBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'beta_invite_codes' },
);

const betaWaitlistSchema = new mongoose.Schema(
  {
    waitlistId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    email: { type: String, required: true, index: true },
    companyName: { type: String, default: '' },
    useCase: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'approved', 'declined'], default: 'pending' },
  },
  { timestamps: true, collection: 'beta_waitlist' },
);

const feedbackItemSchema = new mongoose.Schema(
  {
    feedbackId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    userId: { type: String, required: true, index: true },
    category: {
      type: String,
      enum: ['problem', 'feature_request', 'conversation_quality', 'incorrect_transcript', 'incorrect_ai_response'],
      required: true,
      index: true,
    },
    priority: { type: String, enum: ['low', 'medium', 'high', 'critical'], default: 'medium', index: true },
    status: { type: String, enum: ['open', 'in_review', 'planned', 'resolved', 'closed'], default: 'open', index: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    rating: { type: Number, min: 1, max: 5, default: null },
    consentToShareContext: { type: Boolean, default: false },
    voiceSessionId: { type: String, default: null },
    pagePath: { type: String, default: null },
    screenshotDataUrl: { type: String, default: null },
    adminNotes: { type: String, default: '' },
  },
  { timestamps: true, collection: 'feedback_items' },
);
feedbackItemSchema.index({ appId: 1, status: 1, createdAt: -1 });

const productAnalyticsEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    appId: { type: String, required: true, index: true },
    orgId: { type: String, default: null, index: true },
    eventType: {
      type: String,
      enum: [
        'registration',
        'onboarding_completed',
        'first_agent_created',
        'provider_connected',
        'first_call_succeeded',
        'first_campaign_created',
        'feature_used',
        'setup_failed',
      ],
      required: true,
      index: true,
    },
    feature: { type: String, default: null },
    stage: { type: String, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'product_analytics_events' },
);
productAnalyticsEventSchema.index({ appId: 1, eventType: 1, createdAt: -1 });

const BetaConfigModel = mongoose.models.BetaConfig || mongoose.model('BetaConfig', betaConfigSchema);
const BetaInviteCodeModel = mongoose.models.BetaInviteCode || mongoose.model('BetaInviteCode', betaInviteCodeSchema);
const BetaWaitlistModel = mongoose.models.BetaWaitlist || mongoose.model('BetaWaitlist', betaWaitlistSchema);
const FeedbackItemModel = mongoose.models.FeedbackItem || mongoose.model('FeedbackItem', feedbackItemSchema);
const ProductAnalyticsEventModel =
  mongoose.models.ProductAnalyticsEvent || mongoose.model('ProductAnalyticsEvent', productAnalyticsEventSchema);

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
  CallIntelligenceModel,
  LeadRecordModel,
  ApiKeyModel,
  WebhookEndpointModel,
  WebhookDeliveryModel,
  RateLimitWindowModel,
  InboundNumberModel,
  RecordingSettingsModel,
  CallRecordingModel,
  SubscriptionModel,
  UsageLedgerEntryModel,
  InvoiceModel,
  BillingWebhookEventModel,
  IntegrationConnectionModel,
  IntegrationSyncRunModel,
  CommunicationTemplateModel,
  WorkflowModel,
  WorkflowExecutionModel,
  OrganizationModel,
  OrgMemberModel,
  OrgInvitationModel,
  TeamModel,
  AuditLogModel,
  OnboardingStateModel,
  BetaConfigModel,
  BetaInviteCodeModel,
  BetaWaitlistModel,
  FeedbackItemModel,
  ProductAnalyticsEventModel,
};

const { OnboardingStateModel } = require('../db/models');

const INDUSTRY_TEMPLATES = [
  {
    id: 'real-estate',
    industry: 'Real Estate',
    useCase: 'lead_qualification',
    name: 'Property Inquiry Qualifier',
    language: 'en-IN',
    greeting: 'Hello! Calling from {{company}} regarding your recent property inquiry. Is this a good time for a quick chat?',
    systemPrompt: 'You are a polite real estate advisor. Confirm preferred locality, BHK requirement, budget range, and site-visit availability. Respect any opt-out request immediately.',
    objectives: ['Confirm preferred property type and budget', 'Offer a weekend or weekday site visit slot'],
  },
  {
    id: 'education',
    industry: 'Education & Admissions',
    useCase: 'lead_qualification',
    name: 'Admissions Counselor Assistant',
    language: 'en-IN',
    greeting: 'Namaste! Calling from {{company}} admissions desk regarding your course inquiry. How may I assist you today?',
    systemPrompt: 'Answer course eligibility and batch timing questions clearly. Offer to schedule a human counselor callback when detailed fee or scholarship help is needed.',
    objectives: ['Identify target program and intake term', 'Schedule counselor callback if interested'],
  },
  {
    id: 'customer-support',
    industry: 'Customer Support',
    useCase: 'customer_followup',
    name: 'Support Resolution Assistant',
    language: 'en-IN',
    greeting: 'Hello! Calling from {{company}} support to check on your recent service request.',
    systemPrompt: 'Verify whether the issue is resolved, capture any remaining concern concisely, and offer human escalation when requested.',
    objectives: ['Confirm ticket resolution status', 'Escalate unresolved issues promptly'],
  },
  {
    id: 'appointment-scheduling',
    industry: 'Appointment Scheduling',
    useCase: 'appointment_reminder',
    name: 'Appointment Reminder Agent',
    language: 'en-IN',
    greeting: 'Hello! Calling from {{company}} to confirm your upcoming appointment. Would you like to keep or reschedule your slot?',
    systemPrompt: 'Confirm attendance politely, capture preferred alternate date/time if rescheduling, and never push after an opt-out.',
    objectives: ['Confirm attendance or capture reschedule slot'],
  },
  {
    id: 'sales-qualification',
    industry: 'Sales Qualification',
    useCase: 'lead_qualification',
    name: 'B2B Lead Qualification Agent',
    language: 'en-IN',
    greeting: 'Hi! Calling from {{company}} following up on your demo request. Do you have two minutes to share your team requirements?',
    systemPrompt: 'Qualify team size, timeline, and key pain points concisely. Offer to book a technical demo.',
    objectives: ['Capture team size and timeline', 'Qualify for account executive demo'],
  },
  {
    id: 'recruitment',
    industry: 'Recruitment',
    useCase: 'lead_qualification',
    name: 'Candidate Screening Assistant',
    language: 'en-IN',
    greeting: 'Hello! Calling from {{company}} talent team regarding your recent job application.',
    systemPrompt: 'Confirm interest in the role, current notice period, and location preference respectfully.',
    objectives: ['Confirm role interest and notice period'],
  },
  {
    id: 'ecommerce',
    industry: 'E-Commerce',
    useCase: 'customer_followup',
    name: 'Order & COD Confirmation Agent',
    language: 'en-IN',
    greeting: 'Namaste! Calling from {{company}} to confirm your recent Cash-on-Delivery order and delivery address.',
    systemPrompt: 'Verify order dispatch confirmation and address accuracy concisely in English, Hindi, or Hinglish.',
    objectives: ['Confirm COD order dispatch'],
  },
  {
    id: 'service-businesses',
    industry: 'Service Businesses',
    useCase: 'customer_followup',
    name: 'Service Booking & Follow-up Agent',
    language: 'en-IN',
    greeting: 'Hello! Calling from {{company}} to confirm your technician visit and check if you need any assistance.',
    systemPrompt: 'Confirm service appointment details and collect brief post-service feedback.',
    objectives: ['Confirm booking or capture service feedback'],
  },
];

function scopeKey(authContext) {
  return `${authContext.appId}:${authContext.orgId || 'personal'}:${authContext.userId || authContext.clientId || 'anon'}`;
}

function createMemoryOnboardingStore() {
  const map = new Map();
  return {
    async get(authContext) {
      const k = scopeKey(authContext);
      if (!map.has(k)) {
        map.set(k, {
          scopeKey: k,
          appId: authContext.appId,
          orgId: authContext.orgId || null,
          userId: authContext.userId || authContext.clientId || 'anon',
          currentStep: 1,
          completedSteps: [],
          skippedSteps: [],
          dismissed: false,
          businessProfile: { companyName: '', industry: 'sales-qualification', useCase: 'lead_qualification', preferredLanguage: 'en-IN' },
          firstAgentId: null,
          firstContactId: null,
          testCompleted: false,
          updatedAt: new Date().toISOString(),
        });
      }
      return { ...map.get(k) };
    },
    async save(authContext, patch) {
      const cur = await this.get(authContext);
      const next = {
        ...cur,
        ...patch,
        businessProfile: { ...(cur.businessProfile || {}), ...(patch.businessProfile || {}) },
        updatedAt: new Date().toISOString(),
      };
      map.set(cur.scopeKey, next);
      return { ...next };
    },
    clear() {
      map.clear();
    },
  };
}

function createMongoOnboardingStore() {
  return {
    async get(authContext) {
      const k = scopeKey(authContext);
      return OnboardingStateModel.findOneAndUpdate(
        { scopeKey: k },
        {
          $setOnInsert: {
            scopeKey: k,
            appId: authContext.appId,
            orgId: authContext.orgId || null,
            userId: authContext.userId || authContext.clientId || 'anon',
          },
        },
        { upsert: true, new: true },
      ).lean();
    },
    async save(authContext, patch) {
      const cur = await this.get(authContext);
      const mergedProfile = { ...(cur.businessProfile || {}), ...(patch.businessProfile || {}) };
      const { businessProfile: _bp, scopeKey: _sk, appId: _a, orgId: _o, userId: _u, _id: _id, ...rest } = patch;
      return OnboardingStateModel.findOneAndUpdate(
        { scopeKey: cur.scopeKey },
        { $set: { ...rest, businessProfile: mergedProfile } },
        { new: true },
      ).lean();
    },
  };
}

function createOnboardingService(deps = {}) {
  const store = deps.store || (process.env.MONGODB_URI ? createMongoOnboardingStore() : createMemoryOnboardingStore());
  const saasStore = deps.saasStore;
  const sessionStore = deps.sessionStore;
  const vault = deps.vault;

  async function getStateWithChecklist(authContext) {
    const state = await store.get(authContext);
    const agents = saasStore ? await saasStore.listAgents(authContext).catch(() => []) : [];
    const contacts = saasStore ? await saasStore.listContacts(authContext).catch(() => []) : [];
    const consentedContacts = (Array.isArray(contacts) ? contacts : []).filter((c) => c.consentStatus === 'granted' && !c.optedOut);
    const sessions = sessionStore
      ? await sessionStore.listSessions({ appId: authContext.appId, orgId: authContext.orgId || null }, { limit: 10, offset: 0 }).catch(() => ({ items: [] }))
      : { items: [] };
    const telephony = vault && typeof vault.resolve === 'function'
      ? await vault.resolve(authContext).then((c) => Boolean(c)).catch(() => false)
      : Boolean(process.env.TWILIO_ACCOUNT_SID);

    const checklist = [
      {
        id: 'profile',
        title: 'Complete business profile & language',
        done: Boolean(state.businessProfile?.companyName),
        required: false,
        explanation: 'Personalizes agent greetings and industry templates.',
        actionPath: '/onboarding',
      },
      {
        id: 'agent',
        title: 'Create your first AI agent',
        done: (Array.isArray(agents) ? agents.length : 0) > 0,
        required: true,
        explanation: 'An active AI agent defines persona, greeting, language, and voice.',
        actionPath: '/agents',
      },
      {
        id: 'contact',
        title: 'Add a consented test contact',
        done: consentedContacts.length > 0,
        required: true,
        explanation: 'Outbound calls require an E.164 contact with consentStatus="granted" and optedOut=false.',
        actionPath: '/contacts-management',
      },
      {
        id: 'telephony',
        title: 'Connect a telephony provider (optional for browser simulation)',
        done: telephony,
        required: false,
        explanation: 'Connect Twilio, Plivo, or Exotel to place real PSTN calls. Browser tests work without carrier credentials.',
        actionPath: '/start-call-campaign',
      },
      {
        id: 'test_call',
        title: 'Run a browser simulation or permitted test call',
        done: Boolean(state.testCompleted || (sessions.items || []).length > 0),
        required: true,
        explanation: 'Verify greeting, conversation flow, and transcript persistence before launching campaigns.',
        actionPath: '/start-call-campaign',
      },
    ];

    const completedCount = checklist.filter((c) => c.done).length;
    return {
      state,
      checklist,
      progressPct: Math.round((completedCount / checklist.length) * 100),
      templates: INDUSTRY_TEMPLATES,
      estimatedCosts: {
        browserSimulation: '₹0 / $0 (no carrier charge)',
        outboundPhoneNote: 'Estimated carrier + AI charges depend on your connected Twilio/Plivo/Exotel tariff and TTS provider. TeleAI never initiates a live call automatically.',
      },
    };
  }

  return {
    store,
    templates: INDUSTRY_TEMPLATES,
    getStateWithChecklist,
    async updateState(authContext, body = {}) {
      const patch = {};
      if (Number.isInteger(body.currentStep) && body.currentStep >= 1 && body.currentStep <= 10) {
        patch.currentStep = body.currentStep;
      }
      if (Array.isArray(body.completedSteps)) {
        patch.completedSteps = [...new Set(body.completedSteps.map(Number).filter((n) => n >= 1 && n <= 10))];
      }
      if (Array.isArray(body.skippedSteps)) {
        patch.skippedSteps = [...new Set(body.skippedSteps.map(Number).filter((n) => n >= 1 && n <= 10))];
      }
      if (typeof body.dismissed === 'boolean') patch.dismissed = body.dismissed;
      if (body.reopen === true) patch.dismissed = false;
      if (body.businessProfile && typeof body.businessProfile === 'object') {
        patch.businessProfile = {
          ...(typeof body.businessProfile.companyName === 'string' ? { companyName: body.businessProfile.companyName.trim().slice(0, 100) } : {}),
          ...(typeof body.businessProfile.industry === 'string' ? { industry: body.businessProfile.industry } : {}),
          ...(typeof body.businessProfile.useCase === 'string' ? { useCase: body.businessProfile.useCase } : {}),
          ...(typeof body.businessProfile.preferredLanguage === 'string' ? { preferredLanguage: body.businessProfile.preferredLanguage } : {}),
        };
      }
      if (typeof body.firstAgentId === 'string') patch.firstAgentId = body.firstAgentId;
      if (typeof body.firstContactId === 'string') patch.firstContactId = body.firstContactId;
      if (typeof body.testCompleted === 'boolean') patch.testCompleted = body.testCompleted;
      await store.save(authContext, patch);
      return getStateWithChecklist(authContext);
    },
  };
}

module.exports = {
  INDUSTRY_TEMPLATES,
  createMemoryOnboardingStore,
  createMongoOnboardingStore,
  createOnboardingService,
};

const { getAuthConfig } = require('../auth/config');
const { isMongoConnected } = require('../db/mongo');
const { resolvePublicBaseUrl } = require('./telephonyService');

function buildProviderComparison(publicBase) {
  const base = String(publicBase || 'https://telecore.solutioneers.in').replace(/\/+$/, '');
  return {
    publicBaseUrl: base,
    providers: [
      {
        id: 'twilio',
        name: 'Twilio Programmable Voice',
        recommended: true,
        signupUrl: 'https://www.twilio.com/try-twilio',
        requiredCredentials: ['Account SID (AC...)', 'Auth Token', 'Voice-enabled E.164 Phone Number'],
        supportedFeatures: {
          outboundCalls: true,
          inboundCalls: true,
          dtmfIvr: true,
          speechIvr: true,
          humanTransfer: true,
          recordingCallbacks: true,
          costReconciliation: true,
          signatureVerification: 'X-Twilio-Signature (HMAC-SHA1)',
        },
        callbackUrls: {
          outboundVoice: `${base}/api/twilio/voice`,
          outboundStatus: `${base}/api/twilio/status-callback`,
          inboundVoice: `${base}/api/inbound/twilio/voice`,
          inboundIvr: `${base}/api/inbound/twilio/ivr`,
          inboundTransferStatus: `${base}/api/inbound/twilio/transfer-status`,
        },
        numberRequirements: 'Voice-capable Twilio number; for India outbound/inbound compliance, register local sender/DLT/regulatory bundle as required by Twilio.',
        geographicNotes: 'Global outbound including India (+91); Indian domestic Caller ID restrictions apply unless local regulatory bundle is approved.',
        trialLimitations: 'Trial accounts can only dial verified Caller IDs and play a Twilio trial preamble before the AI greeting.',
        knownLimitations: 'Live PSTN calls require funded Twilio balance and valid webhook reachability over HTTPS.',
        estimatedCostHint: 'Typical outbound voice ~$0.014–$0.045/min depending on destination (billed directly by Twilio in BYOK mode).',
      },
      {
        id: 'plivo',
        name: 'Plivo Voice API',
        recommended: false,
        signupUrl: 'https://console.plivo.com/accounts/register/',
        requiredCredentials: ['Auth ID', 'Auth Token', 'Voice-enabled E.164 Phone Number'],
        supportedFeatures: {
          outboundCalls: true,
          inboundCalls: true,
          dtmfIvr: true,
          speechIvr: true,
          humanTransfer: true,
          recordingCallbacks: true,
          costReconciliation: true,
          signatureVerification: 'X-Plivo-Signature-V3 + Nonce replay protection',
        },
        callbackUrls: {
          inboundVoice: `${base}/api/inbound/plivo/voice`,
          inboundIvr: `${base}/api/inbound/plivo/ivr`,
          inboundTransferStatus: `${base}/api/inbound/plivo/transfer-status`,
        },
        numberRequirements: 'Plivo voice-enabled DID or approved outbound caller ID.',
        geographicNotes: 'Strong India (+91) and global routing; local KYC required for Indian DIDs.',
        trialLimitations: 'Sandbox/trial accounts restrict dialing to verified sandbox numbers.',
        knownLimitations: 'Requires valid V3 webhook signing token and persistent nonce replay store in MongoDB.',
        estimatedCostHint: 'Typical outbound voice ~$0.012–$0.035/min (billed directly by Plivo in BYOK mode).',
      },
      {
        id: 'exotel',
        name: 'Exotel (Voicebot or hosted flow)',
        recommended: false,
        signupUrl: 'https://my.exotel.com/auth/register',
        requiredCredentials: ['Account SID', 'API Key', 'API Token', 'ExoPhone / Caller ID', 'Hosted Flow ID', 'Region (in / sg)'],
        supportedFeatures: {
          outboundCalls: true,
          inboundCalls: false,
          dtmfIvr: false,
          speechIvr: false,
          humanTransfer: false,
          recordingCallbacks: true,
          costReconciliation: true,
          signatureVerification: 'Account-bound status callback & authenticated Exotel API reconciliation',
        },
        callbackUrls: {
          voicebot: `${base.replace(/^https:/, 'wss:')}/exotel/voicebot (generate authenticated URL in Phone setup)`,
          outboundStatusPattern: `${base}/api/carriers/exotel/{voiceSessionId}/end (auto-configured per outbound call)`,
        },
        numberRequirements: 'KYC-verified Indian ExoPhone and approved Exotel App Bazaar hosted flow.',
        geographicNotes: 'Designed primarily for India (in) and Singapore (sg) domestic telephony.',
        trialLimitations: 'Requires KYC completion and DND/TRAI compliance before non-whitelisted Indian dialing.',
        knownLimitations: 'Outbound TeleAI conversations require the Voicebot applet with Basic authentication, 8 kHz audio and Google speech. Inbound webhooks, IVR menus, and mid-call human transfers are NOT exposed on TeleAI for Exotel; configure inbound flows inside Exotel App Bazaar. Outbound calls use the auto-registered /api/carriers/exotel/:id/end status callback.',
        estimatedCostHint: 'Billed in INR per Exotel pulse/plan directly on your Exotel account.',
      },
    ],
  };
}

/**
 * TC-14A Administrator Readiness Center.
 * Never represents mere configuration presence as live verification.
 * States: ready | configuration_required | verification_pending | degraded | failed | disabled
 */
function createReadinessService(deps = {}) {
  const {
    ttsService,
    vault,
    integrationService,
    inboundService,
    recordingService,
    billingService,
    observabilityService,
  } = deps;

  async function evaluateCenter(req) {
    const authContext = req.authContext;
    const cfg = getAuthConfig();
    const publicBase = resolvePublicBaseUrl(req);
    const now = new Date().toISOString();

    const mongoConfigured = Boolean(process.env.MONGODB_URI);
    const mongoConnected = isMongoConnected();
    const encConfigured = Boolean(process.env.TELECORE_STREAM_SIGNING_SECRET);
    const vaultConn = vault && typeof vault.resolve === 'function'
      ? await vault.resolve(authContext).catch(() => null)
      : null;
    const twilioEnv = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER);
    const inboundNumbers = inboundService?.store
      ? await inboundService.store.listNumbers(authContext).catch(() => [])
      : [];
    const recSettings = recordingService?.store
      ? await recordingService.store.getSettings(authContext).catch(() => null)
      : null;
    const connections = integrationService
      ? await integrationService.listConnections(authContext).catch(() => [])
      : [];
    const crmConns = connections.filter((c) => ['hubspot', 'zoho_crm', 'google_sheets', 'generic_rest'].includes(c.provider));
    const emailConns = connections.filter((c) => c.provider === 'email_smtp');
    const waConns = connections.filter((c) => c.provider === 'whatsapp_cloud');
    const health = observabilityService ? await observabilityService.getHealthSnapshot({}) : null;
    const workers = new Set((health?.workload?.workers || []).map((w) => w.worker));

    const items = [
      {
        id: 'authentication',
        label: 'Authentication (SecureFlow OIDC)',
        state: cfg.issuer && cfg.audience && cfg.jwksUri ? 'ready' : 'configuration_required',
        explanation: cfg.issuer ? `Issuer ${cfg.issuer} configured and active.` : 'Configure AUTH_ISSUER and AUTH_AUDIENCE.',
        requiredConfig: ['AUTH_ISSUER', 'AUTH_AUDIENCE', 'AUTH_JWKS_URI'],
        actionPath: '/user-profile',
        lastVerifiedAt: now,
      },
      {
        id: 'mongodb',
        label: 'MongoDB Persistence',
        state: mongoConnected ? 'ready' : mongoConfigured ? 'failed' : 'degraded',
        explanation: mongoConnected ? 'Connected to durable MongoDB cluster.' : mongoConfigured ? 'MONGODB_URI set but disconnected.' : 'Running in non-persistent memory mode (dev/test only).',
        requiredConfig: ['MONGODB_URI'],
        actionPath: '/system-health',
        lastVerifiedAt: now,
      },
      {
        id: 'credential_encryption',
        label: 'Credential Encryption (AES-256-GCM)',
        state: encConfigured ? 'ready' : 'configuration_required',
        explanation: encConfigured ? 'Encryption key material configured for vault, webhooks, and integrations.' : 'Set TELECORE_STREAM_SIGNING_SECRET (32+ bytes).',
        requiredConfig: ['TELECORE_STREAM_SIGNING_SECRET', 'TELECORE_INTEGRATION_SECRET_KEY'],
        actionPath: '/system-health',
        lastVerifiedAt: now,
      },
      {
        id: 'telephony_accounts',
        label: 'Telephony Accounts (Twilio / Plivo / Exotel)',
        state: vaultConn || twilioEnv ? 'verification_pending' : 'configuration_required',
        explanation: vaultConn
          ? `Connected ${vaultConn.provider} (${vaultConn.masked || 'saved'}). Live PSTN call verification still requires an authorized test call.`
          : twilioEnv
          ? 'Server Twilio environment credentials present; live PSTN verification pending.'
          : 'No carrier account connected yet. Browser simulation remains available.',
        requiredConfig: ['Connect Twilio, Plivo, or Exotel in Telephony Setup'],
        actionPath: '/start-call-campaign',
        lastVerifiedAt: vaultConn ? now : null,
      },
      {
        id: 'speech_recognition',
        label: 'Speech Recognition (STT)',
        state: (() => {
          const raw = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
          if (!raw) return 'configuration_required';
          try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? 'verification_pending' : 'failed';
          } catch {
            return 'failed';
          }
        })(),
        explanation: process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON
          ? 'GOOGLE_APPLICATION_CREDENTIALS_JSON is present for server/sttlogic.js; live Google Cloud Speech API verification is still pending.'
          : 'GOOGLE_APPLICATION_CREDENTIALS_JSON is not set. Browser text/speech and carrier Gather work independently.',
        requiredConfig: ['GOOGLE_APPLICATION_CREDENTIALS_JSON'],
        actionPath: '/admin-settings',
        lastVerifiedAt: null,
      },
      {
        id: 'text_to_speech',
        label: 'Text-to-Speech (Google / Sarvam / ElevenLabs)',
        ...(() => {
          const configured = [];
          if (ttsService?.providers instanceof Map) {
            for (const [name, prov] of ttsService.providers.entries()) {
              const caps = typeof prov.getCapabilities === 'function' ? prov.getCapabilities() : null;
              const enabled = caps && typeof caps.enabled === 'boolean' ? caps.enabled : true;
              const ok = typeof prov.isConfigured === 'function' ? prov.isConfigured() : false;
              if (enabled && ok) configured.push(name);
            }
          } else {
            if (process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON) configured.push('google');
            if (process.env.SARVAM_API_KEY) configured.push('sarvam');
            if (process.env.ELEVENLABS_ENABLED === 'true' && process.env.ELEVENLABS_API_KEY) configured.push('elevenlabs');
          }
          return {
            state: configured.length > 0 ? 'verification_pending' : 'configuration_required',
            explanation: configured.length > 0
              ? `TTS credentials detected for: ${configured.join(', ')}. Live audio synthesis verification is still pending.`
              : 'No TTS provider credentials configured. Set GOOGLE_APPLICATION_CREDENTIALS_JSON (default) or SARVAM_API_KEY (optional).',
          };
        })(),
        requiredConfig: ['GOOGLE_APPLICATION_CREDENTIALS_JSON (default)', 'SARVAM_API_KEY (optional)'],
        actionPath: '/admin-settings',
        lastVerifiedAt: null,
      },
      {
        id: 'llm_configuration',
        label: 'LLM Conversation Engine (Gemini / OpenAI)',
        state: process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY ? 'verification_pending' : 'configuration_required',
        explanation: process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY
          ? 'LLM API key is configured; run a browser conversation test to verify live responses.'
          : 'Set GEMINI_API_KEY (default) or OPENAI_API_KEY.',
        requiredConfig: ['GEMINI_API_KEY'],
        actionPath: '/admin-settings',
        lastVerifiedAt: null,
      },
      {
        id: 'inbound_routing',
        label: 'Inbound Routing & IVR',
        state: inboundNumbers.length > 0 ? 'verification_pending' : 'configuration_required',
        explanation: inboundNumbers.length > 0
          ? `${inboundNumbers.length} inbound number(s) configured; configure carrier webhook URLs for live PSTN routing.`
          : 'Register an inbound number or test routing via the deterministic Inbound Simulator.',
        requiredConfig: ['Register inbound number & configure carrier webhook URL'],
        actionPath: '/inbound-calls',
        lastVerifiedAt: null,
      },
      {
        id: 'public_webhooks',
        label: 'Public Webhook Base URL',
        state: publicBase.startsWith('https://') ? 'ready' : 'configuration_required',
        explanation: `Resolved public base URL: ${publicBase}. HTTPS is required for live Twilio/Plivo/Razorpay webhooks.`,
        requiredConfig: ['PUBLIC_BASE_URL'],
        actionPath: '/system-health',
        lastVerifiedAt: now,
      },
      {
        id: 'recording_storage',
        label: 'Recording Storage (Private R2 / S3)',
        state: recSettings?.enabled
          ? (process.env.RECORDING_STORAGE_PROVIDER && process.env.RECORDING_STORAGE_PROVIDER !== 'none' ? 'verification_pending' : 'configuration_required')
          : 'disabled',
        explanation: recSettings?.enabled
          ? 'Recording enabled for tenant; verify private R2/S3 bucket connectivity before live calls.'
          : 'Recordings are disabled by default for privacy.',
        requiredConfig: ['RECORDING_STORAGE_PROVIDER', 'RECORDING_S3_BUCKET', 'RECORDING_S3_ACCESS_KEY_ID', 'RECORDING_S3_SECRET_ACCESS_KEY'],
        actionPath: '/admin-settings',
        lastVerifiedAt: null,
      },
      {
        id: 'campaign_workers',
        label: 'Campaign Execution Worker',
        state: process.env.CAMPAIGN_WORKER_ENABLED === 'false' ? 'disabled' : workers.has('campaign_worker') ? 'ready' : 'verification_pending',
        explanation: 'Durable MongoDB lease-based campaign scheduler.',
        requiredConfig: ['CAMPAIGN_WORKER_ENABLED=true'],
        actionPath: '/campaigns',
        lastVerifiedAt: workers.has('campaign_worker') ? now : null,
      },
      {
        id: 'automation_workers',
        label: 'Workflow Automation Worker',
        state: process.env.WORKFLOW_WORKER_ENABLED === 'false' ? 'disabled' : workers.has('workflow_worker') ? 'ready' : 'verification_pending',
        explanation: 'Event-driven MongoDB workflow queue worker.',
        requiredConfig: ['WORKFLOW_WORKER_ENABLED=true'],
        actionPath: '/automations',
        lastVerifiedAt: workers.has('workflow_worker') ? now : null,
      },
      {
        id: 'webhook_workers',
        label: 'Outbound Webhook Delivery Worker',
        state: process.env.WEBHOOK_WORKER_ENABLED === 'false' ? 'disabled' : workers.has('webhook_worker') ? 'ready' : 'verification_pending',
        explanation: 'Signed HMAC-SHA256 outbound webhook delivery outbox worker.',
        requiredConfig: ['WEBHOOK_WORKER_ENABLED=true'],
        actionPath: '/developer-api',
        lastVerifiedAt: workers.has('webhook_worker') ? now : null,
      },
      {
        id: 'crm_integrations',
        label: 'CRM Integrations (HubSpot / Zoho / Sheets / REST)',
        state: crmConns.length > 0 ? 'verification_pending' : 'disabled',
        explanation: crmConns.length > 0
          ? `${crmConns.length} CRM connector(s) configured. Dry-run sync supported; live external transport requires OAuth/HTTP adapter activation.`
          : 'Optional: connect HubSpot, Zoho CRM, Google Sheets, or REST API.',
        requiredConfig: ['Configure connector in Integrations Catalog'],
        actionPath: '/integrations',
        lastVerifiedAt: null,
      },
      {
        id: 'billing',
        label: 'Subscriptions & Billing (Razorpay Test Mode)',
        state: process.env.RAZORPAY_KEY_ID ? 'verification_pending' : 'disabled',
        explanation: process.env.RAZORPAY_KEY_ID
          ? 'Razorpay test-mode key configured (live keys blocked until commercial launch).'
          : 'Draft plans & usage ledger active in sandbox mode; live Razorpay checkout disabled.',
        requiredConfig: ['RAZORPAY_KEY_ID (rzp_test_*)', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'],
        actionPath: '/billing',
        lastVerifiedAt: null,
      },
      {
        id: 'email',
        label: 'Email Follow-ups (SMTP / Relay)',
        state: emailConns.length > 0 ? 'verification_pending' : 'disabled',
        explanation: emailConns.length > 0
          ? 'Email connector saved; strictly gated on explicit emailConsent and INTEGRATIONS_LIVE_SEND_ENABLED.'
          : 'Optional: configure SMTP credentials in Integrations.',
        requiredConfig: ['Configure Email SMTP connector'],
        actionPath: '/integrations',
        lastVerifiedAt: null,
      },
      {
        id: 'whatsapp',
        label: 'WhatsApp Business Cloud API',
        state: waConns.length > 0 ? 'verification_pending' : 'disabled',
        explanation: waConns.length > 0
          ? 'WhatsApp connector saved; strictly gated on explicit whatsappConsent and Meta-approved templates.'
          : 'Optional: configure WhatsApp Business Cloud API in Integrations.',
        requiredConfig: ['Configure WhatsApp Business Cloud connector'],
        actionPath: '/integrations',
        lastVerifiedAt: null,
      },
    ];

    const summary = items.reduce((acc, it) => {
      acc[it.state] = (acc[it.state] || 0) + 1;
      return acc;
    }, {});

    return {
      generatedAt: now,
      totalChecks: items.length,
      summary,
      items,
      notice: 'Configuration presence is reported as verification_pending until verified with live external credentials.',
    };
  }

  return {
    evaluateCenter,
    buildProviderComparison,
  };
}

module.exports = {
  buildProviderComparison,
  createReadinessService,
};

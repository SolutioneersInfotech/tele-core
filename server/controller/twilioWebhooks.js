const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const twilio = require('twilio');
const { resolvePublicBaseUrl } = require('../services/telephonyService');
const { signMediaPath, cleanupExpiredMedia } = require('../auth/mediaToken');
const { createConversationEngine } = require('../engine/conversationEngine');
const { defaultSessionStore } = require('../sessions/sessionStore');
const { defaultSaasStore } = require('../services/saasStore');
const { defaultTtsService } = require('../tts/index');

const PUBLIC_AUDIO_DIR = path.join(__dirname, '..', 'public', 'tts-audio');

function ensureAudioDir() {
  if (!fs.existsSync(PUBLIC_AUDIO_DIR)) {
    fs.mkdirSync(PUBLIC_AUDIO_DIR, { recursive: true });
  }
}

function phoneLocale(language) {
  return language === 'hinglish' ? 'hi-IN' : language || 'en-IN';
}

function appendReplyToTwiml(gatherOrTwiml, { tts, text, publicBase, sessionId, language }) {
  if (tts && Buffer.isBuffer(tts.audioBuffer) && tts.audioBuffer.length > 0) {
    ensureAudioDir();
    cleanupExpiredMedia(PUBLIC_AUDIO_DIR);
    const filename = `${sessionId}_${crypto.randomUUID()}.mp3`;
    fs.writeFileSync(path.join(PUBLIC_AUDIO_DIR, filename), tts.audioBuffer);
    const { exp, sig } = signMediaPath(filename, 300);
    gatherOrTwiml.play(
      `${publicBase}/tts-audio/${filename}?exp=${exp}&sig=${encodeURIComponent(sig)}`,
    );
  } else {
    const locale = phoneLocale(language);
    const voice = ['hi-IN', 'en-IN'].includes(locale) ? 'Polly.Aditi' : undefined;
    gatherOrTwiml.say({ language: locale, voice }, text);
  }
}

function createTwilioWebhookHandlers(deps = {}) {
  const sessionStore = deps.sessionStore || defaultSessionStore;
  const saasStore = deps.saasStore || defaultSaasStore;
  const ttsService = deps.ttsService || defaultTtsService;
  const campaignWorker = deps.campaignWorker || null;
  const intelligenceService = deps.intelligenceService || null;
  const billingService = deps.billingService || null;
  const inboundService = deps.inboundService || null;
  const onEvent = deps.onEvent || (() => {});
  const engine =
    deps.conversationEngine ||
    createConversationEngine({ sessionStore, saasStore, ttsService });

  async function resolveSessionFromRequest(req) {
    const querySessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
    if (querySessionId) {
      const s = await sessionStore.getSession(querySessionId);
      if (s) return s;
    }
    const callSid = typeof req.body?.CallSid === 'string' ? req.body.CallSid : null;
    if (callSid) {
      return sessionStore.findByProviderCallSid(callSid);
    }
    return null;
  }

  async function handleVoiceEntry(req, res) {
    try {
      const session = await resolveSessionFromRequest(req);
      const publicBase = resolvePublicBaseUrl(req);
      const twiml = new twilio.twiml.VoiceResponse();

      if (!session || session.status === 'ended') {
        twiml.say({ language: 'en-IN' }, 'This call session is no longer active. Goodbye.');
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }

      const agent =
        session.metadata?.agentSnapshot ||
        (session.agentId ? await saasStore.getAgent(session.agentId) : null);
      const template =
        session.metadata?.templateSnapshot ||
        (session.templateId ? await saasStore.getTemplate(session.templateId) : null);

      await sessionStore.updateSession(session.voiceSessionId, {
        status: 'active',
        callStatus: 'in-progress',
      });
      onEvent('call.answered', {
        appId: session.appId,
        orgId: session.orgId,
        voiceSessionId: session.voiceSessionId,
        campaignId: session.campaignId,
        toNumber: session.toNumber,
      });

      const relay = process.env.TELECORE_PHONE_RELAY === 'true' && session.ownerUserId &&
        session.providerCallSid && process.env.PUBLIC_BASE_URL?.startsWith('https://');
      const { text, tts } = await engine.startSessionGreeting({
        session: relay ? { ...session, remoteSpeech: true } : session, agent, template,
      });
      if (relay) {
        const connect = twiml.connect();
        connect.conversationRelay({
          url: publicBase.replace(/^https:/, 'wss:') + '/phone-relay/' + session.voiceSessionId,
          language: phoneLocale(session.language), welcomeGreeting: text,
          interruptible: 'speech', reportInputDuringAgentSpeech: 'speech',
          transcriptionProvider: 'Google', speechModel: 'long', ttsProvider: 'Google',
        });
        twiml.hangup();
        return res.type('text/xml').send(twiml.toString());
      }
      const actionUrl = `${publicBase}/api/handle-user-response?sessionId=${encodeURIComponent(session.voiceSessionId)}`;
      const gather = twiml.gather({
        input: 'speech',
        language: phoneLocale(session.language),
        speechTimeout: 'auto',
        action: actionUrl,
        method: 'POST',
        timeout: 5,
      });
      appendReplyToTwiml(gather, { tts, text, publicBase, language: session.language, sessionId: session.voiceSessionId });
      twiml.redirect({ method: 'POST' }, actionUrl);

      return res.type('text/xml').send(twiml.toString());
    } catch {
      const fail = new twilio.twiml.VoiceResponse();
      fail.say({ language: 'en-IN' }, 'Sorry, there was a system error. Goodbye.');
      fail.hangup();
      return res.type('text/xml').send(fail.toString());
    }
  }

  async function handleUserResponse(req, res) {
    try {
      const speechResult = String(req.body?.SpeechResult || '').trim();
      const publicBase = resolvePublicBaseUrl(req);
      const session = await resolveSessionFromRequest(req);

      if (!session) {
        // Fallback isolated ephemeral session if called via legacy flow without sessionId
        const fallbackId = String(req.body?.CallSid || req.body?.From || 'unknown').replace(/\W+/g, '');
        const ephemeralSession = {
          voiceSessionId: fallbackId,
          appId: 'tele-core',
          orgId: null,
          language: 'en-IN',
          silenceCount: 0,
        };
        const turn = await engine.processTurn({ session: ephemeralSession, userText: speechResult });
        const twiml = new twilio.twiml.VoiceResponse();
        if (turn.action === 'hangup') {
          appendReplyToTwiml(twiml, { tts: turn.tts, text: turn.reply, publicBase, sessionId: fallbackId });
          twiml.hangup();
        } else {
          const actionUrl = `${publicBase}/api/handle-user-response`;
          const gather = twiml.gather({
            input: 'speech',
            language: 'en-IN',
            speechTimeout: 'auto',
            action: actionUrl,
            method: 'POST',
            timeout: 3,
          });
          appendReplyToTwiml(gather, { tts: turn.tts, text: turn.reply, publicBase, sessionId: fallbackId });
        }
        return res.type('text/xml').send(twiml.toString());
      }

      if (session.status === 'ended') {
        const endedTwiml = new twilio.twiml.VoiceResponse();
        endedTwiml.say({ language: 'en-IN' }, 'This call has ended. Goodbye.');
        endedTwiml.hangup();
        return res.type('text/xml').send(endedTwiml.toString());
      }

      // Live inbound human handoff evaluation (bounded to 1 transfer attempt per session)
      if (session.direction === 'inbound' && session.inboundNumberId && inboundService) {
        const numCfg = await inboundService.store.getNumber(session.inboundNumberId).catch(() => null);
        if (numCfg?.transferRules?.enabled && Number(session.metadata?.transferAttempts || 0) < 1) {
          const { evaluateHumanHandoff } = require('../services/inboundService');
          const handoff = evaluateHumanHandoff(numCfg.transferRules, {
            userText: speechResult,
            misunderstandings: Number(session.silenceCount || 0),
          });
          if (handoff.shouldTransfer && handoff.destination && handoff.destination.phone !== numCfg.phoneNumber) {
            await sessionStore.updateSession(session.voiceSessionId, {
              transferStatus: 'dialing',
              transferDestination: handoff.destination.phone,
              metadata: { ...(session.metadata || {}), transferAttempts: Number(session.metadata?.transferAttempts || 0) + 1 },
            });
            const transferTwiml = new twilio.twiml.VoiceResponse();
            transferTwiml.say({ language: session.language || 'en-IN' }, `Transferring you to ${handoff.destination.label}.`);
            const dial = transferTwiml.dial({
              timeout: numCfg.transferRules.timeoutSeconds || 20,
              action: `${publicBase}/api/inbound/twilio/transfer-status?sessionId=${encodeURIComponent(session.voiceSessionId)}`,
            });
            dial.number(handoff.destination.phone);
            return res.type('text/xml').send(transferTwiml.toString());
          }
        }
      }

      let agent = session.metadata?.agentSnapshot || null;
      if (!agent && session.agentId) {
        const candidate = await saasStore.getAgent(session.agentId);
        // Fail closed if agent belongs to another tenant/org
        if (candidate && candidate.appId === session.appId && (candidate.orgId || null) === (session.orgId || null)) {
          agent = candidate;
        }
      }
      const template =
        session.metadata?.templateSnapshot ||
        (session.templateId ? await saasStore.getTemplate(session.templateId) : null);
      const turn = await engine.processTurn({ session, userText: speechResult, agent, template });

      const twiml = new twilio.twiml.VoiceResponse();
      if (turn.action === 'hangup') {
        appendReplyToTwiml(twiml, {
          tts: turn.tts,
          text: turn.reply,
          publicBase,
          language: session.language, sessionId: session.voiceSessionId,
        });
        twiml.hangup();
        // The signed terminal status callback owns final duration and slot release.
        await sessionStore.updateSession(session.voiceSessionId, {
          outcome: turn.outcome || 'completed',
        });
        return res.type('text/xml').send(twiml.toString());
      }

      const actionUrl = `${publicBase}/api/handle-user-response?sessionId=${encodeURIComponent(session.voiceSessionId)}`;
      const gather = twiml.gather({
        input: 'speech',
        language: phoneLocale(session.language),
        speechTimeout: 'auto',
        action: actionUrl,
        method: 'POST',
        timeout: 5,
      });
      appendReplyToTwiml(gather, {
        tts: turn.tts,
        text: turn.reply,
        publicBase,
        language: session.language, sessionId: session.voiceSessionId,
      });
      twiml.redirect({ method: 'POST' }, actionUrl);

      return res.type('text/xml').send(twiml.toString());
    } catch {
      const fail = new twilio.twiml.VoiceResponse();
      fail.say({ language: 'en-IN' }, 'Sorry, there was a system error. Please try again.');
      fail.hangup();
      return res.type('text/xml').send(fail.toString());
    }
  }

  async function handleStatusCallback(req, res) {
    try {
      const session = await resolveSessionFromRequest(req);
      if (!session) {
        return res.status(404).json({ code: 'session_not_found', message: 'Voice session not found' });
      }

      const rawStatus = String(req.body?.CallStatus || '').toLowerCase();
      const durationSeconds = Number(req.body?.CallDuration || 0);
      const terminalStatuses = new Set(['completed', 'failed', 'busy', 'no-answer', 'canceled']);

      if (session.status === 'ended') return res.json({ received: true });
      if (terminalStatuses.has(rawStatus)) {
        const ended = await sessionStore.terminateSession(session.voiceSessionId, {
          callStatus: rawStatus,
          durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
          outcome: session.outcome || rawStatus,
          failureReason:
            rawStatus === 'failed' ? req.body?.ErrorMessage || 'Provider call failed' : session.failureReason,
        });
        if (ended?.justEnded) {
          await saasStore.releaseCallSlot(session.appId, session.orgId, durationSeconds);
          if (session.carrier === 'twilio' && session.providerCallSid) {
            const credentials = session.privateProvider
              ? await require('../services/phoneVault').phoneVault.callback(session.voiceSessionId).catch(()=>null)
              : {accountSid:process.env.TWILIO_ACCOUNT_SID,authToken:process.env.TWILIO_AUTH_TOKEN};
            if (credentials?.authToken) {
              const row = await require('../services/carriers').detail({...credentials,provider:'twilio'},session.providerCallSid).catch(()=>null);
              if (row?.carrierCost) await sessionStore.updateSession(session.voiceSessionId,{carrierCost:row.carrierCost});
            }
          }
          if (campaignWorker) {
            const latest = await sessionStore.getSession(session.voiceSessionId);
            await campaignWorker.handleCallTerminalOutcome({
              voiceSessionId: session.voiceSessionId,
              callStatus: rawStatus,
              durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
              outcome: latest?.outcome || ended.outcome || rawStatus,
              failureReason: latest?.failureReason || ended.failureReason || null,
              carrierCost: latest?.carrierCost || null,
            }).catch(() => {});
          }
          if (intelligenceService) {
            const latestForIntel = await sessionStore.getSession(session.voiceSessionId);
            void intelligenceService.processSessionIntelligence(latestForIntel || ended).catch(() => {});
          }
          if (billingService && Number.isFinite(durationSeconds) && durationSeconds > 0) {
            void billingService.recordUsage({
              appId: session.appId,
              orgId: session.orgId,
              idempotencyKey: `call:${session.voiceSessionId}:minutes`,
              metric: session.direction === 'inbound' ? 'inbound_minutes' : 'outbound_minutes',
              quantity: Number((durationSeconds / 60).toFixed(2)),
              referenceId: session.voiceSessionId,
            }).catch(() => {});
          }
          const termEvent = rawStatus === 'completed' ? 'call.completed' : 'call.failed';
          onEvent(termEvent, {
            appId: session.appId,
            orgId: session.orgId,
            voiceSessionId: session.voiceSessionId,
            campaignId: session.campaignId,
            callStatus: rawStatus,
            durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
          });
          onEvent('transcript.ready', {
            appId: session.appId,
            orgId: session.orgId,
            voiceSessionId: session.voiceSessionId,
            campaignId: session.campaignId,
          });
        }
      } else if (['queued', 'initiated', 'ringing', 'in-progress'].includes(rawStatus)) {
        await sessionStore.updateSession(session.voiceSessionId, {
          callStatus: rawStatus,
          status: rawStatus === 'in-progress' ? 'active' : session.status,
        });
      }

      return res.status(200).json({ received: true, voiceSessionId: session.voiceSessionId, callStatus: rawStatus });
    } catch {
      return res.status(500).json({ code: 'internal_error', message: 'Failed to process status callback' });
    }
  }

  return {
    handleVoiceEntry,
    handleUserResponse,
    handleStatusCallback,
  };
}

module.exports = {
  createTwilioWebhookHandlers,
};

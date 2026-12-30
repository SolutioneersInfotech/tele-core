const { GoogleGenerativeAI } = require('@google/generative-ai');
const { defaultSaasStore } = require('../services/saasStore');
const { defaultTtsService } = require('../tts/index');

const EXIT_KEYWORDS = [
  'bye',
  'goodbye',
  'hang up',
  'hanging up',
  'talk later',
  'disconnect',
  'end call',
  'stop talking',
  'not interested', 'फोन रखिए', 'कॉल बंद', 'अलविदा', 'दिलचस्पी नहीं', 'call band karo', 'phone rakho',
];

const BUSY_KEYWORDS = ['i am busy', 'call later', 'not free', 'abhi time nahi hai', 'busy right now', 'बाद में', 'अभी समय नहीं', 'व्यस्त', 'baad mein'];

function configuredModel() {
  const model = process.env.GEMINI_MODEL?.trim();
  return !model || /^gemini-2\.0-flash(?:-001)?$/.test(model) ? 'gemini-3.5-flash-lite' : model;
}

function createDefaultLlmClient() {
  let model = null;
  return async function generateReply({ systemPrompt, history, userText }) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return {
        intent: 'general_inquiry',
        entities: {},
        reply: 'Thank you for sharing that. Could you tell me a bit more about your availability or requirements?',
        outcome: null,
      };
    }
    if (!model) {
      const genAI = new GoogleGenerativeAI(apiKey);
      model = genAI.getGenerativeModel({ model: configuredModel(), generationConfig: { responseMimeType: 'application/json' } });
    }

    const contents = [
      { role: 'user', parts: [{ text: systemPrompt }] },
      ...history.map((h) => ({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.text }],
      })),
      { role: 'user', parts: [{ text: `User said: "${userText}"` }] },
    ];

    const result = await model.generateContent({ contents }, { timeout: 6500 });
    let output = result.response.text().trim();
    if (output.startsWith('```')) {
      output = output.replace(/```(?:json)?/g, '').trim();
    }
    const parsed = JSON.parse(output);
    return {
      intent: parsed.intent || 'general',
      entities: parsed.entities || {},
      reply: String(parsed.reply || 'Thank you. How else may I help you?').trim(),
      outcome: parsed.outcome || null,
    };
  };
}

function buildSystemPrompt({ agent, template, session }) {
  const agentName = agent?.name || 'Tele-Core Voice Assistant';
  const useCase = agent?.useCase || template?.type || 'customer_followup';
  const objectives = Array.isArray(agent?.objectives) && agent.objectives.length
    ? agent.objectives.join('; ')
    : template?.desiredOutcome || 'Assist the user politely and achieve the call objective.';

  return [
    `You are ${agentName}, an AI voice agent for ${useCase}.`,
    agent?.systemPrompt || '',
    template?.callContext ? `Call Context: ${template.callContext}` : '',
    Array.isArray(template?.questions) && template.questions.length
      ? `Questions to cover: ${template.questions.join(' | ')}`
      : '',
    session?.targetRole ? `Role / Topic: ${session.targetRole}` : '',
    `Language: ${agent?.language || session?.language || 'en-IN'}`,
    `Objectives: ${objectives}`,
    'Keep responses concise (1-3 spoken sentences), natural, and ask at most one clear question per turn.',
    'Match the caller’s language when clear. For Hinglish, mix Hindi in Devanagari with familiar English terms. Use natural spoken Indian number and date formats.',
    'Do not repeatedly re-introduce yourself.',
    'Return strictly JSON: {"intent":"...","entities":{},"reply":"...","outcome":null}',
  ]
    .filter(Boolean)
    .join('\n');
}

function createConversationEngine(deps = {}) {
  const saasStore = deps.saasStore || defaultSaasStore;
  const sessionStore = deps.sessionStore;
  const ttsService = deps.ttsService || defaultTtsService;
  const llmGenerate = deps.llmGenerate || createDefaultLlmClient();

  async function synthesizeForSession({ session, agent, text, cacheable = false }) {
    if (session.browserSpeech === true || session.remoteSpeech === true) return null;
    const provider = agent?.ttsProvider || undefined;
    const languageCode = agent?.language || session.language || 'en-IN';
    try {
      const ttsResult = await ttsService.synthesize({
        text,
        provider,
        voiceId: agent?.voiceId || undefined,
        modelTier: agent?.modelTier || undefined,
        languageCode,
        appId: session.appId,
        orgId: session.orgId,
        cacheable,
      });
      await saasStore.recordTtsUsage(session.appId, session.orgId, ttsResult.characterCount || text.length);
      return ttsResult;
    } catch (err) {
      return {
        audioBuffer: Buffer.alloc(0),
        contentType: 'audio/mpeg',
        provider: provider || 'unavailable',
        error: err.message,
      };
    }
  }

  async function startSessionGreeting({ session, agent = null, template = null }) {
    const greeting =
      agent?.greeting ||
      (template?.title ? `Hello! I am calling regarding ${template.title}. Is now a good time to talk?` : 'Hello! How can I assist you today?');

    await saasStore.appendTurn({
      voiceSessionId: session.voiceSessionId,
      appId: session.appId,
      orgId: session.orgId,
      role: 'assistant',
      text: greeting,
      intent: 'greeting',
    });

    const tts = await synthesizeForSession({ session, agent, text: greeting, cacheable: true });
    return {
      text: greeting,
      tts,
    };
  }

  async function processTurn({ session, userText, agent = null, template = null }) {
    const startedAt = Date.now();
    const cleaned = String(userText || '').trim();
    const lower = cleaned.toLowerCase();
    const hindi = ['hi-IN','hinglish'].includes(agent?.language || session.language) || /[अ-ह]/u.test(cleaned);
    const optedOut = /do not call|don['’]?t call|stop calling|remove my number|unsubscribe|फोन मत|कॉल मत|call mat kar|dobara call nahi/i.test(cleaned);

    // 1. Handle silence
    if (!cleaned) {
      const nextSilence = Number(session.silenceCount || 0) + 1;
      if (sessionStore) {
        await sessionStore.updateSession(session.voiceSessionId, { silenceCount: nextSilence });
      }
      session.silenceCount = nextSilence;

      if (nextSilence >= 2) {
        const reply = hindi ? 'आपकी आवाज़ नहीं आ रही है। धन्यवाद, नमस्ते।' : 'I did not hear a response. Thank you for your time. Goodbye!';
        await saasStore.appendTurn({
          voiceSessionId: session.voiceSessionId,
          appId: session.appId,
          orgId: session.orgId,
          role: 'assistant',
          text: reply,
          intent: 'silence_timeout',
        });
        const tts = await synthesizeForSession({ session, agent, text: reply, cacheable: true });
        return { action: 'hangup', intent: 'silence_timeout', entities: {}, reply, outcome: 'no_response', tts };
      }

      const reply = hindi ? 'माफ़ कीजिए, क्या आप फिर से कह सकते हैं?' : 'I did not catch that. Please speak after the beep.';
      await saasStore.appendTurn({
        voiceSessionId: session.voiceSessionId,
        appId: session.appId,
        orgId: session.orgId,
        role: 'assistant',
        text: reply,
        intent: 'silence_reprompt',
      });
      const tts = await synthesizeForSession({ session, agent, text: reply, cacheable: true });
      return { action: 'reprompt', intent: 'silence_reprompt', entities: {}, reply, outcome: null, tts };
    }

    // Reset silence counter on valid speech
    if (session.silenceCount > 0 && sessionStore) {
      await sessionStore.updateSession(session.voiceSessionId, { silenceCount: 0 });
      session.silenceCount = 0;
    }

    // Record user turn
    await saasStore.appendTurn({
      voiceSessionId: session.voiceSessionId,
      appId: session.appId,
      orgId: session.orgId,
      role: 'user',
      text: cleaned,
    });

    // 2. Exit / hang-up keywords
    if (optedOut || EXIT_KEYWORDS.some((kw) => lower.includes(kw))) {
      if (optedOut && session.contactId) {
        const scope = { flow: 'user', isAdmin: session.direction === 'outbound', appId: session.appId, orgId: session.orgId, userId: session.ownerUserId };
        const contact = await saasStore.getContact(session.contactId, scope);
        if (contact?.phone === session.toNumber) await saasStore.updateContact(session.contactId, scope, { optedOut: true });
      }
      const reply = hindi ? 'ठीक है, धन्यवाद। नमस्ते।' : 'Alright, thank you for your time. Goodbye!';
      await saasStore.appendTurn({
        voiceSessionId: session.voiceSessionId,
        appId: session.appId,
        orgId: session.orgId,
        role: 'assistant',
        text: reply,
        intent: 'hangup',
        latencyMs: Date.now() - startedAt,
      });
      const tts = await synthesizeForSession({ session, agent, text: reply, cacheable: true });
      return { action: 'hangup', intent: 'hangup', entities: {}, reply, outcome: optedOut ? 'opted_out' : 'user_ended', tts };
    }

    // 3. Busy / reschedule keywords
    if (BUSY_KEYWORDS.some((kw) => lower.includes(kw))) {
      const reply = hindi ? 'कोई बात नहीं। कब बात करना सुविधाजनक रहेगा?' : 'No problem at all. What time works best for a quick follow-up?';
      await saasStore.appendTurn({
        voiceSessionId: session.voiceSessionId,
        appId: session.appId,
        orgId: session.orgId,
        role: 'assistant',
        text: reply,
        intent: 'busy_reschedule',
        latencyMs: Date.now() - startedAt,
      });
      const tts = await synthesizeForSession({ session, agent, text: reply, cacheable: false });
      return { action: 'continue', intent: 'busy_reschedule', entities: {}, reply, outcome: 'reschedule_requested', tts };
    }

    // 4. Max turns enforcement
    const history = await saasStore.getTurns(session.voiceSessionId);
    const maxTurns = Number(agent?.maxTurns || 12);
    const userTurnCount = history.filter((t) => t.role === 'user').length;
    if (userTurnCount >= maxTurns) {
      const reply = hindi ? 'जानकारी के लिए धन्यवाद। नमस्ते।' : 'Thank you for sharing all those details. Our team will follow up with you shortly. Goodbye!';
      await saasStore.appendTurn({
        voiceSessionId: session.voiceSessionId,
        appId: session.appId,
        orgId: session.orgId,
        role: 'assistant',
        text: reply,
        intent: 'max_turns_reached',
        latencyMs: Date.now() - startedAt,
      });
      const tts = await synthesizeForSession({ session, agent, text: reply, cacheable: true });
      return { action: 'hangup', intent: 'max_turns_reached', entities: {}, reply, outcome: 'completed', tts };
    }

    // 5. LLM turn generation with isolated history
    let llmResult;
    try {
      const systemPrompt = buildSystemPrompt({ agent, template, session });
      llmResult = await llmGenerate({
        systemPrompt,
        history: history.slice(0, -1), // exclude current user turn already passed separately
        userText: cleaned,
      });
    } catch {
      llmResult = {
        intent: 'fallback',
        entities: {},
        reply: hindi ? 'माफ़ कीजिए, फिर से बताइए।' : 'Sorry, I did not quite catch that. Could you please repeat?',
        outcome: null,
      };
    }

    await saasStore.appendTurn({
      voiceSessionId: session.voiceSessionId,
      appId: session.appId,
      orgId: session.orgId,
      role: 'assistant',
      text: llmResult.reply,
      intent: llmResult.intent,
      entities: llmResult.entities || {},
      latencyMs: Date.now() - startedAt,
    });

    const tts = await synthesizeForSession({ session, agent, text: llmResult.reply, cacheable: false });
    return {
      action: 'continue',
      intent: llmResult.intent,
      entities: llmResult.entities || {},
      reply: llmResult.reply,
      outcome: llmResult.outcome || null,
      tts,
    };
  }

  return {
    startSessionGreeting,
    processTurn,
  };
}

module.exports = {
  createConversationEngine,
  configuredModel,
  buildSystemPrompt,
  EXIT_KEYWORDS,
  BUSY_KEYWORDS,
};

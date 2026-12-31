function sessionVariables(agent, session) {
  const input = session?.metadata?.variables;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const fields = {};
  const template = (agent?.greeting || '') + ' ' + (agent?.systemPrompt || '');
  for (const [, key] of template.matchAll(/{{\s*([a-z][\w-]{0,47})\s*}}/gi)) {
    if (Object.keys(fields).length >= 32) break;
    if (!(key in Object.prototype) && Object.hasOwn(input, key) &&
        ['string', 'number', 'boolean'].includes(typeof input[key])) {
      fields[key] = String(input[key]).slice(0, 256);
    }
  }
  return fields;
}

function render(text, agent, session) {
  const values = { ...agent?.variables, ...sessionVariables(agent, session) };
  return text.replace(/{{\s*([\w-]+)\s*}}/g, (_, key) =>
    Object.hasOwn(values, key) && ['string','number','boolean'].includes(typeof values[key])
      ? String(values[key]).slice(0, 256) : '');
}

function detectLanguage(text, fallback) {
  if (/[\u0900-\u097f]/u.test(text)) return /[a-z]/i.test(text) ? 'hinglish' : 'hi-IN';
  if (/\b(namaste|mujhe|haan|nahi|chahiye|karo|kya|hai|mein|mat karo)\b/i.test(text)) return 'hinglish';
  if (/\b(please|hello|thanks|could|would|when|what|how|the|you)\b/i.test(text)) return 'en-IN';
  return fallback;
}

function terms(text) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]{2,}/gu) || []);
}

function retrieve(knowledgeBase, query) {
  if (!Array.isArray(knowledgeBase)) return [];
  const words = terms(query);
  return knowledgeBase.flatMap(({ title, text }) =>
    (text.match(/[\s\S]{1,800}/gu) || []).map(chunk => {
      const tokens = terms(title + ' ' + chunk);
      const score = [...words].filter(word => tokens.has(word)).length;
      return { title, chunk, score };
    })
  ).filter(item => item.score).sort((a,b) => b.score - a.score).slice(0,3);
}

function normalize(result) {
  const short = (value, length) => typeof value === 'string' ? value.trim().slice(0,length) : '';
  const reply = short(result.reply, 1500);
  if (!reply) throw Error('Invalid LLM reply');
  const fields = result.entities && typeof result.entities === "object" && !Array.isArray(result.entities) ? result.entities : {};
  const entities = Object.fromEntries(Object.entries(fields).filter(([key,value]) =>
    /^[a-z][\w-]{0,49}$/i.test(key) && !['analysis','constructor','prototype'].includes(key) &&
    (typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= 256))
  ).slice(0,16));
  return {
    reply, entities, intent: short(result.intent, 64) || 'general',
    outcome: short(result.outcome, 64) || null,
    summary: short(result.summary, 500),
    sentiment: ['positive','negative','neutral','mixed'].includes(result.sentiment) ? result.sentiment : 'unknown',
  };
}

module.exports = { sessionVariables, render, detectLanguage, retrieve, normalize };

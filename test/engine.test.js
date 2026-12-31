const test = require('node:test');
const assert = require('node:assert/strict');
const { createConversationEngine } = require('../server/engine/conversationEngine');
const { createDefaultLlmClient } = require('../server/engine/llm');

function setup(llmGenerate) {
  const turns = [];
  const engine = createConversationEngine({
    saasStore: {
      appendTurn: async t => turns.push(t),
      getTurns: async id => turns.filter(t => t.voiceSessionId === id),
    },
    ttsService: {}, llmGenerate,
  });
  const session = { voiceSessionId: 'one', browserSpeech: true };
  return { engine, turns, session };
}

test('single request generates structured analysis and bounded session memory', async () => {
  const requests = [];
  const { engine, session, turns } = setup(async req => {
    requests.push(req);
    return { reply: 'Okay', summary: 'wants refund', sentiment: 'positive', intent: 'refund',
      entities: { count: 2, nested: {}, '$bad': true, analysis: 'fake' } };
  });
  const agent = { greeting: 'Hi {{name}}', variables: { name: 'Sam' }, llmProvider: 'openai',
    systemPrompt: 'Welcome {{name}}', knowledgeBase: [{ title: 'Refund', text: 'within fifteen days' }] };
  assert.equal((await engine.startSessionGreeting({ session, agent })).text, 'Hi Sam');
  for (let i = 0; i < 7; i++) {
    await engine.processTurn({ session, agent, userText: 'refund चाहिए' });
  }
  assert.equal(requests.length, 7);
  const last = requests.at(-1);
  assert.equal(last.history.length, 11);
  assert.match(last.history[0].text, /wants refund/);
  assert.match(last.history[0].text, /fifteen/);
  assert.doesNotMatch(last.systemPrompt, /fifteen/);
  assert.match(last.systemPrompt, /Welcome Sam/);
  assert.equal(last.provider, 'openai');
  const { analysis, ...fields } = turns.at(-1).entities;
  assert.deepEqual(fields, { count: 2 });
  assert.equal(analysis.language, 'hinglish');
  assert.equal(analysis.sentiment, 'positive');
  assert.ok(analysis.llmMs >= 0);
  await engine.processTurn({ session, agent, userText: 'bye' });
  assert.match(turns.at(-1).entities.analysis.summary, /wants refund.*user_ended/);
  await engine.processTurn({ session: { ...session, voiceSessionId: 'two' }, userText: 'hello' });
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Sam|refund|fifteen/);
});

test('interrupted generation leaves no phantom response and cannot suppress opt-out', async () => {
  const controller = new AbortController();
  const { engine, session, turns } = setup(async ({signal}) => {
    controller.abort();
    signal.throwIfAborted();
  });
  const input = { session, signal: controller.signal };
  assert.equal((await engine.processTurn({ ...input, userText: 'hello' })).action, 'interrupted');
  assert.equal(turns.length, 1);
  assert.equal((await engine.processTurn({ ...input, userText: 'unsubscribe' })).outcome, 'opted_out');
});

test('invalid generation uses localized fallback without leaking errors', async () => {
  const { engine, session } = setup(async () => ({ reply: { text: 'sensitive' } }));
  const turn = await engine.processTurn({ session, userText: 'नमस्ते' });
  assert.equal(turn.intent, 'fallback');
  assert.match(turn.reply, /माफ़/);
});

test('provider adapters use isolated credentials and reject insecure compatible URLs', async () => {
  const env = { OPENAI_MODEL: 'a', OPENAI_API_KEY: 'oa', GEMINI_API_KEY: 'gm',
    COMPATIBLE_MODEL: 'b', COMPATIBLE_API_KEY: 'co', COMPATIBLE_BASE_URL: 'https://example.org/v1' };
  const calls = [];
  const generate = createDefaultLlmClient(env, async (url, options) => {
    calls.push({ url, ...options });
    const text = JSON.stringify({ reply: 'hi' });
    return { ok: true, json: async () => ({ choices: [{ message: { content: text } }],
      candidates: [{ content: { parts: [{ text }] } }] }) };
  });
  const send = provider => generate({ provider, history: [], userText: 'hi', systemPrompt: 'JSON' });
  for (const provider of ['gemini','openai','compatible']) assert.equal((await send(provider)).reply, 'hi');
  assert.equal(calls[0].headers['x-goog-api-key'], 'gm');
  assert.equal(calls[1].headers.Authorization, 'Bearer oa');
  assert.equal(calls[2].headers.Authorization, 'Bearer co');
  assert.equal(calls[2].url, 'https://example.org/v1/chat/completions');
  assert.ok(calls.every(c => c.redirect === 'error'));
  env.COMPATIBLE_BASE_URL = 'http://example.org';
  await assert.rejects(send('compatible'));
  await assert.rejects(send('other'));
  assert.equal(calls.length, 3);
});

test('only referenced session values go to the model and never as system instructions', async () => {
  let request;
  const { engine, session } = setup(async req => { request = req; return { reply: 'hi' }; });
  const agent = { greeting: 'Welcome {{name}}', systemPrompt: 'Contact {{name}}' };
  session.metadata = { variables: { name: 'Guest', unreferenced: 'not-for-model' } };
  assert.equal((await engine.startSessionGreeting({ session, agent })).text, 'Welcome Guest');
  await engine.processTurn({ session, agent, userText: 'hello' });
  assert.match(request.history[0].text, /Guest/);
  assert.doesNotMatch(request.systemPrompt, /Guest/);
  assert.doesNotMatch(JSON.stringify(request), /not-for-model/);
});

test('Hinglish analysis leaves configured speech locale intact', async () => {
  const locales = [];
  const engine = createConversationEngine({
    saasStore: { appendTurn: async () => {}, getTurns: async () => [], recordTtsUsage: async () => {} },
    ttsService: { synthesize: async input => { locales.push(input.languageCode); return {}; } },
    llmGenerate: async () => ({ reply: 'ठीक है' }),
  });
  for (const language of ['en-IN', 'hi-IN', 'hinglish']) {
    const turn = await engine.processTurn({ session: {}, agent: { language }, userText: 'refund चाहिए' });
    assert.equal(turn.entities.analysis.language, 'hinglish');
  }
  assert.deepEqual(locales, ['en-IN','hi-IN','hi-IN']);
});

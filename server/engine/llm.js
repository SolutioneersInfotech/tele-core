function configuredModel(env = process.env) {
  const model = env.GEMINI_MODEL?.trim();
  return !model || /^gemini-2\.0-flash(?:-001)?$/.test(model) ? 'gemini-3.5-flash-lite' : model;
}

// Endpoints, models and keys come exclusively from server configuration.
function createDefaultLlmClient(env = process.env, request = fetch) {
  return async ({ provider, systemPrompt, history, userText, signal }) => {
    const messages = [...history, { role: 'user', text: userText }];
    const gemini = provider === 'gemini';
    let url, body, headers;
    if (gemini) {
      if (!env.GEMINI_API_KEY) throw Error('Missing Gemini credentials');
      url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
        encodeURIComponent(configuredModel(env)) + ':generateContent';
      headers = { 'x-goog-api-key': env.GEMINI_API_KEY };
      body = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: messages.map(({ role, text }) => ({
          role: role === 'assistant' ? 'model' : 'user', parts: [{ text }],
        })),
        generationConfig: { responseMimeType: 'application/json' },
      };
    } else {
      if (provider !== 'openai' && provider !== 'compatible') throw Error('Unsupported LLM');
      const openai = provider === 'openai';
      const key = openai ? env.OPENAI_API_KEY : env.COMPATIBLE_API_KEY;
      const model = openai ? env.OPENAI_MODEL : env.COMPATIBLE_MODEL;
      if (!key || !model) throw Error('Missing LLM configuration');
      const base = new URL(openai ? 'https://api.openai.com/v1' : env.COMPATIBLE_BASE_URL);
      if (base.protocol !== 'https:' || base.search || base.hash || base.username || base.password) {
        throw Error('Invalid LLM endpoint');
      }
      url = base.href.replace(/\/$/, '') + '/chat/completions';
      headers = { Authorization: 'Bearer ' + key };
      body = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages.map(({ role, text }) => ({ role, content: text })),
        ],
        ...(openai ? { response_format: { type: 'json_object' } } : {}),
      };
    }
    const response = await request(url, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal,
    });
    if (!response.ok) throw Error('LLM request failed');
    const result = await response.json();
    const text = gemini
      ? result.candidates[0].content.parts.filter(p => !p.thought).map(p => p.text).join('')
      : result.choices[0].message.content;
    return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  };
}

module.exports = { configuredModel, createDefaultLlmClient };

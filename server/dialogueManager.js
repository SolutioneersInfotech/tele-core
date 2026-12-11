// dialogueManager.js
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { addMessage, getHistory } = require('./memory');
require('dotenv').config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

async function getDynamicResponse(sessionId, intent, entities, template, sessionContext = {}) {
  const isTemplateObj = template && typeof template === 'object';
  const title = isTemplateObj ? template.title : sessionContext.targetRole || 'Voice Session';
  const type = isTemplateObj ? template.type : 'interview';
  const description = isTemplateObj ? template.description : `Language: ${sessionContext.language || 'en-IN'}`;
  const callContext = isTemplateObj
    ? template.callContext
    : sessionContext.interviewContext || `Conducting session ${sessionContext.interviewSessionId || sessionId}`;
  const questions = isTemplateObj ? template?.questions?.join('\n') : '';
  const desiredOutcome = isTemplateObj ? template.desiredOutcome : 'Natural conversational follow-up';
  const userUtterance = isTemplateObj ? template.title : String(template || '');

const systemPrompt = `
You are an AI Telecaller agent named Puneet.

You're about to make a call using the following script template:
---
Title: ${title}
Type: ${type}
Description: ${description} 

Call Context:
${callContext}

Questions you can ask:
${questions}

Desired Outcome:
${desiredOutcome}
---

Rules for your response:
- Keep the response **short and clear** (2–3 sentences max).
- Greet politely and introduce the purpose briefly.
- Mention only the most relevant benefit/value point (not all).
- Ask **only ONE simple question**, and always place it **at the end**.
- Do NOT ask multiple questions in one turn.
- Avoid robotic or scripted tone. Speak like a friendly human.

Respond as if this is your **first message to the customer on the call**.
`;


  
  try {
    const messages = getHistory(sessionId)
      .filter(entry => entry.role === 'user' || entry.role === 'model')
      .map(entry => ({
        role: entry.role, 
        parts: [
          {
            text:
              typeof entry.content === 'string'
                ? entry.content
                : JSON.stringify(entry.content),
          },
        ],
      }));

    messages.push({
      role: 'user',
      parts: [
        {
          text: `The user said: "${userUtterance}". Their intent is "${intent}" and relevant entities are: ${JSON.stringify(
            entities
          )}. Respond naturally like a voice assistant. Don't mention intent or entities. Just reply helpfully like you’re speaking aloud.`,
        },
      ],
    });

const result = await model.generateContent({
  contents: [
    {
      role: "user",
      parts: [{ text: systemPrompt }],
    },
  ],
});
    const response = await result.response;
    const reply = response.text().trim();

    // addMessage(sessionId, 'user', userInput);
    addMessage(sessionId, 'model', reply);

    

    return reply;
  } catch (error) {
    console.error('❌ DialogueManager error:', error); 
    return "Sorry, I couldn't generate a reply.";
  }
}

module.exports = getDynamicResponse;
 
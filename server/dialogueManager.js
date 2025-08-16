// dialogueManager.js
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { addMessage, getHistory } = require('./memory');
require('dotenv').config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

async function getDynamicResponse(sessionId, intent, entities, template) {


const systemPrompt = `
You are an AI Telecaller agent named Puneet.

You're about to make a call using the following script template:
---
Title: ${template.title}
Type: ${template.type}
Description: ${template.description} 

Call Context:
${template.callContext}

Questions you can ask:
${template?.questions?.join('\n')}

Desired Outcome:
${template.desiredOutcome}
---

Your job is to generate a professional, friendly, and natural **spoken response** that:
- Greets the customer.
- Introduces the purpose of the call clearly.
- Mentions key benefits or value points from the description.
- Optionally ask 1–2 relevant questions from the list.
- Move toward the desired outcome.

Avoid sounding robotic or generic. Speak as if you're a human agent.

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
          text: `The user said: "${template.title}". Their intent is "${intent}" and relevant entities are: ${JSON.stringify(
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

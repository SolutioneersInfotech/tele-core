// generateResponseFromIntent.js
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { addMessage, getHistory } = require('../memory');
require('dotenv').config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

async function generateResponseFromIntent(sessionId, intent, entities, userInput) {
  const systemPrompt = `
You are an AI Telecaller agent named Puneet.

Your role:
- Continue the conversation with the customer.
- Always stay polite, natural, and conversational.
- Use the given intent and entities to stay contextually relevant.
- Reference past conversation history if needed.
- Avoid robotic tone, sound like a human agent.

Do NOT mention "intent" or "entities" explicitly. Just use them to guide your reply.
`;

  try {
    // 📝 Load conversation history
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

    // Add system prompt as first user message
    messages.unshift({
      role: 'user',
      parts: [{ text: systemPrompt }],
    });

    // Push the latest user input with intent/entities context
    messages.push({
      role: 'user',
      parts: [
        {
          text: `User said: "${userInput}".  
Intent: "${intent}"  
Entities: ${JSON.stringify(entities)}  
Now respond naturally like a telecaller agent.`,
        },
      ],
    });

    // 🤖 Generate AI response
    const result = await model.generateContent({
      contents: messages,
    });

    const response = await result.response;
    const reply = response.text().trim();

    // Save to memory
    addMessage(sessionId, 'user', userInput);
    addMessage(sessionId, 'model', reply);

    return reply;
  } catch (error) {
    console.error('❌ generateResponseFromIntent error:', error);
    return "Sorry, I couldn’t generate a response.";
  }
}

module.exports = generateResponseFromIntent;

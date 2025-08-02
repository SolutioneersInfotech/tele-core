// dialogueManager.js
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { addMessage, getHistory } = require('./memory');
require('dotenv').config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

async function getDynamicResponse(sessionId, intent, entities, userInput) {

  console.log("sessionId", sessionId);
  console.log("intent", intent);
  console.log("entities", entities);
  
  if (typeof userInput !== 'string' || !userInput.trim()) {
  if (userInput && typeof userInput === 'object') {
    userInput =
      (typeof userInput.callContext === 'string' && userInput.callContext.trim()) ||
      (typeof userInput.description === 'string' && userInput.description.trim()) ||
      JSON.stringify(userInput);
  } else {
    userInput = String(userInput); // fallback for number, null, etc.
  }
}


  console.log("userInput", userInput);

  if (!userInput || !entities || !intent) {
  return "Hmm, it looks like something went wrong there.";
}

const systemPrompt = `
You are a professional AI telecaller agent named Puneet calling a customer.
The call type is: ${entities.call_type} (${entities.call_type_category}).
The customer has already been contacted before.

Your goal is to:
- ${entities.expected_outcome}

Ask a maximum of ${entities.questions_count} questions.
Keep the tone friendly and professional.

Customer input: "${userInput}"

Generate a polite, relevant response.
`;

console.log("systemPrompt", systemPrompt);

  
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
          text: `The user said: "${userInput}". Their intent is "${intent}" and relevant entities are: ${JSON.stringify(
            entities
          )}. Respond naturally like a voice assistant. Don't mention intent or entities. Just reply helpfully like you’re speaking aloud.`,
        },
      ],
    });

    const result = await model.generateContent({ contents: [{ role: "user", parts: [{ text: systemPrompt }] }] });
    const response = await result.response;
    const reply = response.text().trim();

    addMessage(sessionId, 'user', userInput);
    addMessage(sessionId, 'model', reply);

    console.log("reply", reply);
    

    return reply;
  } catch (error) {
    console.error('❌ DialogueManager error:', error);
    return "Sorry, I couldn't generate a reply.";
  }
}

module.exports = getDynamicResponse;

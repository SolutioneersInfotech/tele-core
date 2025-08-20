// combinedGeminiHandler.js
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { addMessage, getHistory } = require("../memory");
require("dotenv").config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ✅ Single model selection (fast + reliable)
const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });

/**
 * Handles speech input → returns intent, entities, and natural telecaller reply
 */
async function processUserSpeech(sessionId, speechResult) {
  try {

    const BUSY_KEYWORDS = ["i am busy", "call later", "not free", "abhi time nahi hai"];
    if (BUSY_KEYWORDS.some(kw => speechResult.toLowerCase().includes(kw))) {
      const parsed = {
        intent: "busy_intent",
        entities: {},
        reply: "Okay, what time should I call you?"
      };

      // 💾 Save conversation
      addMessage(sessionId, "user", speechResult);
      addMessage(sessionId, "model", parsed.reply);

      return parsed;
    }

    // 📝 Load conversation history (to maintain context)
    const history = getHistory(sessionId)
      .filter(entry => entry.role === "user" || entry.role === "model")
      .map(entry => ({
        role: entry.role,
        parts: [{ text: String(entry.content) }],
      }));

    // 👉 Prompt engineering: combine NLU + Dialogue Manager in 1 shot
    // 👉 Prompt engineering: combine NLU + Dialogue Manager in 1 shot
const systemPrompt = `
You are an AI Telecaller agent named Puneet.

Rules for your behavior:
1. Do NOT introduce yourself repeatedly. 
   - Only introduce yourself ("Hello, my name is Puneet...") if the user directly asks who you are or asks for an introduction.
   - Otherwise, continue the conversation naturally without reintroducing yourself.
2. Analyze the user's speech and extract:
   - intent (string: main purpose of the speech)
   - entities (object: emotions, urgency, offers, people mentioned, time_reference, etc.)
3. Generate a polite, natural, human-like telecaller reply (avoid robotic tone).
4. Use conversation history if relevant.

Return strictly in **JSON format** only:
{
  "intent": "...",
  "entities": { "emotion": "...", "urgency": "...", "time_reference": "...", "extra_info": "..." },
  "reply": "..."
}
`;


    const messages = [
      { role: "user", parts: [{ text: systemPrompt }] },
      ...history,
      {
        role: "user",
        parts: [{ text: `User said: "${speechResult}"` }],
      },
    ];

    // 🚀 Single Gemini API call
    const result = await model.generateContent({ contents: messages });
    let output = result.response.text().trim();

    // 🧹 Cleanup in case Gemini wraps JSON in markdown fences
    if (output.startsWith("```")) {
      output = output.replace(/```(?:json)?/g, "").trim();
    }

    const parsed = JSON.parse(output);

    // 💾 Save conversation for continuity
    addMessage(sessionId, "user", speechResult);
    addMessage(sessionId, "model", parsed.reply);

    return parsed;
  } catch (err) {
    console.error("❌ processUserSpeech error:", err);
    return {
      intent: "unknown",
      entities: {},
      reply: "Sorry, I didn’t quite understand that. Could you repeat?",
    };
  }
}

module.exports = processUserSpeech;

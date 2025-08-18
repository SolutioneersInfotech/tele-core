const { GoogleGenerativeAI } = require("@google/generative-ai");
require("dotenv").config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

async function extractSpeechIntentEntities(speechResult) {
  const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });

  const prompt = `
You are an intelligent assistant. 
Analyze the given speech transcript and extract:

- intent (string: what is the main purpose or meaning behind the speech?)
- entities (object: structured details like emotions, event_type, urgency, people_mentioned, offers, time_reference, etc.)

Speech Transcript:
---
"${speechResult}"
---

Return the response strictly as JSON in the following format:

{
  "intent": "...",
  "entities": {
    "event_type": "...",
    "emotion": "...",
    "urgency": "...",
    "time_reference": "...",
    "extra_info": "..."
  }
}
`;

  const result = await model.generateContent(prompt);
  const response = await result.response;
  let output = response.text().trim();

  // 🧹 Clean JSON from markdown formatting
  if (output.startsWith("```")) {
    output = output.replace(/```(?:json)?/g, "").trim();
  }

  try {
    return JSON.parse(output);
  } catch (err) {
    console.error("❌ Failed to parse response:", output);
    throw new Error("Failed to extract intent/entities from speech");
  }
}

module.exports = extractSpeechIntentEntities;

const { GoogleGenerativeAI } = require("@google/generative-ai");
require("dotenv").config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

async function extractIntentEntities(template) {
  const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
  
 const prompt = `
You are an intelligent assistant. Based on the given call template, extract:

- intent (string: what is the main goal of this call?)
- entities (object: helpful structured data such as call_type, call_type_category, questions_count, expected_outcome, etc.)

Call Template:
---
Title: ${template.title}
Type: ${template.type}
Description: ${template.description}

Call Context:
${template.callContext}

Questions:
${template.questions?.join('\n')}

Desired Outcome:
${template.desiredOutcome}
---
Return the response as JSON in the following format:

{
  "intent": "...",
  "entities": {
    "call_type": "...",
    "call_type_category": "...",
    "questions_count": "...",
    "expected_outcome": "..."
  }
}
`;


  const result = await model.generateContent(prompt);
  const response = await result.response;
  let output = response.text().trim();

  // 🧹 Remove backticks or markdown formatting if present
  if (output.startsWith("```")) {
    output = output.replace(/```(?:json)?/g, "").trim();
  }

  // 🔁 Now safely parse the JSON
  try {
    return JSON.parse(output);
  } catch (err) {
    console.error("❌ Failed to parse response:", output);
    throw new Error("Failed to extract intent/entities");
  }
}

module.exports = extractIntentEntities;

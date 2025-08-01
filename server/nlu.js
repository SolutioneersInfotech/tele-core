const { GoogleGenerativeAI } = require("@google/generative-ai");
require("dotenv").config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

async function extractIntentEntities(template) {
  const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });

// const prompt = `
// You are an NLU engine.

// Your task is to extract the **intent** and any possible **entities** from the sentence below.

// Use only one of the following predefined intents:
// - lead_generation
// - appointment_booking
// - service_complaint
// - greeting
// - goodbye
// - product_inquiry

// If no intent matches, return: "intent": "unknown"

// Sentence: "${text}"

// Return the output in strict JSON format only:

// {
//   "intent": "intent_name",
//   "entities": {
//     "entity1": "value1",
//     "entity2": "value2"
//   }
// }
// `;

// let template={
//     "id": 2,
//     "title": "Lead Qualification Call",
//     "type": "Lead Conversion",
//     "description": "Qualify incoming leads and determine their readiness to purchase our services.",
//     "callContext": "Hi [Contact Name], thank you for your interest in AI TeleCaller Pro!\n\nI see you downloaded our pricing guide and wanted to personally reach out to answer any questions you might have and see if we're a good fit for your business needs.\n\nI have about 10 minutes - would now be a good time to chat?",
//     "questions": [
//         "What prompted you to look into AI calling solutions?",
//         "How large is your sales team currently?",
//         "What's your monthly call volume?",
//         "What's your timeline for implementing a new solution?",
//         "What's your budget range for this type of technology?"
//     ],
//     "desiredOutcome": "Qualify the lead's budget, timeline, and decision-making authority to determine if they should move to the sales pipeline.",
//     "usageCount": 203,
//     "successRate": 85,
//     "avgDuration": "6m"
// };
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

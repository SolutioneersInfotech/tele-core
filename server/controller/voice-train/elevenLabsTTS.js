// const fs = require("fs");

const API_KEY = process.env.ELEVENLABS_API_KEY;
const VOICE_ID = process.env.ELEVENLABS_VOICE_ID; // कोई ready-made voice का ID

console.log("process.env.ELEVENLABS_API_KEY",API_KEY);
console.log("process.env.ELEVENLABS_VOICE_ID",VOICE_ID);

async function elevenLabsTTS(text) {
    console.log("EleveLabs getting Text: ", text);
    
  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}`,
    {
      method: "POST",
      headers: {
        "xi-api-key": API_KEY,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        text: text,
        model_id: "eleven_monolingual_v1",
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.75
        }
      })
    }
  );

  const arrayBuffer = await response.arrayBuffer();
  const textPreview = Buffer.from(arrayBuffer).toString('utf8');
if (textPreview.startsWith('{')) {
  throw new Error(`ElevenLabs API returned error: ${textPreview}`);
}

return Buffer.from(arrayBuffer);
}

module.exports=elevenLabsTTS;
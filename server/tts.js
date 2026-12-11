// server/tts.js
const textToSpeech = require('@google-cloud/text-to-speech');
const path = require('path');
const getSecretPath = require('./utils/getSecretPath');
require('dotenv').config();

let client = null;
function getTtsClient() {
  if (client) return client;
  const raw = process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
  if (!raw) {
    throw new Error('GOOGLE_APPLICATION_CREDENTIALS_JSON is not configured.');
  }
  const credentials = JSON.parse(raw);
  client = new textToSpeech.TextToSpeechClient({ credentials });
  return client;
}

function wrapWithSSML(text) {
  return `
    <speak>
      <prosody rate="slow">
        ${text
          .split('.')
          .map(sentence => sentence.trim())
          .filter(Boolean)
          .map(sentence => `${sentence}. <break time="700ms"/>`)
          .join(' ')}
      </prosody>
    </speak>
  `;
}


async function synthesizeSpeech(text) {
  console.log("🧠 Sending to Google TTS:", text);

  const ssmlText = wrapWithSSML(text);

  const request = {
    input: { ssml: ssmlText },
    voice: { languageCode: 'en-IN', ssmlGender: 'FEMALE' , name: 'en-IN-Wavenet-C', },
    audioConfig: { audioEncoding: 'MP3' , speakingRate: 0.9,         // Optional: Adjust speed
    pitch: 0.0,  }
  };

  const [response] = await getTtsClient().synthesizeSpeech(request);

  return response.audioContent; // Return raw MP3 buffer
}

module.exports = synthesizeSpeech;

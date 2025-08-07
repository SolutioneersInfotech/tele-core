// server/tts.js
const textToSpeech = require('@google-cloud/text-to-speech');
const path = require('path');
const getSecretPath = require('./utils/getSecretPath');
require('dotenv').config();

const credentials = JSON.parse(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON);

const client = new textToSpeech.TextToSpeechClient({ credentials });


async function synthesizeSpeech(text) {
  console.log("🧠 Sending to Google TTS:", text);

  const request = {
    input: { text },
    voice: { languageCode: 'en-US', ssmlGender: 'MALE' , name: 'en-US-Wavenet-D', },
    audioConfig: { audioEncoding: 'MP3' , speakingRate: 1.0,         // Optional: Adjust speed
    pitch: 0.0,  }
  };

  const [response] = await client.synthesizeSpeech(request);

  return response.audioContent; // Return raw MP3 buffer
}

module.exports = synthesizeSpeech;

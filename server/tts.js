// server/tts.js
const { defaultTtsService } = require('./tts/index');

async function synthesizeSpeech(text, options = {}) {
  const result = await defaultTtsService.synthesize({
    text,
    ...options,
  });
  return result.audioBuffer;
}

module.exports = synthesizeSpeech;

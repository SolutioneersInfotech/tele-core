const { createElevenLabsTtsProvider } = require('../../tts/elevenlabsProvider');

const elevenLabsProvider = createElevenLabsTtsProvider();

async function elevenLabsTTS(text, options = {}) {
  const result = await elevenLabsProvider.synthesize({
    text,
    ...options,
  });
  return result.audioBuffer;
}

module.exports = elevenLabsTTS;

const { createGoogleTtsProvider } = require('./googleProvider');
const { createSarvamTtsProvider } = require('./sarvamProvider');
const { createElevenLabsTtsProvider } = require('./elevenlabsProvider');
const { createMockTtsProvider } = require('./mockProvider');
const { createTtsService } = require('./ttsService');

function createDefaultTtsService() {
  const providers = {
    google: createGoogleTtsProvider(),
    sarvam: createSarvamTtsProvider(),
    elevenlabs: createElevenLabsTtsProvider(),
  };
  if (process.env.NODE_ENV !== 'production') {
    providers.mock = createMockTtsProvider();
  }
  return createTtsService({ providers });
}

const defaultTtsService = createDefaultTtsService();

module.exports = {
  defaultTtsService,
  createDefaultTtsService,
  createTtsService,
  createGoogleTtsProvider,
  createSarvamTtsProvider,
  createElevenLabsTtsProvider,
  createMockTtsProvider,
};

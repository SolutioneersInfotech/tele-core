/**
 * Manual TTS benchmark script.
 * Usage: TTS_BENCHMARK_ENABLED=true node scripts/benchmark-tts.js
 */
if (process.env.TTS_BENCHMARK_ENABLED !== 'true') {
  console.log('TTS benchmark is disabled. Set TTS_BENCHMARK_ENABLED=true to run manually.');
  process.exit(0);
}

const { createMockTtsProvider, createTtsService } = require('../server/tts/index');

async function main() {
  const providerA = createMockTtsProvider({ name: 'google', simulatedLatencyMs: 5 });
  const providerB = createMockTtsProvider({ name: 'sarvam', simulatedLatencyMs: 4 });
  const failing = createMockTtsProvider({ name: 'failing', alwaysFail: true });

  const service = createTtsService({
    providers: { google: providerA, sarvam: providerB, failing },
    defaultProvider: 'google',
    fallbackProviders: ['sarvam'],
  });

  const prompts = [
    { text: 'Welcome to your technical interview.', languageCode: 'en-IN', cacheable: true },
    { text: 'Welcome to your technical interview.', languageCode: 'en-IN', cacheable: true },
    { text: 'Aapka swagat hai, chaliye shuru karte hain.', languageCode: 'hi-IN', provider: 'sarvam' },
    { text: 'Testing fallback handling.', provider: 'failing' },
  ];

  const results = [];
  for (const p of prompts) {
    const t0 = performance.now();
    const res = await service.synthesize({ ...p, appId: 'benchmark' });
    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    results.push({
      provider: res.provider,
      languageCode: p.languageCode || 'en-IN',
      cached: res.cached,
      chars: res.characterCount,
      bytes: res.audioBuffer.length,
      elapsedMs,
    });
  }

  console.table(results);
  console.log('Usage summary:', service.getUsageReport('benchmark'));
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});

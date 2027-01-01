const { TtsProviderError, DEFAULT_LANGUAGE_CODE, DEFAULT_CODEC } = require('./types');
const { createTtsCache } = require('./cache');

function parseAppCharLimits(rawJson) {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function withTimeout(promise, timeoutMs, providerName) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new TtsProviderError(504, 'tts_timeout', `TTS provider '${providerName}' timed out after ${timeoutMs}ms`, {
          retryable: true,
          provider: providerName,
        }),
      );
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function createTtsService(options = {}) {
  const providers = new Map(Object.entries(options.providers || {}));
  const defaultProvider = options.defaultProvider || process.env.TTS_DEFAULT_PROVIDER || 'google';
  const fallbackOrder = options.fallbackProviders
    ? options.fallbackProviders
    : (process.env.TTS_FALLBACK_PROVIDERS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  if (process.env.NODE_ENV === 'production' && (defaultProvider === 'mock' || fallbackOrder.includes('mock'))) {
    throw new TtsProviderError(500, 'mock_provider_prohibited', 'Mock TTS provider is prohibited in production.');
  }
  const timeoutMs = Number(options.timeoutMs ?? process.env.TTS_TIMEOUT_MS ?? 10000);
  const maxRetries = Math.max(0, Math.min(3, Number(options.maxRetries ?? process.env.TTS_MAX_RETRIES ?? 1)));
  const cache =
    options.cache ||
    createTtsCache({
      maxEntries: Number(process.env.TTS_CACHE_MAX_ENTRIES || 200),
      ttlMs: Number(process.env.TTS_CACHE_TTL_MS || 3600000),
    });

  const defaultAppCharLimit = Number(options.defaultAppCharLimit ?? process.env.TTS_DEFAULT_APP_CHAR_LIMIT ?? 1000000);
  const appCharLimits = {
    ...parseAppCharLimits(process.env.TTS_APP_CHAR_LIMITS_JSON),
    ...(options.appCharLimits || {}),
  };

  // Per-application usage metering: { appId -> { characters, requests, cacheHits, providers: { ... } } }
  const appUsage = new Map();

  function getAppUsage(appId = 'default') {
    if (!appUsage.has(appId)) {
      appUsage.set(appId, {
        characters: 0,
        requests: 0,
        cacheHits: 0,
        providers: {},
      });
    }
    return appUsage.get(appId);
  }

  function assertWithinAppQuota(appId, charCount) {
    const limit = appCharLimits[appId] ?? defaultAppCharLimit;
    if (typeof limit === 'number' && limit > 0) {
      const current = getAppUsage(appId);
      if (current.characters + charCount > limit) {
        throw new TtsProviderError(
          429,
          'tts_quota_exceeded',
          `Application '${appId}' exceeded TTS character limit (${limit})`,
          { retryable: false },
        );
      }
    }
  }

  function recordAppUsage(appId, providerName, charCount, cached) {
    const entry = getAppUsage(appId);
    entry.requests += 1;
    if (cached) {
      entry.cacheHits += 1;
      return;
    }
    entry.characters += charCount;
    entry.providers[providerName] = (entry.providers[providerName] || 0) + charCount;
  }

  function resolveCandidateProviders(request = {}) {
    const primary = request.provider || request.agentTtsProvider || defaultProvider;
    if (request.sampleRateHertz===8000 && request.audioFormat==='wav') return providers.has('google') ? ['google'] : [];
    const candidates = [primary];
    for (const fb of fallbackOrder) {
      if (!candidates.includes(fb)) {
        candidates.push(fb);
      }
    }
    return candidates.filter((name) => providers.has(name));
  }

  async function executeWithRetry(provider, request) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await withTimeout(provider.synthesize(request), timeoutMs, provider.name);
      } catch (err) {
        lastErr = err;
        const retryable = err instanceof TtsProviderError ? err.retryable : true;
        if (!retryable || attempt >= maxRetries) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  async function synthesize(request) {
    const appId = request.appId || 'default';
    const orgId = request.orgId || 'null';
    const text = String(request.text || '');
    const charCount = text.length;
    const languageCode = request.languageCode || process.env.TTS_DEFAULT_LANGUAGE || DEFAULT_LANGUAGE_CODE;
    const codec = request.audioFormat || DEFAULT_CODEC;

    const candidates = resolveCandidateProviders(request);
    if (candidates.length === 0) {
      throw new TtsProviderError(503, 'no_tts_provider', 'No configured TTS provider available');
    }

    const primaryName = candidates[0];
    if (request.cacheable) {
      const cacheKey = cache.buildKey({
        appId,
        orgId,
        provider: primaryName,
        modelTier: request.modelTier || 'default',
        languageCode,
        voiceId: request.voiceId || 'default',
        codec,
        text,
      });
      const hit = cache.get(cacheKey);
      if (hit) {
        recordAppUsage(appId, hit.provider, 0, true);
        return { ...hit, cached: true, latencyMs: 0 };
      }
    }

    assertWithinAppQuota(appId, charCount);

    let lastErr;
    for (const name of candidates) {
      const provider = providers.get(name);
      try {
        const result = await executeWithRetry(provider, { ...request, languageCode, audioFormat: codec });
        recordAppUsage(appId, provider.name, result.characterCount, false);

        if (request.cacheable) {
          const cacheKey = cache.buildKey({
            appId,
            orgId,
            provider: primaryName,
            modelTier: request.modelTier || 'default',
            languageCode,
            voiceId: request.voiceId || 'default',
            codec,
            text,
          });
          cache.set(cacheKey, result);
        }

        return result;
      } catch (err) {
        lastErr = err;
        // If partial audio was already delivered, never fall back or retry
        if (err instanceof TtsProviderError && err.partialAudioDelivered) {
          throw err;
        }
      }
    }

    throw lastErr;
  }

  async function* synthesizeStream(request) {
    const appId = request.appId || 'default';
    const text = String(request.text || '');
    assertWithinAppQuota(appId, text.length);

    const candidates = resolveCandidateProviders(request);
    if (candidates.length === 0) {
      throw new TtsProviderError(503, 'no_tts_provider', 'No configured TTS provider available');
    }

    let partialAudioDelivered = false;
    let lastErr;

    for (const name of candidates) {
      const provider = providers.get(name);
      if (typeof provider.synthesizeStream !== 'function') {
        continue;
      }

      try {
        for await (const chunk of provider.synthesizeStream(request)) {
          partialAudioDelivered = true;
          yield chunk;
        }
        recordAppUsage(appId, provider.name, text.length, false);
        return;
      } catch (err) {
        lastErr = err;
        // CRITICAL: Never fall back or retry once partial audio chunks were emitted to the caller
        if (partialAudioDelivered || (err instanceof TtsProviderError && err.partialAudioDelivered)) {
          throw new TtsProviderError(
            502,
            'tts_partial_stream_aborted',
            `Stream interrupted after partial audio delivery from '${provider.name}': ${err.message}`,
            { retryable: false, partialAudioDelivered: true, provider: provider.name },
          );
        }
      }
    }

    if (lastErr) throw lastErr;
    throw new TtsProviderError(501, 'streaming_unsupported', 'No candidate TTS provider supports streaming');
  }

  async function listVoices(providerName, filter) {
    if (providerName && providers.has(providerName)) {
      return providers.get(providerName).listVoices(filter);
    }
    const all = [];
    for (const provider of providers.values()) {
      const voices = await provider.listVoices(filter);
      all.push(...voices);
    }
    return all;
  }

  function getUsageReport(appId) {
    if (appId) {
      return { appId, ...getAppUsage(appId) };
    }
    const report = {};
    for (const [id, data] of appUsage.entries()) {
      report[id] = { ...data, providers: { ...data.providers } };
    }
    return report;
  }

  return {
    synthesize,
    synthesizeStream,
    listVoices,
    getUsageReport,
    cache,
    providers,
  };
}

module.exports = {
  createTtsService,
};

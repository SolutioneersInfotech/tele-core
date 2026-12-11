const crypto = require('node:crypto');

function createTtsCache({ maxEntries = 200, ttlMs = 3600000 } = {}) {
  const store = new Map();

  function buildKey({
    appId = 'default',
    orgId = 'null',
    provider,
    modelTier = 'default',
    languageCode = 'en-IN',
    voiceId = 'default',
    codec = 'mp3',
    text,
  }) {
    const raw = JSON.stringify([
      appId || 'default',
      orgId || 'null',
      provider,
      modelTier,
      languageCode,
      voiceId,
      codec,
      text,
    ]);
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  function get(key) {
    const entry = store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      store.delete(key);
      return null;
    }
    // Refresh LRU position
    store.delete(key);
    store.set(key, entry);
    return entry.value;
  }

  function set(key, value) {
    if (maxEntries <= 0) return;
    if (store.has(key)) {
      store.delete(key);
    } else if (store.size >= maxEntries) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined) {
        store.delete(oldestKey);
      }
    }
    store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  function size() {
    return store.size;
  }

  function clear() {
    store.clear();
  }

  return {
    buildKey,
    get,
    set,
    size,
    clear,
  };
}

module.exports = {
  createTtsCache,
};

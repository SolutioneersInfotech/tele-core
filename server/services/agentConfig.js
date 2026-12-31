const { AuthPolicyError } = require('../auth/authService');

const defaults = { personality: '', speakingStyle: '', variables: {}, knowledgeBase: [], extractionSchema: [], llmProvider: '' };
const fields = ['name', 'useCase', 'systemPrompt', 'greeting', 'language', 'ttsProvider',
  'voiceId', 'modelTier', 'objectives', 'maxTurns', 'status', ...Object.keys(defaults)];

function validate(body) {
  const invalid = field => { throw new AuthPolicyError(400, 'validation_error', 'Invalid agent field ' + field); };
  const patch = {};
  for (const key of fields) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    switch (key) {
      case 'knowledgeBase':
        if (!Array.isArray(value) || value.length > 10) invalid(key);
        patch[key] = value.map(source => {
          if (typeof source?.title !== 'string' || !source.title.trim() || source.title.length > 180 ||
              typeof source.text !== 'string' || !source.text.trim() || source.text.length > 16000) invalid(key);
          return { title: source.title.trim(), text: source.text.trim() };
        });
        continue;
      case 'extractionSchema':
        if (!Array.isArray(value) || value.length > 32) invalid(key);
        patch[key] = value.map(field => {
          if (typeof field?.key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(field.key) ||
              field.key in Object.prototype || field.key === 'prototype') invalid(key);
          const type = ['string', 'number', 'boolean', 'date', 'enum'].includes(field.type) ? field.type : 'string';
          return {
            key: field.key,
            label: typeof field.label === 'string' && field.label.trim() ? field.label.trim().slice(0, 80) : field.key,
            type,
            description: typeof field.description === 'string' ? field.description.trim().slice(0, 256) : '',
            required: Boolean(field.required),
          };
        });
        continue;
      case 'variables':
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 32) invalid(key);
        for (const [name, text] of Object.entries(value)) {
          if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name) || name in Object.prototype ||
              name === 'prototype' || typeof text !== 'string' || text.length > 256) invalid(key);
        }
        break;
      case 'objectives':
        if (!Array.isArray(value) || value.length > 32 || value.some(s => typeof s !== 'string' || s.length > 512)) invalid(key);
        break;
      case 'maxTurns':
        if (!Number.isInteger(value) || value < 1 || value > 100) invalid(key);
        break;
      default: {
        if (value === null && ['voiceId', 'modelTier'].includes(key)) break;
        const limit = { systemPrompt: 12000, greeting: 2000, personality: 500, speakingStyle: 500 }[key] || 256;
        if (typeof value !== 'string' || value.length > limit) invalid(key);
        if (['name', 'systemPrompt', 'language'].includes(key) && !value.trim()) invalid(key);
        const options = {
          llmProvider: ['', 'gemini', 'openai', 'compatible'],
          ttsProvider: ['google', 'sarvam', 'elevenlabs'],
          status: ['active', 'archived'],
          useCase: ['lead_qualification', 'appointment_reminder', 'customer_followup', 'custom'],
        };
        if (options[key] && !options[key].includes(value)) invalid(key);
      }
    }
    patch[key] = value;
  }
  if (Buffer.byteLength(JSON.stringify(patch)) > 64000) invalid('configuration (64 KB maximum)');
  return patch;
}

function snapshot(agent) {
  const result = { ...defaults, version: agent.version, updatedAt: agent.updatedAt };
  for (const key of fields) if (agent[key] !== undefined) result[key] = agent[key];
  return result;
}

function conflict() {
  throw new AuthPolicyError(409, 'version_conflict', 'Agent changed. Reload the latest version before saving.');
}

module.exports = { validate, snapshot, conflict };

const test = require('node:test');
const assert = require('node:assert/strict');

const LIVE_ENABLED = process.env.LIVE_ACCEPTANCE_ENABLED === 'true';

test(
  'Live Twilio & Speech acceptance check (gated by LIVE_ACCEPTANCE_ENABLED=true)',
  { skip: !LIVE_ENABLED },
  async () => {
    assert.ok(process.env.TWILIO_ACCOUNT_SID, 'TWILIO_ACCOUNT_SID required for live acceptance');
    assert.ok(process.env.TWILIO_AUTH_TOKEN, 'TWILIO_AUTH_TOKEN required for live acceptance');
    assert.ok(process.env.TWILIO_PHONE_NUMBER, 'TWILIO_PHONE_NUMBER required for live acceptance');
    assert.ok(process.env.LIVE_TEST_TO_NUMBER, 'LIVE_TEST_TO_NUMBER required for live acceptance');
  },
);

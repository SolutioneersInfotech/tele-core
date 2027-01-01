#!/usr/bin/env node
/**
 * TC-14B Gated Live Telephony Acceptance Script.
 * Safety: Never places a live call unless CONFIRM_LIVE_TELEPHONY_CALL === 'YES'
 * and explicit credentials/IDs are provided.
 */
async function main() {
  const baseUrl = (process.env.TELECORE_BASE_URL || 'https://telecore.solutioneers.in').replace(/\/+$/, '');
  const token = process.env.TELECORE_ACCESS_TOKEN || '';
  const agentId = process.env.LIVE_TEST_AGENT_ID || '';
  const contactId = process.env.LIVE_TEST_CONTACT_ID || '';
  const confirmed = process.env.CONFIRM_LIVE_TELEPHONY_CALL === 'YES';

  const readyRes = await fetch(`${baseUrl}/api/v1/ready`);
  const readyJson = await readyRes.json().catch(() => null);
  console.log('[1/3] Readiness check:', readyRes.status, readyJson?.ready, readyJson?.checks);

  if (!confirmed) {
    console.log('[DRY-CHECK] CONFIRM_LIVE_TELEPHONY_CALL is not "YES". Exiting safely without placing any phone call.');
    process.exit(0);
  }

  if (!token || !agentId || !contactId) {
    console.error('[ERROR] TELECORE_ACCESS_TOKEN, LIVE_TEST_AGENT_ID, and LIVE_TEST_CONTACT_ID are required for live acceptance.');
    process.exit(1);
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': `live-accept-${Date.now()}`,
  };

  console.log('[2/3] Initiating single permitted test call...');
  const callRes = await fetch(`${baseUrl}/api/v1/calls/test`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ agentId, contactId }),
  });
  const callJson = await callRes.json().catch(() => null);
  console.log('[3/3] Call response:', callRes.status, callJson);
  process.exit(callRes.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

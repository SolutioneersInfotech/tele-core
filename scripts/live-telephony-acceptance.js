#!/usr/bin/env node
/**
 * TC-14B / TC-15-R1 Gated Live Telephony Acceptance Runner.
 *
 * Safety invariants:
 * - Default mode is dry-check: zero outbound calls unless confirm === 'YES'.
 * - Aborts BEFORE dialing if readiness, auth, agent, contact consent/opt-out,
 *   or carrier connection checks fail.
 * - Never automatically redials an uncertain or timed-out call attempt.
 * - Redacts phone numbers, emails, and credentials from output.
 * - A 201 HTTP initiation response alone NEVER counts as successful acceptance.
 */
const crypto = require('node:crypto');

const TERMINAL_FAILED_STATUSES = new Set(['failed', 'busy', 'no-answer', 'canceled']);
const TERMINAL_SUCCESS_STATUSES = new Set(['completed', 'ended']);

function maskPhone(phone) {
  if (!phone) return null;
  const s = String(phone).trim();
  if (s.length <= 4) return '••••';
  return `••••${s.slice(-4)}`;
}

function redactForLog(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redactForLog);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/(token|secret|password|authorization|apikey|api_key)/i.test(k)) {
      out[k] = '[REDACTED]';
    } else if (/(phone|toNumber|fromNumber)/i.test(k) && typeof v === 'string') {
      out[k] = maskPhone(v);
    } else if (/email/i.test(k) && typeof v === 'string') {
      out[k] = '[REDACTED_EMAIL]';
    } else if (v && typeof v === 'object') {
      out[k] = redactForLog(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function fetchJson(fetchImpl, url, opts = {}) {
  const res = await fetchImpl(url, opts);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json };
}

async function runLiveTelephonyAcceptance(options = {}) {
  const baseUrl = String(options.baseUrl || process.env.TELECORE_BASE_URL || 'https://telecore.solutioneers.in').replace(/\/+$/, '');
  const token = options.token ?? process.env.TELECORE_ACCESS_TOKEN ?? '';
  const agentId = options.agentId ?? process.env.LIVE_TEST_AGENT_ID ?? '';
  const contactId = options.contactId ?? process.env.LIVE_TEST_CONTACT_ID ?? '';
  const confirm = options.confirm ?? process.env.CONFIRM_LIVE_TELEPHONY_CALL ?? '';
  const providerRef = options.providerRef ?? process.env.LIVE_TEST_PROVIDER_REF ?? undefined;
  const timeoutMs = Number(options.timeoutMs ?? process.env.LIVE_TEST_TIMEOUT_MS ?? 120000);
  const pollIntervalMs = Number(options.pollIntervalMs ?? process.env.LIVE_TEST_POLL_MS ?? 3000);
  const requireTwoWayConversation = options.requireTwoWayConversation !== false;
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  const report = {
    ok: false,
    mode: confirm === 'YES' ? 'live_acceptance' : 'dry_check',
    outcome: 'inconclusive',
    dialed: false,
    dialAttempts: 0,
    voiceSessionId: null,
    lifecycleEvents: [],
    terminalStatus: null,
    connectedDurationSeconds: 0,
    twoWayConversationVerified: false,
    transcriptTurnsCount: 0,
    intelligenceAvailable: false,
    carrierCost: null,
    failureReason: null,
    checks: {},
  };

  // 1. Platform readiness check
  const ready = await fetchJson(fetchImpl, `${baseUrl}/api/v1/ready`);
  report.checks.ready = { status: ready.status, ready: Boolean(ready.json?.ready) };
  if (!ready.ok || !ready.json?.ready) {
    report.outcome = 'failed';
    report.failureReason = 'Backend readiness check failed (/api/v1/ready). Aborted before dialing.';
    return report;
  }

  // Default dry-check exits safely with zero outbound calls
  if (confirm !== 'YES') {
    report.ok = true;
    report.outcome = 'dry_check';
    report.failureReason = null;
    return report;
  }

  // 2. Validate required parameters
  if (!token || !agentId || !contactId) {
    report.outcome = 'failed';
    report.failureReason = 'Missing TELECORE_ACCESS_TOKEN, LIVE_TEST_AGENT_ID, or LIVE_TEST_CONTACT_ID. Aborted before dialing.';
    return report;
  }

  const authHeaders = { Authorization: `Bearer ${token}` };

  // 3. Verify authentication
  const me = await fetchJson(fetchImpl, `${baseUrl}/api/v1/me`, { headers: authHeaders });
  report.checks.auth = { status: me.status, ok: me.ok };
  if (!me.ok) {
    report.outcome = 'failed';
    report.failureReason = 'Authentication check failed (/api/v1/me). Aborted before dialing.';
    return report;
  }

  // 4. Verify agent exists & is authorized
  const agent = await fetchJson(fetchImpl, `${baseUrl}/api/v1/agents/${encodeURIComponent(agentId)}`, { headers: authHeaders });
  report.checks.agent = { status: agent.status, ok: agent.ok };
  if (!agent.ok) {
    report.outcome = 'failed';
    report.failureReason = 'Target AI agent not found or unauthorized. Aborted before dialing.';
    return report;
  }

  // 5. Verify contact exists, consent granted, and not opted out
  const contact = await fetchJson(fetchImpl, `${baseUrl}/api/v1/contacts/${encodeURIComponent(contactId)}`, { headers: authHeaders });
  const consentOk = Boolean(contact.ok && contact.json?.consentStatus === 'granted' && contact.json?.optedOut !== true);
  report.checks.contact = {
    status: contact.status,
    consentOk,
    maskedPhone: maskPhone(contact.json?.phone),
  };
  if (!consentOk) {
    report.outcome = 'failed';
    report.failureReason = 'Contact missing explicit consentStatus="granted" or is opted out. Aborted before dialing.';
    return report;
  }

  // 6. Verify authorized carrier connection via POST /api/v1/telephony/status
  const tel = await fetchJson(fetchImpl, `${baseUrl}/api/v1/telephony/status`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(providerRef ? { ref: providerRef } : {}),
  });
  const carrierReady = Boolean(tel.ok && tel.json?.configured);
  report.checks.telephony = {
    status: tel.status,
    configured: Boolean(tel.json?.configured),
    provider: tel.json?.provider || null,
  };
  if (!carrierReady) {
    report.outcome = 'failed';
    report.failureReason = 'No authorized telephony carrier connection configured. Aborted before dialing.';
    return report;
  }

  // 7. Single idempotent call initiation — NEVER automatically retried
  report.dialAttempts = 1;
  const initRes = await fetchJson(fetchImpl, `${baseUrl}/api/v1/calls/test`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
      'Idempotency-Key': `live-accept-${crypto.randomUUID()}`,
    },
    body: JSON.stringify({ agentId, contactId, ...(providerRef ? { providerRef } : {}) }),
  });

  if (!initRes.ok || !initRes.json?.voiceSessionId) {
    report.outcome = 'failed';
    report.failureReason = `Call initiation rejected (HTTP ${initRes.status}): ${initRes.json?.code || 'unknown_error'}`;
    return report;
  }

  report.dialed = true;
  report.voiceSessionId = initRes.json.voiceSessionId;
  const initialStatus = String(initRes.json.callStatus || 'initiated').toLowerCase();
  report.lifecycleEvents.push(initialStatus);

  // 8. Bounded polling of session lifecycle (zero automatic redial on timeout)
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let latestSession = initRes.json;

  while (true) {
    const remainingMs = deadline - Date.now();
    let sessRes = { ok: false, status: 0, json: null };
    try {
      sessRes = await fetchJson(
        fetchImpl,
        `${baseUrl}/api/v1/sessions/${encodeURIComponent(report.voiceSessionId)}`,
        {
          headers: authHeaders,
          ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? { signal: AbortSignal.timeout(Math.max(500, remainingMs)) }
            : {}),
        },
      );
    } catch {
      // Request timed out or aborted — handled by deadline check below without redialing
    }
    if (sessRes.ok && sessRes.json) {
      latestSession = sessRes.json;
      const st = String(latestSession.callStatus || latestSession.status || '').toLowerCase();
      if (st && report.lifecycleEvents[report.lifecycleEvents.length - 1] !== st) {
        report.lifecycleEvents.push(st);
      }
      if (
        TERMINAL_SUCCESS_STATUSES.has(st) ||
        TERMINAL_FAILED_STATUSES.has(st) ||
        latestSession.status === 'ended'
      ) {
        report.terminalStatus = st || 'ended';
        break;
      }
    }
    const leftAfter = deadline - Date.now();
    if (leftAfter <= 0) {
      report.terminalStatus = 'timeout';
      report.outcome = 'inconclusive';
      report.failureReason = `Timed out after ${timeoutMs}ms waiting for terminal carrier status (no automatic redial performed).`;
      return report;
    }
    await sleep(Math.min(pollIntervalMs, leftAfter));
  }

  report.connectedDurationSeconds = Number(latestSession.durationSeconds || 0);
  report.carrierCost = latestSession.carrierCost || null;

  // 9. Retrieve transcript & intelligence evidence
  const trRes = await fetchJson(
    fetchImpl,
    `${baseUrl}/api/v1/sessions/${encodeURIComponent(report.voiceSessionId)}/transcript`,
    { headers: authHeaders },
  );
  const turns = Array.isArray(trRes.json?.turns) ? trRes.json.turns : [];
  report.transcriptTurnsCount = turns.length;
  const hasAssistant = turns.some((t) => t.role === 'assistant');
  const hasUser = turns.some((t) => t.role === 'user');
  report.twoWayConversationVerified = hasAssistant && hasUser;

  const intelRes = await fetchJson(
    fetchImpl,
    `${baseUrl}/api/v1/sessions/${encodeURIComponent(report.voiceSessionId)}/intelligence`,
    { headers: authHeaders },
  );
  report.intelligenceAvailable = Boolean(intelRes.ok && intelRes.json && (intelRes.json.summary || intelRes.json.disposition));

  // 10. Classify final outcome & enforce strict evidence requirements
  if (TERMINAL_FAILED_STATUSES.has(report.terminalStatus)) {
    report.outcome = 'failed';
    report.failureReason = `Carrier reported terminal failure status: ${report.terminalStatus}`;
    return report;
  }

  if (report.connectedDurationSeconds <= 0) {
    report.outcome = 'inconclusive';
    report.failureReason = 'Terminal status reached without positive connected duration (durationSeconds <= 0).';
    return report;
  }

  if (requireTwoWayConversation && !report.twoWayConversationVerified) {
    report.outcome = 'inconclusive';
    report.failureReason = 'Call completed but two-way conversation transcript evidence (assistant + user turns) is missing.';
    return report;
  }

  report.ok = true;
  report.outcome = 'completed';
  return report;
}

if (require.main === module) {
  runLiveTelephonyAcceptance()
    .then((report) => {
      console.log(JSON.stringify(redactForLog(report), null, 2));
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(JSON.stringify({ ok: false, outcome: 'failed', error: err?.message || 'Unexpected error' }));
      process.exit(1);
    });
}

module.exports = {
  runLiveTelephonyAcceptance,
  redactForLog,
  maskPhone,
};

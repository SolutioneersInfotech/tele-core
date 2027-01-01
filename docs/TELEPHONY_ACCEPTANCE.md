# TeleAI Real Telephony Acceptance Preparation & Gated Runbook (TC-14B)

> **Safety Policy:** Never run live telephony acceptance automatically in CI or without explicitly supplied credentials, a consented E.164 destination owned by the tester, and explicit `CONFIRM_LIVE_TELEPHONY_CALL=YES`.

## 1. Provider Capability & Audit Summary

| Capability | Twilio | Plivo | Exotel |
|---|---|---|---|
| Outbound AI Calling | Full (`POST /Calls.json`) | Full (`POST /Call/`) | Hosted-flow (`Calls/connect.json`) |
| Inbound AI Calling | Full (TwiML `<Gather>`) | Full (Plivo XML `<GetInput>`) | **Not exposed on TeleAI** (configure in Exotel App Bazaar) |
| Dynamic DTMF & Speech IVR | Supported | Supported | **Not supported** (configure in Exotel App Bazaar) |
| Live Human Transfer & Fallback | Supported (`<Dial>` + `fallbackAction`) | Supported (`<Dial>` + `fallbackAction`) | **Not supported** dynamically |
| Webhook Signature Verification | `X-Twilio-Signature` (HMAC-SHA1) | `X-Plivo-Signature-V3` + MongoDB nonce claim | Account-bound outbound `/api/carriers/exotel/:id/end` & Exotel API reconciliation |
| Cost Reconciliation | `GET /Calls/:sid.json` (`price`, `price_unit`) | `GET /Call/:uuid/` (`total_amount`, `currency`) | `GET /Calls/:sid.json` (`Price`, `Currency`) |
| Duplicate Submission Guard | `Idempotency-Key` + `ambiguous_provider` reconciliation | `Idempotency-Key` + `ambiguous_provider` reconciliation | `Idempotency-Key` + `ambiguous_provider` reconciliation |

## 2. Pre-Call Verification Checklist (Zero Calls Placed)
1. Confirm `GET https://telecore.solutioneers.in/api/v1/ready` returns `ready: true` and `mongodb: connected`.
2. Connect your carrier credentials via **Test & Outbound Call → Telephony Setup** (`POST /api/v1/telephony/connect`) — credentials are verified against the carrier read API without dialing.
3. Confirm the target contact has `consentStatus: "granted"` and `optedOut: false`.
4. Confirm inbound webhook URLs match `GET /api/v1/telephony/providers-guide` over HTTPS.

## 3. Gated Live Telephony Acceptance Command
Only run manually when an authorized carrier account and a consented test phone number are ready:

```bash
CONFIRM_LIVE_TELEPHONY_CALL=YES \
TELECORE_BASE_URL=https://telecore.solutioneers.in \
TELECORE_ACCESS_TOKEN="<user-oidc-jwt>" \
LIVE_TEST_AGENT_ID="<agentId>" \
LIVE_TEST_CONTACT_ID="<consentedContactId>" \
node scripts/live-telephony-acceptance.js
```

Without `CONFIRM_LIVE_TELEPHONY_CALL=YES`, the script exits safely in dry-check mode without placing any phone call.

### Acceptance Pass Criteria (TC-15-R1)
A `201` HTTP initiation response alone **never** counts as acceptance. The runner verifies:
1. Pre-dial checks: `/api/v1/ready`, `/api/v1/me`, agent lookup, contact `consentStatus === "granted"` and `optedOut !== true`, and authorized carrier connection.
2. Single idempotent dial (`dialAttempts === 1`, zero automatic redials on timeout or uncertain status).
3. Bounded polling of `/api/v1/sessions/:voiceSessionId` through carrier lifecycle transitions (`initiated` → `ringing` → `completed`).
4. Positive connected duration (`durationSeconds > 0`), two-way transcript evidence (`assistant` + `user` turns), and optional intelligence + carrier cost reporting with PII/credential redaction.

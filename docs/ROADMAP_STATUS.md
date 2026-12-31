# Tele-Core Roadmap & Implementation Status (TC-01 — TC-06)

- **Backend Production URL:** `https://telecore.solutioneers.in` (Northflank, Node.js 26 LTS)
- **Frontend Production URL:** `https://teleai.solutioneers.in` (Cloudflare Pages)
- **Auth Service:** `https://auth.solutioneers.in` (SecureFlow by Solutioneers; audience `https://api.tele-core.solutioneers.internal`, client `tele-core-web`)
- **Database:** MongoDB (durable, additive collections; fail-closed in `NODE_ENV=production`)

## Milestone Status Matrix

| Milestone | Scope | Backend | Frontend | Live Carrier Verified |
|---|---|---|---|---|
| **TC-01** | Telephony providers (Twilio, Plivo, Exotel), AES-256-GCM credential vault, account switching, diagnostics & carrier costs | Implemented & Merged | Implemented & Merged | Pending live carrier credentials |
| **TC-02** | Multi-provider conversation engine, memory, extraction, sentiment, summaries & interruption handling | Implemented & Merged | Implemented & Merged | Browser-verified; phone pending live carrier |
| **TC-03** | Agent builder, knowledge imports (PDF/HTML/text), personality, voice selection, dynamic variables, playground & version history | Implemented & Merged | Implemented & Merged | Verified in CI/E2E |
| **TC-04** | Outbound campaign management, CSV/XLSX import, durable MongoDB worker queue, leases/heartbeats, retries, ambiguous reconciliation, suppression list, dry-run mode | Implemented & Merged | Implemented & Merging | Dry-run & mocked carrier verified; live dial pending carrier |
| **TC-05** | Post-call intelligence (reusing TC-02 rolling analysis), per-agent extraction schemas, structured dispositions, immediate opt-out suppression, multi-currency analytics, Leads & Follow-ups UI | Implemented & Merged | Implementing / PR | Verified with mocked sessions |
| **TC-06** | Versioned OpenAPI 3.1 contract, tenant-scoped Developer API keys (hashed, scoped, rate-limited, rotatable), SSRF-protected signed outbound webhooks with durable outbox & replay, Developer & Integrations UI | Implementing / PR | Implementing / PR | Verified with synthetic deliveries |

## New Environment Variables

| Variable | Location | Default | Purpose |
|---|---|---|---|
| `CAMPAIGN_WORKER_ENABLED` | Backend (Northflank) | `true` | Enables background campaign scheduler/worker independent of browser sessions |
| `CAMPAIGN_WORKER_POLL_MS` | Backend (Northflank) | `5000` | Campaign worker polling interval in milliseconds |
| `CAMPAIGN_LEASE_MS` | Backend (Northflank) | `90000` | Expiring lease duration for atomic recipient claims |
| `WEBHOOK_WORKER_ENABLED` | Backend (Northflank) | `true` | Enables background outbound webhook delivery outbox worker |
| `TELECORE_WEBHOOK_SECRET_KEY` | Backend (Northflank) | Optional (HKDF from `TELECORE_STREAM_SIGNING_SECRET`) | Dedicated 32+ byte secret for encrypting webhook signing secrets at rest |

## Database Changes & Rollback

All schema changes in TC-04, TC-05, and TC-06 are **strictly additive and backward-compatible**:
- `voice_sessions`: added optional indexed fields `campaignId`, `recipientId`.
- `agents`: added optional `extractionSchema` array.
- New collections (auto-indexed by Mongoose on connect):
  - `campaigns`, `campaign_recipients` (unique `(campaignId, phone)`), `campaign_attempts`, `suppression_entries` (unique `(appId, orgId, phone)`)
  - `call_intelligence` (unique `voiceSessionId`), `leads` (unique `(appId, orgId, phone)`)
  - `api_keys` (unique `keyHash`), `webhook_endpoints`, `webhook_deliveries`
- **Rollback:** Deploying a previous commit safely ignores the new collections and optional fields without data loss or schema conflicts.

## External Acceptance Requirements (Blocked Only by Live Carrier Account)
1. Connect a verified Twilio, Plivo, or Exotel account in `/start-call-campaign` (saved in `database` mode).
2. Run a live single test call (`POST /api/v1/calls/test`) and confirm two-way audio, webhook signature verification, actual carrier cost capture, and post-call intelligence generation.
3. Run a 2-recipient campaign (1 consented, 1 suppressed/opted-out) to verify live dialing + pre-dial suppression enforcement.
4. Register an HTTPS webhook receiver and confirm `call.initiated`, `call.completed`, `analysis.completed`, and `campaign.completed` HMAC-SHA256 signature verification.

## Known Limitations
- API key rate limiting currently uses per-instance in-memory sliding windows (sufficient for single-replica Northflank MVP; migrate to MongoDB TTL counters if horizontally scaling >1 replica).
- Call recordings remain intentionally disabled (`501 recording_disabled`) until private object storage and recording-specific consent workflows are implemented.

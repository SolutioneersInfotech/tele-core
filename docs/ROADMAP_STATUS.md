# Tele-Core Roadmap & Implementation Status (TC-01 — TC-09)

- **Backend Production URL:** `https://telecore.solutioneers.in` (Northflank, Node.js 26 LTS)
- **Frontend Production URL:** `https://teleai.solutioneers.in` (Cloudflare Pages)
- **Auth Service:** `https://auth.solutioneers.in` (SecureFlow by Solutioneers; audience `https://api.tele-core.solutioneers.internal`, client `tele-core-web`)
- **Database:** MongoDB (durable, additive collections; fail-closed in `NODE_ENV=production`)

## Milestone Status Matrix

| Milestone | Scope | Implemented | Merged | Deployed | Mock-Verified | Live-Verified |
|---|---|---|---|---|---|---|
| **TC-01** | Telephony providers (Twilio, Plivo, Exotel), AES-256-GCM vault, diagnostics, carrier costs | Yes | Yes | Yes | Yes | Pending carrier account |
| **TC-02** | Multi-provider conversation engine, memory, extraction, sentiment, summaries, interruption | Yes | Yes | Yes | Yes | Browser-verified; phone pending carrier |
| **TC-03** | Agent builder, knowledge imports, personality, voices, variables, playground, revisions | Yes | Yes | Yes | Yes | Yes (CI/E2E) |
| **TC-04** | Outbound campaigns, CSV/XLSX import, durable MongoDB queue, leases/heartbeats, retries, ambiguous reconciliation, suppression list, dry-run | Yes | Yes | Yes | Yes | Dry-run verified; live dial pending carrier |
| **TC-05** | Post-call intelligence (reusing TC-02 rolling analysis), per-agent extraction schemas, dispositions, immediate opt-out suppression, multi-currency analytics, Leads & Follow-ups UI | Yes | Yes | Yes | Yes | Mock sessions verified |
| **TC-06** | OpenAPI 3.1 contract, tenant Developer API keys (SHA-256 hashed, scoped, rotatable, revocable), SSRF-protected HMAC-SHA256 signed outbound webhooks, Developer & Integrations UI | Yes | Yes | Yes | Yes | Synthetic deliveries & live OpenAPI verified |
| **TC-06-R1** | Review closure on PRs #15–#17 & #8–#10, API key privilege preservation, distributed MongoDB TTL rate limits, DNS-pinned webhook sockets, atomic delivery/campaign concurrency, Dependabot patch PR #7, obsolete Pages workflow removal | Yes | Yes | Yes | Yes | Verified in CI & Northflank |
| **TC-07** | Inbound AI calling, provider capability matrix (Twilio/Plivo full, Exotel hosted-flow), IVR DTMF/speech builder, loop-protected human transfer, deterministic inbound simulator | Yes | Yes | Yes | Yes | Simulator verified; live PSTN pending carrier |
| **TC-08** | Consent-gated call recordings (disabled by default), S3/R2 private encrypted storage (AWS SigV4 + AES-256-GCM), 120s signed playback/download URLs, audit trail, retention worker, audio player & admin settings | Yes | Yes | Yes | Yes | Mock encrypted storage verified; R2/S3 credentials pending |
| **TC-09** | Draft subscription plans (Free/Sandbox through Enterprise), immutable idempotent usage ledger, BYOK vs Managed commercial models, Razorpay test-mode checkout & raw-body HMAC webhook verification, integer minor-unit invoices, Billing & Usage UI | Yes | Yes | Yes | Yes | Test/mock verified; live Razorpay disabled |
| **TC-09-R1** | PR #19 inbound hardening: IVR option tenant authorization, Plivo V3 signature + nonce replay protection, full Plivo IVR/turn/transfer implementation, live Twilio/Plivo human handoff rules, transfer failure fallbackAction + verified callback persistence, socket.io 4.8.4 patch | Yes | Merging | Pending | Yes | Mock/regression verified |

## Environment Variables (TC-04 — TC-09)

| Variable | Location | Default | Purpose |
|---|---|---|---|
| `CAMPAIGN_WORKER_ENABLED` | Northflank | `true` | Enables durable background campaign scheduler/worker |
| `CAMPAIGN_WORKER_POLL_MS` | Northflank | `5000` | Campaign worker poll interval (ms) |
| `CAMPAIGN_LEASE_MS` | Northflank | `90000` | Atomic recipient lease duration (ms) |
| `WEBHOOK_WORKER_ENABLED` | Northflank | `true` | Enables durable outbound webhook outbox worker |
| `TELECORE_WEBHOOK_SECRET_KEY` | Northflank | HKDF fallback | Dedicated 32+ byte secret for encrypting webhook secrets at rest |
| `RECORDING_RETENTION_WORKER_ENABLED` | Northflank | `true` | Enables periodic expired recording cleanup |
| `RECORDING_STORAGE_PROVIDER` | Northflank | `none` | `r2` or `s3` for private encrypted recordings |
| `RECORDING_S3_BUCKET`, `RECORDING_S3_REGION`, `RECORDING_S3_ENDPOINT`, `RECORDING_S3_ACCESS_KEY_ID`, `RECORDING_S3_SECRET_ACCESS_KEY` | Northflank | Unset | Backend-only S3/R2 private bucket credentials |
| `RECORDING_ENCRYPTION_KEY` | Northflank | HKDF fallback | Dedicated 32+ byte key for AES-256-GCM recording encryption |
| `RAZORPAY_KEY_ID` | Northflank | Unset | Test-mode key (`rzp_test_*`); live keys blocked |
| `RAZORPAY_KEY_SECRET` | Northflank | Unset | Test-mode checkout payment signature verification secret |
| `RAZORPAY_WEBHOOK_SECRET` | Northflank | Unset | Raw-body `X-Razorpay-Signature` HMAC verification secret |

## Database Collections & Additive Migrations

All schema additions are strictly additive and backward-compatible (Mongoose creates indexes automatically on connect; rollback safely ignores new collections/fields):
- `campaigns`, `campaign_recipients` (`(campaignId, phone)` unique), `campaign_attempts`, `suppression_entries` (`(appId, orgId, phone)` unique)
- `call_intelligence` (`voiceSessionId` unique), `leads` (`(appId, orgId, phone)` unique)
- `api_keys` (`keyHash` unique), `rate_limit_windows` (`windowKey` unique, TTL `expiresAt`), `webhook_endpoints`, `webhook_deliveries`
- `inbound_numbers` (`phoneNumber` unique)
- `recording_settings` (`scopeKey` unique), `call_recordings` (`voiceSessionId` unique)
- `subscriptions` (`scopeKey` unique), `usage_ledger` (`idempotencyKey` unique), `invoices` (`invoiceNumber` unique), `billing_webhook_events` (`eventId` unique)

## External Account & Credential Requirements
1. **Live Telephony Carrier (Twilio / Plivo / Exotel)** — required for real PSTN outbound/inbound calling and live carrier cost callbacks.
2. **Private Object Storage (Cloudflare R2 or AWS S3)** — required for live recording persistence outside isolated mock tests.
3. **Razorpay Test / Live Account Credentials** — required for live Razorpay checkout and webhook delivery (only `rzp_test_*` permitted until commercial pricing is approved).

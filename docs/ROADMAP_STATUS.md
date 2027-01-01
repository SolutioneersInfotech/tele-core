# Tele-Core Roadmap & Implementation Status (TC-01 — TC-15A)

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
| **TC-09-R1** | PR #19 inbound hardening: IVR option tenant auth, Plivo V3 HMAC + nonce replay protection, full Plivo IVR/turn/transfer/fallback, live Twilio/Plivo handoff, verified callback persistence, socket.io 4.8.4 patch | Yes | Yes | Yes | Yes | Regression & CI verified |
| **TC-10** | CRM & communication integration framework (HubSpot, Zoho CRM, Google Sheets, SSRF-checked Generic REST, Email SMTP, WhatsApp Business Cloud), channel-specific consent, persistent MongoDB workflow automation engine (triggers, conditions, actions, dry-run, approval gates, circular-trigger guard, dead-letter), Integration Catalog & Automations UI | Yes | Yes | Yes | Yes | Sandbox/mock verified; live CRM/WA creds pending |
| **TC-11** | Multi-user organizations, 8 RBAC roles across 16 domains, hashed invitations with expiry/revocation, last-owner protection, ownership transfer, teams, append-only redacted governance audit logs, Organization & Team UI | Yes | Yes | Yes | Yes | RBAC & CI verified |
| **TC-12** | Graceful shutdown, circuit breakers, orphaned session recovery, structured JSON logs with correlation IDs, security headers, admin-only System Health diagnostics & UI, route-level lazy loading, customer data export & confirmation-gated deletion, operational runbooks (`docs/RUNBOOKS.md`), isolated performance benchmarks | Yes | Yes | Yes | Yes | Isolated perf, CI & live health headers verified |
| **TC-13A** | Commercial landing page, interactive simulated AI call demo with audio controls, 8 dedicated industry solution pages, transparent BYOK/Managed draft pricing, `sitemap.xml`, `robots.txt`, Open Graph & JSON-LD SEO | Yes | Yes | Yes | Yes | Live Cloudflare Pages & Playwright E2E verified |
| **TC-13B** | Persistent 10-step guided onboarding (`onboarding_states`), autosave/skip/dismiss/reopen, 8 editable industry agent templates, cost disclosures, persistent dashboard prerequisite checklist | Yes | Yes | Yes | Yes | Mock/E2E verified |
| **TC-13C** | Product-wide UX & functional audit: quick-action dashboard shortcuts, consistent status/loading/empty states, mobile table overflow protection, reusable formatting & confirmation guards | Yes | Yes | Yes | Yes | Build & Playwright E2E verified |
| **TC-14A** | 17-check Administrator Readiness Center (`ready`/`configuration_required`/`verification_pending`/`degraded`/`failed`/`disabled`) + 20-scenario isolated E2E acceptance suite (`test/acceptance-e2e.test.js`) | Yes | Yes | Yes | Yes | 20/20 isolated E2E scenarios passing |
| **TC-14B** | Twilio/Plivo/Exotel comparison & copyable webhook guide (`/api/v1/telephony/providers-guide`), enhanced Phone Call workflow, gated live telephony acceptance script (`scripts/live-telephony-acceptance.js`) & runbook (`docs/TELEPHONY_ACCEPTANCE.md`) | Yes | Yes | Yes | Yes | Dry-check & mock verified; live PSTN gated |
| **TC-15A** | Controlled beta administration (non-restrictive default, invite codes, waitlist, org limits), privacy-safe in-app feedback & admin triage dashboard, zero-dependency product funnel analytics, `docs/COMMERCIAL_READINESS.md` | Yes | Merging | Deploying | Yes | Unit/API & CI verified |

## Database Collections & Additive Migrations
All schema additions are strictly additive and backward-compatible (Mongoose creates indexes automatically on connect):
- **TC-04:** `campaigns`, `campaign_recipients` (`(campaignId, phone)` unique), `campaign_attempts`, `suppression_entries` (`(appId, orgId, phone)` unique)
- **TC-05:** `call_intelligence` (`voiceSessionId` unique), `leads` (`(appId, orgId, phone)` unique)
- **TC-06/R1:** `api_keys` (`keyHash` unique), `rate_limit_windows` (`windowKey` unique, TTL `expiresAt`), `webhook_endpoints`, `webhook_deliveries`
- **TC-07:** `inbound_numbers` (`phoneNumber` unique)
- **TC-08:** `recording_settings` (`scopeKey` unique), `call_recordings` (`voiceSessionId` unique)
- **TC-09:** `subscriptions` (`scopeKey` unique), `usage_ledger` (`idempotencyKey` unique), `invoices` (`invoiceNumber` unique), `billing_webhook_events` (`eventId` unique)
- **TC-10:** `integration_connections`, `integration_sync_runs`, `communication_templates`, `workflows`, `workflow_executions` (`dedupeKey` sparse unique)
- **TC-11:** `organizations` (`orgId` unique), `org_members` (`(appId, orgId, userId)` unique), `org_invitations` (`tokenHash` unique), `teams`, `audit_logs`

## External Account & Credential Requirements
1. **Live Telephony Carrier (Twilio / Plivo / Exotel)** — real PSTN outbound/inbound calling & carrier cost callbacks.
2. **Private Object Storage (Cloudflare R2 or AWS S3)** — live encrypted recording persistence.
3. **Razorpay Test / Live Account Credentials** — live checkout & webhook delivery (`rzp_test_*` only until commercial pricing is approved).
4. **CRM & Channel OAuth/API Credentials (HubSpot, Zoho, Google Sheets, SMTP, Meta WhatsApp Cloud)** — live CRM sync and consent-verified external messaging.

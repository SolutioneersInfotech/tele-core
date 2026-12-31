# Tele-Core / TeleAI Operational Runbooks (TC-12)

## 1. Deployment Runbook
- **Backend (Northflank — `https://telecore.solutioneers.in`):**
  1. Merge passing PR into `SolutioneersInfotech/tele-core@main` (GitHub Actions `verify (24)`, `verify (26)`, and `docker` + Trivy scan must be green).
  2. Northflank builds `Dockerfile` (Node.js 26 LTS non-root runtime) and performs rolling health checks against `GET /api/v1/ready`.
  3. Confirm `GET /api/v1/health` returns `200`, `GET /api/v1/ready` returns `ready: true` with `mongodb: connected`, and `GET /api/v1/openapi.json` returns the latest schema.
- **Frontend (Cloudflare Pages — `https://teleai.solutioneers.in`):**
  1. Merge passing PR into `SolutioneersInfotech/Tele-Core-Frontend@main` (`build-and-test` + `Cloudflare Pages` preview checks green).
  2. Cloudflare Pages deploys `build/` automatically; verify `https://teleai.solutioneers.in/` returns `200` and `/auth/callback` preserves OAuth query parameters.

## 2. Rollback Runbook
- **Backend:** Re-deploy the previous Northflank build artifact or revert the PR commit on `main`. All MongoDB schema changes through TC-12 are strictly additive; rolling back code does not require destructive database down-migrations.
- **Frontend:** Use Cloudflare Pages Deployments → "Rollback to this deployment" (instant atomic cutover).

## 3. Environment Variable Reference (Production)
| Variable | Service | Required | Purpose |
|---|---|---|---|
| `MONGODB_URI` | Northflank | Yes | Durable MongoDB connection string |
| `TELECORE_STREAM_SIGNING_SECRET` | Northflank | Yes | 32+ byte secret for WS stream & media tokens (and HKDF fallback) |
| `TELECORE_WEBHOOK_SECRET_KEY` | Northflank | Recommended | Dedicated 32+ byte AES-256-GCM key for outbound webhook secrets |
| `TELECORE_INTEGRATION_SECRET_KEY` | Northflank | Recommended | Dedicated 32+ byte AES-256-GCM key for CRM/channel integration credentials |
| `RECORDING_ENCRYPTION_KEY` | Northflank | Recommended | Dedicated 32+ byte AES-256-GCM key for encrypted call recordings |
| `CORS_ALLOWED_ORIGINS` | Northflank | Yes | `https://teleai.solutioneers.in` (comma-separated exact origins) |
| `PUBLIC_BASE_URL` | Northflank | Yes | `https://telecore.solutioneers.in` |
| `CAMPAIGN_WORKER_ENABLED`, `WEBHOOK_WORKER_ENABLED`, `RECORDING_RETENTION_WORKER_ENABLED`, `WORKFLOW_WORKER_ENABLED` | Northflank | Optional (`true`) | Toggle background durable workers |
| `INTEGRATIONS_LIVE_SEND_ENABLED` | Northflank | Optional (`false`) | Must be explicitly `true` to permit live external Email/WhatsApp sends |
| `RECORDING_STORAGE_PROVIDER`, `RECORDING_S3_*` | Northflank | Optional | Private R2/S3 bucket credentials (recordings disabled by default) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Northflank | Optional | Test-mode (`rzp_test_*`) credentials; live keys rejected |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Northflank | Optional | OpenTelemetry OTLP collector endpoint |

## 4. Backup, Restore & Database Index Migrations
- **Backup:** Enable automated MongoDB Atlas continuous snapshots (daily + point-in-time recovery). Never store unencrypted dumps in public buckets.
- **Restore:** Restore to a staging cluster first, verify collection counts and `usage_ledger` / `audit_logs` integrity, then update `MONGODB_URI`.
- **Index Migrations:** Mongoose builds all additive unique & compound indexes automatically on startup (`server/db/models.js`). For large production collections, run `db.<collection>.createIndex(..., { background: true })` during low-traffic windows before deploying.

## 5. Incident Response & Provider Outage Recovery
1. Inspect `GET /api/v1/system/health-details` (admin-only) for HTTP p95 latency, error rate, circuit breaker states, worker heartbeats, and MongoDB readiness.
2. Check structured JSON logs filtered by `X-Correlation-Id`.
3. **Telephony/AI Provider Outage:** Circuit breakers trip automatically after consecutive failures; pause active campaigns (`POST /api/v1/campaigns/:id/pause`) until carrier health recovers. Never blindly redial ambiguous carrier attempts — reconcile via carrier status callbacks first.
4. **Worker Crash / Replica Restart:** Campaign, webhook, and workflow workers use expiring MongoDB leases (`leaseExpiresAt`). Unfinished jobs are automatically reclaimed by healthy replicas once leases expire. `SIGTERM` triggers graceful shutdown draining HTTP, WebSockets, workers, and MongoDB within 15s.

## 6. Carrier Onboarding & Billing Reconciliation
- **Carriers:** Register credentials per tenant via `/api/v1/phone/connect` (Twilio, Plivo, Exotel). Configure carrier webhooks to `https://telecore.solutioneers.in/api/inbound/<provider>/voice` and verify signature checks are enabled (`TWILIO_WEBHOOK_VERIFY=true`, `PLIVO_WEBHOOK_VERIFY=true`).
- **Billing Reconciliation:** Compare `usage_ledger` (keyed by immutable `idempotencyKey`) against `invoices` and `billing_webhook_events`. BYOK tenants are never billed for carrier/LLM usage; managed tenants track estimated vs. actual provider costs separately.

## 7. Monitoring Configuration
- Scrape `GET /api/v1/ready` every 15s for liveness/readiness alerts.
- Poll `GET /api/v1/system/health-details` with an admin token or configure `OTEL_EXPORTER_OTLP_ENDPOINT` for metrics/traces. Alert on `errorRatePct > 5%`, `p95Ms > 2000`, `mongodb !== "connected"`, or any open circuit breaker.

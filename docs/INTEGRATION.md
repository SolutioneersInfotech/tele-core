# Tele-Core Auth, Voice SaaS & Third-Party Integration Guide

Tele-Core is a standalone, tenant-isolated AI voice-agent SaaS and reusable voice infrastructure secured by the centralized **Solutioneers Auth Service** (`https://auth.solutioneers.in`) as an OAuth 2.0 / OIDC resource server (`https://api.tele-core.solutioneers.internal`).

- **Machine-readable OpenAPI 3.1 contract:** [openapi.json](./openapi.json) (also served at `GET /api/v1/openapi.json`)

---

## 1. Generic Third-Party Client Onboarding (OAuth 2.0 M2M)

Any authorized external application can integrate with Tele-Core through the versioned `/api/v1` contract without coupling to Tele-Core internals:

1. **Register an M2M client** in Solutioneers Auth Service targeting audience `https://api.tele-core.solutioneers.internal` with the required scopes:
   - `telecore:calls.read` — Read sessions, transcripts, agents, contacts, templates, and dashboard summaries
   - `telecore:calls.write` — Create/manage sessions, issue WebSocket credentials, initiate calls, and manage agents/contacts/templates
   - `telecore:messages.write` — Dispatch outbound messaging requests (`POST /api/v1/messages`)
2. **Register the client policy** in Tele-Core via `AUTH_SERVICE_CLIENTS_JSON`:
   ```json
   {
     "svc-myapp-to-telecore": {
       "appId": "myapp",
       "allowedScopes": ["telecore:calls.read", "telecore:calls.write"]
     }
   }
   ```
   *(Backward-compatible built-in defaults remain active for `svc-hireastra-to-telecore` and `svc-bizwapp-to-telecore`.)*
3. **Acquire an M2M token** server-side from `https://auth.solutioneers.in/v1/m2m/token` (`token_use=service`). Never expose M2M tokens to browsers.
4. **Create a voice session** (`POST /api/v1/sessions` with `consentGranted: true` and `Idempotency-Key`), then **issue a short-lived WebSocket credential** (`POST /api/v1/sessions/:sessionId/credentials`) for browser streaming (`wss://<host>/ws?token=...`).

---

## 2. Production Security & Fail-Closed Guarantees

- **Durable Persistence Required:** In `NODE_ENV=production`, `MONGODB_URI` is **mandatory**; Tele-Core fails closed at startup and never silently falls back to in-memory storage.
- **No Production Mocks:** `TTS_DEFAULT_PROVIDER=mock` and `mock` fallbacks are prohibited in production.
- **Signed Temporary TTS Media:** Outbound Twilio `<Play>` audio files in `/tts-audio/:filename` require a short-lived HMAC-SHA256 signature (`?exp=...&sig=...`), `Cache-Control: no-store, private`, and are automatically cleaned up after 15 minutes.
- **Consent & Opt-Out Enforcement:** Outbound calls (`POST /api/v1/calls`, `POST /api/v1/calls/test`) require `consentGranted=true` (or contact `consentStatus === "granted"` with `optedOut === false`).
- **Call Recordings Disabled:** `GET /api/v1/sessions/:sessionId/recording` returns `501 recording_disabled`.

---

## 3. Production Environment Variables & Deployment

### Required in Production
| Variable | Purpose |
|---|---|
| `NODE_ENV=production` | Enables production fail-closed checks |
| `PORT=8080` | HTTP/WebSocket listen port |
| `PUBLIC_BASE_URL` | Public HTTPS base URL for Twilio webhook & signed `<Play>` URLs (e.g. `https://telecore.solutioneers.in`) |
| `TELECORE_PUBLIC_WS_URL` | Public WebSocket endpoint override (e.g. `wss://telecore.solutioneers.in/ws`); derived from forwarded headers if unset |
| `TWILIO_WEBHOOK_BASE_URL` | Explicit HTTPS base URL for `X-Twilio-Signature` validation (e.g. `https://telecore.solutioneers.in`); derived from forwarded headers if unset |
| `MONGODB_URI` | MongoDB connection string for durable sessions, idempotency, agents, contacts, templates, transcripts, and quotas |
| `TELECORE_STREAM_SIGNING_SECRET` | Min 32-byte random secret for WebSocket stream & temporary TTS media tokens |
| `CORS_ALLOWED_ORIGINS` | Exact comma-separated frontend origins (e.g. `https://teleai.solutioneers.in`) |
| `AUTH_ISSUER`, `AUTH_JWKS_URI`, `AUTH_AUDIENCE` | Solutioneers Auth Service verification settings |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | Telephony credentials + `X-Twilio-Signature` validation (`TWILIO_WEBHOOK_VERIFY=true`) |
| `GOOGLE_APPLICATION_CREDENTIALS_JSON` | Default Google Cloud TTS & STT credentials |
| `GEMINI_API_KEY` | Conversational LLM key (optional fallback if unset, required for live AI turns) |

### Optional Providers & Quotas
- `SARVAM_API_KEY`, `SARVAM_TTS_MODEL=bulbul:v4-flash`, `SARVAM_DEFAULT_SPEAKER=anushka`
- `ELEVENLABS_ENABLED=false` (disabled by default)
- `MAX_CONCURRENT_CALLS_PER_TENANT=3`, `MAX_MONTHLY_CALLS_PER_TENANT=500`, `MAX_CALL_DURATION_SECONDS=600`, `MAX_MONTHLY_COST_USD_PER_TENANT=50`

### Docker Deployment (Node.js 26 LTS)
```bash
docker build -t tele-core:prod .
docker run -d --name tele-core -p 8080:8080 --env-file .env.production tele-core:prod
curl -f http://localhost:8080/api/v1/ready
```
Runtime requirement: Node.js `>=24.0.0` (Node.js 26 LTS primary in Docker & CI; Node.js 24 LTS supported). Automated Dependabot updates and Trivy container vulnerability scans run via `.github/dependabot.yml` and `.github/workflows/ci.yml`.

---

## 4. Gated Live Acceptance Steps

Automated CI never places live calls or paid provider requests. To run the gated live acceptance check manually in a configured environment:
```bash
LIVE_ACCEPTANCE_ENABLED=true LIVE_TEST_TO_NUMBER=+91XXXXXXXXXX node --test test/live.acceptance.test.js
```

---

## 5. Public Developer API Keys & Outbound Webhooks (TC-06)

Any authorized external system (CRM, automation platform, or custom backend) can integrate with Tele-Core using either **OAuth 2.0 M2M tokens** (`https://auth.solutioneers.in/v1/m2m/token`) or **tenant-scoped Developer API Keys** (`X-API-Key: tc_live_...` or `Authorization: Bearer tc_live_...`).

### Working Examples

#### cURL
```bash
# List AI agents using a tenant API key
curl -sS https://telecore.solutioneers.in/api/v1/agents \
  -H "X-API-Key: $TELECORE_API_KEY"

# Create a dry-run outbound campaign
curl -sS -X POST https://telecore.solutioneers.in/api/v1/campaigns \
  -H "X-API-Key: $TELECORE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"Q2 Outreach","agentId":"ag_123","dryRun":true,"recipients":[{"name":"Riya","phone":"+919876543210","consentGranted":true}]}'
```

#### JavaScript (Node.js 22+)
```js
const BASE = 'https://telecore.solutioneers.in/api/v1';
const headers = { 'X-API-Key': process.env.TELECORE_API_KEY, 'Content-Type': 'application/json' };

const res = await fetch(`${BASE}/analytics`, { headers });
const analytics = await res.json();
console.log('Qualified leads:', analytics.summary.qualifiedLeads);
```

#### Python
```python
import os, requests

base = "https://telecore.solutioneers.in/api/v1"
headers = {"X-API-Key": os.environ["TELECORE_API_KEY"]}
resp = requests.get(f"{base}/leads?qualificationStatus=qualified", headers=headers, timeout=10)
resp.raise_for_status()
print(resp.json()["items"])
```

### Verifying Outbound Webhook Signatures
Every outbound webhook delivery includes `X-TeleCore-Event-Id`, `X-TeleCore-Event-Type`, `X-TeleCore-Timestamp`, and `X-TeleCore-Signature: t=<unix_ts>,v1=<hmac_sha256_hex>`. Verify using `HMAC-SHA256(secret, "${timestamp}.${rawBody}")` with constant-time comparison and a 5-minute replay tolerance.

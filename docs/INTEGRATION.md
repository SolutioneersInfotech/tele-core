# Tele-Core Auth & Voice API Integration Guide

Tele-Core is integrated with the centralized **Solutioneers Auth Service** (`https://auth.solutioneers.in`) as a resource server (`https://api.tele-core.solutioneers.internal`).

Machine-readable OpenAPI 3.1 contract: [openapi.json](./openapi.json) (also served at `GET /api/v1/openapi.json`).

## 1. Security Architecture

- **No local identity or password system:** Tele-Core never stores passwords or issues user identity tokens.
- **Centralized JWT verification:** All protected REST endpoints validate RS256 `at+jwt` tokens locally via `@solutioneers/auth-core` (`JwksTokenVerifier`) with cached JWKS (`https://auth.solutioneers.in/.well-known/jwks.json`).
- **Two independent authorization flows:**
  - **User tokens (`token_use=access`):** Validates `app` membership (`AUTH_ALLOWED_USER_APPS`, default `tele-core`), roles/permissions (`telecore:calls.read`, `telecore:calls.write`, `telecore:messages.write`), strict tenant matching (`org_id`, including `null` organization isolation), and resource ownership (`ownerUserId === sub`).
  - **M2M service tokens (`token_use=service`):** Validates service `client_id` against the registered service client policy and enforces endpoint-specific scopes:
    - `svc-hireastra-to-telecore` (`appId: hireastra`): `telecore:calls.read`, `telecore:calls.write`
    - `svc-bizwapp-to-telecore` (`appId: bizwapp`): `telecore:messages.write`
- **Durable persistence:** Sessions, idempotency records, and message dispatches are persisted in MongoDB (`voice_sessions`, `idempotency_records`, `message_dispatches`). Active WebSocket handles remain in memory per instance.
- **Exact CORS allowlist:** Origins are matched against exact origins in `CORS_ALLOWED_ORIGINS`.
- **Short-lived WebSocket credentials:** Browser/client WebSocket connections (`/ws`) never use M2M tokens. Callers request a short-lived (`WS_SESSION_TOKEN_TTL_SECONDS`, bounded 30–300s), HMAC-SHA256 session-bound token (`tc-stream+jwt`) from `POST /api/v1/sessions/:sessionId/credentials`.
- **Third-party webhooks:** `POST /api/handle-user-response` validates `X-Twilio-Signature` using `TWILIO_AUTH_TOKEN`.

---

## 2. Canonical Voice Session & Messaging API (`/api/v1`)

### `GET /api/v1/health` (Public) & `GET /api/v1/openapi.json` (Public)
Returns service/auth status and the OpenAPI 3.1 contract.

### `POST /api/v1/sessions` (Idempotent)
Creates a voice session. Requires `telecore:calls.write` and `consentGranted: true`.

**Request:**
```json
{
  "externalSessionId": "int_123",
  "interviewSessionId": "int_123",
  "subjectUserId": "cand_456",
  "targetRole": "Senior Backend Engineer",
  "language": "en-IN",
  "consentGranted": true,
  "metadata": {
    "interviewSessionId": "int_123",
    "targetRole": "Senior Backend Engineer",
    "interviewContext": "System design and Node.js concurrency"
  }
}
```

**Response (`201 Created` or `200 OK` on idempotent replay):**
```json
{
  "voiceSessionId": "vs_9d7e4a2e-...",
  "appId": "hireastra",
  "orgId": null,
  "subjectUserId": "cand_456",
  "externalSessionId": "int_123",
  "interviewSessionId": "int_123",
  "targetRole": "Senior Backend Engineer",
  "language": "en-IN",
  "consentGranted": true,
  "metadata": {
    "interviewSessionId": "int_123",
    "targetRole": "Senior Backend Engineer",
    "interviewContext": "System design and Node.js concurrency"
  },
  "status": "created",
  "createdAt": "2026-12-11T15:30:00.000Z",
  "updatedAt": "2026-12-11T15:30:00.000Z",
  "endedAt": null,
  "idempotentReplay": false
}
```

### `POST /api/v1/sessions/:sessionId/credentials`
Issues a short-lived, session-bound WebSocket streaming credential (`{ voiceSessionId, token, expiresAt, expiresIn, endpointUrl }`).

### `GET /api/v1/sessions/:sessionId` & `POST /api/v1/sessions/:sessionId/terminate`
Fetches session status or terminates the session and closes active WebSocket streams.

### Unsupported Capabilities (`501 Not Implemented`)
The following capabilities are **not** yet implemented on Tele-Core v1 and explicitly return `501 Not Implemented` rather than fake success:
- `GET /api/v1/sessions/:sessionId/transcript` — Per-session structured transcript retrieval.
- `GET /api/v1/sessions/:sessionId/recording` — Per-session signed recording URLs.
- Outbound signed webhooks from Tele-Core to HireAstra (`verifyWebhookSignature`).

---

## 3. Legacy Endpoints (`/api/*`)

- `POST /api/twilio-calling-agent`, `POST /api/audio` — Protected (`telecore:calls.write`)
- `GET /api/twilio-call-recordings`, `GET /api/play-recordings/:sid`, `GET /api/transcriptions`, `GET /uploads/*` — Protected (`telecore:calls.read` + **administrator privileges required**, since these legacy resources are not tenant/owner-isolated)
- `POST /api/handle-user-response` — Protected via Twilio `X-Twilio-Signature` validation

---

## 4. Vendor-Independent Speech Synthesis (`TC-F01`)

- **Interface (`server/tts/types.js`) & Orchestrator (`server/tts/ttsService.js`):** Supports `synthesize()`, `synthesizeStream()`, `listVoices()`, `getCapabilities()`, and usage reporting.
- **Default & Per-Agent Providers:**
  - **Google Cloud TTS (`google`, default):** Supports `wavenet`, `neural2`, and `chirp3-hd` tiers (`en-IN` default). Automatically uses SSML for `wavenet`/`neural2` and plain text for `chirp3-hd`.
  - **Sarvam AI Bulbul v4 Flash (`sarvam`, selectable per agent):** Official REST (`https://api.sarvam.ai/text-to-speech`) and WebSocket (`wss://api.sarvam.ai/text-to-speech/ws`) APIs supporting `en-IN`, `hi-IN`, `hinglish`, and configurable speaker IDs.
  - **ElevenLabs (`elevenlabs`, optional, disabled by default):** Enabled only when `ELEVENLABS_ENABLED=true`. No startup credential requirement.
- **Resilience & Cost Controls:** Configurable fallback chain (`TTS_FALLBACK_PROVIDERS`), timeouts, bounded retries, no retry/fallback after partial audio delivery in streaming, per-application character quotas (`TTS_APP_CHAR_LIMITS_JSON`), and tenant-safe bounded greeting/prompt caching (`server/tts/cache.js`).
- **Manual Benchmark:** `TTS_BENCHMARK_ENABLED=true node scripts/benchmark-tts.js`

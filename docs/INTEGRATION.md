# Tele-Core Auth & Voice API Integration Guide

Tele-Core is integrated with the centralized **Solutioneers Auth Service** (`https://auth.solutioneers.in`) as a resource server (`https://api.tele-core.solutioneers.internal`).

## 1. Security Architecture

- **No local identity or password system:** Tele-Core never stores passwords or issues user identity tokens.
- **Centralized JWT verification:** All protected REST endpoints validate RS256 `at+jwt` tokens locally via `@solutioneers/auth-core` (`JwksTokenVerifier`) with cached JWKS (`https://auth.solutioneers.in/.well-known/jwks.json`).
- **Two independent authorization flows:**
  - **User tokens (`token_use=access`):** Validates `app` membership (`AUTH_ALLOWED_USER_APPS`, default `tele-core`), roles/permissions (`telecore:calls.read`, `telecore:calls.write`, `telecore:messages.write`), tenant (`org_id`), and resource ownership (`ownerUserId === sub`).
  - **M2M service tokens (`token_use=service`):** Validates service `client_id` against the registered service client policy and enforces endpoint-specific scopes:
    - `svc-hireastra-to-telecore` (`appId: hireastra`): `telecore:calls.read`, `telecore:calls.write`
    - `svc-bizwapp-to-telecore` (`appId: bizwapp`): `telecore:messages.write`
- **Application, tenant, and session isolation:** `appId` is derived strictly from the verified token (never trusted from request bodies). Cross-application and cross-tenant access returns `403 Forbidden`.
- **Short-lived WebSocket credentials:** Browser/client WebSocket connections (`/ws`) never use M2M tokens. Instead, callers request a short-lived (`WS_SESSION_TOKEN_TTL_SECONDS`, default `300s`), HMAC-SHA256 session-bound token (`tc-stream+jwt`) from `POST /api/v1/sessions/:sessionId/credentials`.
- **Third-party webhooks:** `POST /api/handle-user-response` validates `X-Twilio-Signature` using `TWILIO_AUTH_TOKEN`.

---

## 2. Versioned Voice Session & Messaging API (`/api/v1`)

### `GET /api/v1/health` (Public)
Returns service and auth configuration status.

### `POST /api/v1/sessions` (Idempotent)
Creates a voice session. Requires `telecore:calls.write` (User permission or M2M scope).

**Headers:**
```http
Authorization: Bearer <at+jwt>
Idempotency-Key: interview-123-session
Content-Type: application/json
```

**Request:**
```json
{
  "externalSessionId": "int_123",
  "subjectUserId": "cand_456",
  "language": "en-IN",
  "metadata": { "role": "Backend Engineer" }
}
```

**Response (`201 Created` or `200 OK` on idempotent replay):**
```json
{
  "voiceSessionId": "vs_9d7e4a2e-...",
  "appId": "hireastra",
  "orgId": null,
  "ownerUserId": "cand_456",
  "externalSessionId": "int_123",
  "language": "en-IN",
  "status": "created",
  "createdAt": "2026-12-11T15:30:00.000Z",
  "updatedAt": "2026-12-11T15:30:00.000Z",
  "endedAt": null,
  "idempotentReplay": false
}
```
Reusing the same `Idempotency-Key` with a different payload returns `409 Conflict` (`idempotency_key_mismatch`).

### `POST /api/v1/sessions/:sessionId/credentials`
Issues a short-lived, session-bound WebSocket streaming credential. Requires `telecore:calls.write` and session ownership/app match.

**Response (`200 OK`):**
```json
{
  "voiceSessionId": "vs_9d7e4a2e-...",
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6InRjLXN0cmVhbStqd3QifQ...",
  "expiresAt": "2026-12-11T15:35:00.000Z",
  "expiresIn": 300,
  "endpointUrl": "wss://tele-core.solutioneers.in/ws?token=..."
}
```

### `GET /api/v1/sessions/:sessionId`
Fetches session status. Requires `telecore:calls.read` and session ownership/app match.

### `POST /api/v1/sessions/:sessionId/terminate`
Terminates the session and closes any active WebSocket connections bound to it. Requires `telecore:calls.write` and session ownership/app match.

### `POST /api/v1/messages`
Accepts outbound message/call dispatch requests (e.g. from `svc-bizwapp-to-telecore`). Requires `telecore:messages.write`.

**Request:**
```json
{
  "to": "+919876543210",
  "channel": "voice",
  "template": { "title": "Appointment Reminder" }
}
```

**Response (`202 Accepted`):**
```json
{
  "messageId": "msg_...",
  "appId": "bizwapp",
  "orgId": null,
  "createdByClientId": "svc-bizwapp-to-telecore",
  "to": "+919876543210",
  "channel": "voice",
  "template": { "title": "Appointment Reminder" },
  "metadata": {},
  "status": "accepted",
  "createdAt": "2026-12-11T15:31:00.000Z"
}
```

---

## 3. Legacy Endpoints (`/api/*`)

- `POST /api/twilio-calling-agent` — Protected (`telecore:calls.write`)
- `POST /api/audio` — Protected (`telecore:calls.write`)
- `GET /api/twilio-call-recordings` — Protected (`telecore:calls.read`)
- `GET /api/play-recordings/:sid` — Protected (`telecore:calls.read`)
- `GET /api/transcriptions` — Protected (`telecore:calls.read`)
- `POST /api/handle-user-response` — Protected via Twilio `X-Twilio-Signature` validation

# Phone setup

Set PUBLIC_BASE_URL to https://telecore.solutioneers.in on Northflank. Use a stable MongoDB connection and signed callbacks. Set TELECORE_PROVIDER_KEY to a dedicated random 32-byte key encoded as 64 hex characters in the server secret store before first use. If omitted, the vault derives a separate AES-GCM key from TELECORE_STREAM_SIGNING_SECRET (minimum 32 bytes). Changing the root key or switching key sources requires migration or reconnection, including any pending callbacks. Never add these to frontend builds. Do not log request bodies.

POST /api/v1/telephony/connect requires a signed-in user with telecore:calls.write. Send provider=twilio, accountSid, authToken, from (voice-enabled Twilio number in E.164), optional apiKey and apiSecret together, and mode=memory, tab or database as JSON. Verification reads the account phone-number list and does not dial. The API key needs phone-number read and call creation access. The Auth Token is required for webhook signatures.

Temporary connections return an owner-bound ref, expiring in 30 minutes, for use as providerRef on POST /api/v1/calls or /calls/test. Send {ref} to POST /api/v1/telephony/status or /disconnect. Omit ref for the saved connection. Resolution order is explicit reference, personal saved connection, then server default. An invalid reference fails closed. Database mode replaces the personal connection. Deleting it restores server defaults. Active calls retain an encrypted signing snapshot until the maximum duration plus an hour. MongoDB TTL deletion is asynchronous.

Test only with a consenting, verified destination. Trial restrictions, country permissions and charges are provider dependent. Check the signed callbacks, conversation and history before rollout. Live acceptance requires the actual provider account.

## Speech

The default call uses Twilio Gather with speech and nested Play or Say. The provider bills for recognition and voice usage. Indian English and Hindi fallback use Polly.Aditi. Hinglish maps to hi-IN. The default Gemini model is gemini-3.5-flash-lite. Set GEMINI_MODEL to override it with an available model (retired gemini-2.0-flash is remapped).

For accounts with paid ConversationRelay access, TELECORE_PHONE_RELAY=true opts signed-in callers into continuous phone speech with interruption. Requires PUBLIC_BASE_URL, HTTPS/WSS routing to the same service and a provider account supporting Google speech in the selected language. This changes provider usage and cost. Leave unset on trial accounts. Use a consented test call to verify audio, interrupt a response, opt out, and check the terminal callback and saved transcript.

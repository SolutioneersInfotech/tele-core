# Browser agent test

Use the calls.write scope. POST /api/v1/sessions with agentId, language and consentGranted=true after consent. POST /api/v1/sessions/{voiceSessionId}/credentials. Connect to /ws on the API host using WebSocket protocols ["telecore.browser.v1", "bearer."+token]. Keep credentials out of URLs and logs. Production requires TELECORE_STREAM_SIGNING_SECRET.

Wait for bot_response (reply, intent, optional action) before each text frame {"type":"text","text":"hello"}. Limit 1000 characters. Close to finish. A hangup reply, error or five-minute limit ends the test. Up to ten browser tests per server process. Use a fresh session each time. Single-instance concurrency controls do not coordinate across replicas.

Clients handle recognition and playback. No phone or backend speech provider is used. Transcripts persist. Without GEMINI_API_KEY the engine uses scripted responses. Configured model calls can incur charges.

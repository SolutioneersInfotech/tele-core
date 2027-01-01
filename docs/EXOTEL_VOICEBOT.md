# Exotel outbound calls with TeleAI

A regular Exotel app controls its own prompts. To hear the selected TeleAI agent,
use a dedicated Voicebot applet with bidirectional AgentStream enabled by Exotel.
Check streaming costs, destination approval, account region and caller ID before dialing.
Exotel manages inbound routing separately. There is no TeleAI inbound Exotel URL.

1. Configure PUBLIC_BASE_URL as the public HTTPS backend origin. Forward WebSocket
   upgrades on /exotel/voicebot with the Authorization header intact. Disable request
   body and Authorization logging. Use the existing encrypted MongoDB phone vault.
2. Enable Google Cloud Speech-to-Text and Text-to-Speech on the backend service account
   in GOOGLE_APPLICATION_CREDENTIALS_JSON. Choose a Google voice agent with its LLM configured.
3. In Phone call choose Exotel and enable Voicebot. Copy the private URL to the static
   WebSocket URL field of the Exotel Voicebot applet. Use default 8 kHz mono signed
   16-bit little-endian PCM. End the call when the applet exits. Save the flow.
4. Enter its numeric App ID, API key, token, account SID, region and ExoPhone in TeleAI.
   Use a named saved connection for campaigns. Account verification checks API access only.
   A new setup generates a new secret. Update the dedicated flow when rotating and
   remove the old saved connection. Never share the private URL or API credentials.
5. With approval, dial one consented test contact. Wait for the greeting to finish,
   answer, pause, and say goodbye. Confirm both transcript roles, terminal status,
   elapsed seconds and provider price if available. Refresh if billing is delayed.
   A completed carrier call alone does not prove conversation success.

This version takes turns. It ignores speech while the agent speaks, uses a 600 ms
pause to finish a turn and caps utterances at 15 seconds. Live media on another
replica ends on the carrier stop event or the session duration limit. No raw media
is saved by this adapter. For an empty transcript check the Exotel applet entitlement,
flow ID, WSS URL, Basic header forwarding and speech credentials before another call.

Provider reference: https://docs.exotel.com/exotel-agentstream/voicebot-applet

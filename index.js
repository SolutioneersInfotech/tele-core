const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');

const app = require('./server/app');
const router = require('./server/routes');
const { transcribeAudioBase64 } = require('./server/sttlogic');
const getDynamicResponse = require('./server/dialogueManager');
const synthesizeSpeech = require('./server/tts');
const { getLog } = require('./server/memory');

const PORT = process.env.PORT || 5000;

// Express routes
app.use('/api', router);
app.use('/tts-audio', express.static(path.join(__dirname, 'public/tts-audio')));

// Ensure /uploads directory exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// HTTP + WebSocket setup
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws) => {
  console.log("🔗 Twilio connected");

  ws.on("message", async (message) => {
    const data = JSON.parse(message);

    if (data.event === "start") {
      console.log("🟢 Call started");
    }

    if (data.event === "media") {
      const audioPayload = data.media.payload; // base64 audio
      const audioBuffer = Buffer.from(audioPayload, "base64");

      try {
        // 1. Transcribe
        const transcript = await transcribeAudioBase64(audioPayload);
        console.log("📝 Transcription:", transcript);

        // 2. Get AI reply
        const aiReply = await getDynamicResponse(transcript);
        console.log("🤖 AI Reply:", aiReply);

        // 3. Convert reply to speech (ulaw 8KHz, base64)
        const base64EncodedUlawAudio = await synthesizeSpeech(aiReply);

        // 4. Send audio back over WebSocket
        ws.send(JSON.stringify({
          event: "media",
          media: {
            payload: base64EncodedUlawAudio
          }
        }));
      } catch (error) {
        console.error("❌ Error processing media event:", error);
      }
    }

    if (data.event === "stop") {
      console.log("🔴 Call ended");
    }
  });
});

// Start server
if (!module.parent) {
  server.listen(PORT, () => {
    console.log(`✅ Server is running on http://localhost:${PORT}`);
    console.log(`📡 WebSocket ready at ws://localhost:${PORT}/ws`);
  });
}

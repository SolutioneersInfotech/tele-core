const getDynamicResponse = require("../dialogueManager");
const extractIntentEntities = require("../nlu");
const synthesizeSpeech = require("../tts");
const twilio = require("twilio");
const path = require("path");
const fs = require("fs");
const processUserSpeech = require("../utils/processUserSpeech");

const userResponse = async (req, res) => {
  try {
    // Twilio sends x-www-form-urlencoded
    const speechResult = (req.body.SpeechResult || "").trim();
    const caller = req.body.From || "unknown";
    const sessionId = caller.replace(/\W+/g, "");

    console.log("🎤 SpeechResult:", speechResult);

    const EXIT_KEYWORDS = [
      "bye",
      "goodbye",
      "hang up",
      "hanging up",
      "talk later",
      "disconnect",
      "end call",
      "stop talking",
    ];

    if (EXIT_KEYWORDS.some((kw) => speechResult.includes(kw))) {
      console.log("☎️ User wants to hang up → ending call.");

      const goodbyeText = "Alright, thank you for your time. Goodbye!";
      const goodbyeBuffer = await synthesizeSpeech(goodbyeText, { cacheable: true });
      const filename = `${sessionId}_${Date.now()}_goodbye.mp3`;
      const filePath = path.join(dir, filename);
      fs.writeFileSync(filePath, goodbyeBuffer);
      const publicUrl = `https://tele-core-production.up.railway.app/tts-audio/${filename}`;
      const hangupTwiml = new twilio.twiml.VoiceResponse();
      hangupTwiml.play(publicUrl);
      hangupTwiml.hangup();
      res.type("text/xml").send(hangupTwiml.toString());
      return;
    }

    // If nothing heard, reprompt
    if (!speechResult) {
      const repromptText = "I did not catch that. Please speak after the beep.";
      const repromptBuffer = await synthesizeSpeech(repromptText, { cacheable: true });
      const filename = `${sessionId}_${Date.now()}_reprompt.mp3`;
      const filePath = path.join(dir, filename);
      fs.writeFileSync(filePath, repromptBuffer);
      const publicUrl = `https://tele-core-production.up.railway.app/tts-audio/${filename}`;
      const reprompt = new twilio.twiml.VoiceResponse();
      const g = reprompt.gather({
        input: "speech",
        language: "en-IN",
        speechTimeout: "auto",
        action:
          "https://tele-core-production.up.railway.app/api/handle-user-response",
        method: "POST",
        timeout: 3,
      });
      g.play({ bargeIn: true }, publicUrl);
      res.type("text/xml").send(reprompt.toString());
      return;
    }

    const { intent, entities, reply } = await processUserSpeech(
      sessionId,
      speechResult
    );

    console.log("👉 Intent:", intent);
    console.log("👉 Entities:", entities);
    console.log("👉 Reply:", reply);

    // TTS with ElevenLabs → save to /public/tts-audio
    const audioBuffer = await synthesizeSpeech(reply);
    const dir = path.join(__dirname, "../public/tts-audio");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const filename = `${caller.replace(/\W+/g, "")}_${Date.now()}.mp3`;
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, audioBuffer);

    const publicUrl = `https://tele-core-production.up.railway.app/tts-audio/${filename}`;

    // Return TwiML: Gather again and Play the reply
    const twiml = new twilio.twiml.VoiceResponse();
    const g = twiml.gather({
      input: "speech",
      language: "en-IN",
      speechTimeout: "auto",
      action:
        "https://tele-core-production.up.railway.app/api/handle-user-response",
      method: "POST",
      timeout: 2,
    });
    g.play({ bargeIn: true }, publicUrl);

    // Optional safety redirect if no input
    twiml.redirect(
      "https://tele-core-production.up.railway.app/api/handle-user-response"
    );

    res.type("text/xml").send(twiml.toString());
  } catch (err) {
    console.error("Webhook crash hua:", err);
    // Always return valid TwiML on error to avoid 11200 loops
    const fail = new twilio.twiml.VoiceResponse();
    fail.say("Sorry, there was a system error. Please try again.");
    res.type("text/xml").send(fail.toString());
  }
};

module.exports = userResponse;

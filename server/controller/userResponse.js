const getDynamicResponse = require("../dialogueManager");
const extractIntentEntities = require("../nlu");
const elevenLabsTTS = require("./voice-train/elevenLabsTTS");
const twilio = require('twilio');
const path = require('path');
const fs = require('fs');
const extractSpeechIntentEntities = require("../utils/extractSpeechIntentEntities");
const generateResponseFromIntent = require("../utils/generateResponseFromIntent");


const userResponse = async (req, res) => {
  try {
    // Twilio sends x-www-form-urlencoded
    const speechResult = (req.body.SpeechResult || '').trim();
    const caller = req.body.From || 'unknown';

    console.log('🎤 SpeechResult:', speechResult);

    // If nothing heard, reprompt
    if (!speechResult) {
      const reprompt = new twilio.twiml.VoiceResponse();
      const g = reprompt.gather({
        input: 'speech',
        language: 'en-IN',
        speechTimeout: 'auto',
        action: 'https://tele-core-production.up.railway.app/api/handle-user-response',
        method: 'POST',
        timeout: 6,
      });
      g.say('I did not catch that. Please speak after the beep.');
      res.type('text/xml').send(reprompt.toString());
      return;
    }

    // NLU + DM
    const { intent, entities } = await extractSpeechIntentEntities(speechResult);
    console.log("extractSpeechIntentEntities", intent , entities);
    
    const responseText = await generateResponseFromIntent(caller, intent, entities, speechResult);

    // TTS with ElevenLabs → save to /public/tts-audio
    const audioBuffer = await elevenLabsTTS(responseText);
    const dir = path.join(__dirname, '../public/tts-audio');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const filename = `${caller.replace(/\W+/g,'')}_${Date.now()}.mp3`;
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, audioBuffer);

    const publicUrl = `https://tele-core-production.up.railway.app/tts-audio/${filename}`;

    // Return TwiML: Gather again and Play the reply
    const twiml = new twilio.twiml.VoiceResponse();
    const g = twiml.gather({
      input: 'speech',
      language: 'en-IN',
      speechTimeout: 'auto',
      action: 'https://tele-core-production.up.railway.app/api/handle-user-response',
      method: 'POST',
      timeout: 6,
    });
    g.play({ bargeIn: true }, publicUrl);

    // Optional safety redirect if no input
    twiml.redirect('https://tele-core-production.up.railway.app/api/handle-user-response');

    res.type('text/xml').send(twiml.toString());
  } catch (err) {
    console.error('Webhook crash hua:', err);
    // Always return valid TwiML on error to avoid 11200 loops
    const fail = new twilio.twiml.VoiceResponse();
    fail.say('Sorry, there was a system error. Please try again.');
    res.type('text/xml').send(fail.toString());
  }
}

module.exports= userResponse;
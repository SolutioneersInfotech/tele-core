const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilio = require('twilio');
const extractIntentEntities = require('./nlu');
const getDynamicResponse = require('./dialogueManager');
const trainVoice = require('./controller/voice-train/voiceTrain');
const upload = require('./utils/multer');
const elevenLabsTTS = require('./controller/voice-train/elevenLabsTTS');



const router = express.Router();


router.post('/twilio-calling-agent', twilioCallingAgents );

function wrapWithSSML(text) {
  return `
    <speak>
      <prosody rate="slow"> 
        ${text
          .split('.')
          .map(sentence => sentence.trim())
          .filter(Boolean)
          .map(sentence => `${sentence}. <break time="700ms"/>`)
          .join(' ')}
      </prosody>
    </speak>
  `;
}


router.post('/handle-user-response', async (req, res) => {
  const speechResult = req.body.SpeechResult; // User's voice turned into text
  const caller = req.body.From;

  console.log(`🎤 User said: ${speechResult}`);
  console.log("caller: ", caller);
  

  const { intent, entities } = await extractIntentEntities(speechResult);
  const responseText = await getDynamicResponse(caller, intent, entities, speechResult);

   const ssmlResponse = wrapWithSSML(responseText);

const audioUrl = await elevenLabsTTS(responseText); 
  // yeh function tum likhoge, jo audio ko generate karke kisi URL par host karega

  console.log("audioUrl", audioUrl);
  
  // Twilio Response
  const twiml = new twilio.twiml.VoiceResponse();

  // Gather again for continuous conversation
  const gather = twiml.gather({
    input: 'speech dtmf',
    bargeIn: true,
    action: 'https://tele-core-production.up.railway.app/api/handle-user-response',
    method: 'POST',
    timeout: 5,
  });

  // 🎧 Play ElevenLabs audio instead of say
  gather.play(audioUrl);

  res.type('text/xml');
  res.send(twiml.toString());
});

router.get('/twiml-play', (req, res) => {
  const twiml = `
    <?xml version="1.0" encoding="UTF-8"?>
    <Response>
      <Play>https://tele-core-production.up.railway.app/tts-audio/919336741568_1754479226327.mp3</Play>
    </Response>
  `;
  res.set('Content-Type', 'text/xml');
  res.send(twiml);
});


router.post("/train-voice", upload.single("file"), trainVoice);


module.exports=router; 
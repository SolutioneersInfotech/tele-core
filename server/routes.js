const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilio = require('twilio');
const extractIntentEntities = require('./nlu');
const getDynamicResponse = require('./dialogueManager');
const upload = require('./utils/multer');
const elevenLabsTTS = require('./controller/voice-train/elevenLabsTTS');
const path = require('path');
const fs = require('fs');
const twilioCallRecordings = require('./controller/twiliocallrecordings');
const playRecording = require('./controller/playRecordings');
const userResponse = require('./controller/userResponse');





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


router.post('/handle-user-response',userResponse);

router.get('/twilio-call-recordings', twilioCallRecordings);
router.get('/play-recordings/:sid', playRecording);


// router.post('/handle-user-response', async (req, res) => {
//   const speechResult = req.body.SpeechResult; // User's voice turned into text
//   const caller = req.body.From;

//   console.log(`🎤 User said: ${speechResult}`);
//   console.log("caller: ", caller);
  

//   const { intent, entities } = await extractIntentEntities(speechResult);


//   const responseText = await getDynamicResponse(caller, intent, entities, speechResult);

//   //  const ssmlResponse = wrapWithSSML(responseText);

// const audioBuffer = await elevenLabsTTS(responseText); 
//   // yeh function tum likhoge, jo audio ko generate karke kisi URL par host karega

//     console.log("🔊 Audio buffer length:", audioBuffer?.length);
//     console.log("🔊 Audio buffer :", audioBuffer);
  
//     const filename = `${caller}_${Date.now()}.mp3`;
  
//     // const playbackURL = await uploadAudioToVdoCipher(audioBuffer, filename);

//     const publicAudioPath = path.join(__dirname, '../public/tts-audio');
    
//     if (!fs.existsSync(publicAudioPath)) {
//       console.log("📁 Directory doesn't exist. Creating:", publicAudioPath);
//       fs.mkdirSync(publicAudioPath, { recursive: true });
//     }
    
//     console.log("📁 Directory created (if not existed):", publicAudioPath);
  
  
//     const filepath = path.join(publicAudioPath, filename);
//     console.log("📁 Writing to:", filepath);
  
//     if (!fs.existsSync(publicAudioPath)) {
//     console.error("❌ Target directory does not exist:", publicAudioPath);
//     return null;
//   }
  
//     fs.writeFileSync(filepath, audioBuffer);
//     console.log("✅ File written successfully!");
  
//     const publicUrl = `https://tele-core-production.up.railway.app/tts-audio/${filename}`;
  
//   // Twilio Response
//   const twiml = new twilio.twiml.VoiceResponse();

//   // Gather again for continuous conversation
//   const gather = twiml.gather({
//     input: 'speech dtmf',
//     bargeIn: true,
//     action: 'https://tele-core-production.up.railway.app/api/handle-user-response',
//     method: 'POST',
//     timeout: 5,
//   });

//   // 🎧 Play ElevenLabs audio instead of say
//   gather.play(publicUrl);

//   res.type('text/xml');
//   res.send(twiml.toString());
// });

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




module.exports=router; 
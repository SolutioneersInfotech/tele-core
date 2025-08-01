const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;



const router = express.Router();

router.post('/twilio-calling-agent', twilioCallingAgents );

router.post('/twiml', (req, res) => {
  res.type('text/xml');
  res.send(`
    <Response>
      <Play>https://tele-core.onrender.com/tts-audio/919336741568_1754045066160.mp3</Play>
    </Response>
  `);
});

module.exports=router;
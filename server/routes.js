const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;



const router = express.Router();

router.post('/twilio-calling-agent', twilioCallingAgents );

router.get('/tts-audio/:filename.xml', (req, res) => {
  const { filename } = req.params;
  const audioUrl = `https://tele-core.onrender.com/tts-audio/${filename.replace('.xml', '')}.mp3`;

  const twiml = `
    <Response>
      <Play>${audioUrl}</Play>
    </Response>
  `;

  res.set('Content-Type', 'text/xml');
  res.send(twiml.trim());
});

router.post('/twiml/:phone', (req, res) => {
//   const VoiceResponse = twilio.twiml.VoiceResponse;
//   const response = new VoiceResponse();

//   const audioUrl = `https://tele-core.onrender.com/tts-audio/${req.params.filename.replace('.xml', '.mp3')}`;
//   response.play(audioUrl);

//   res.type('text/xml');
//   res.send(response.toString());

  const { phone } = req.params;
  const response = new VoiceResponse();

  // Example: Personalized message
  response.say(`Hello, this is a call for the number ${phone}. Please check your dashboard.`);

  res.type("text/xml");
  res.send(response.toString());

});


module.exports=router;
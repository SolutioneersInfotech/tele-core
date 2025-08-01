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

router.get('/call/:phone', async (req, res) => {
  const { phone } = req.params;
  const twimlUrl = `https://tele-core.onrender.com/tts-audio/919336741568_1754026326914.mp3`; // Must be a public HTTPS URL

  try {
    const call = await client.calls.create({
      url: twimlUrl,
      to: `+${phone}`, // e.g., +919336741568
      from: process.env.TWILIO_PHONE_NUMBER,
    });

    res.json({ success: true, sid: call.sid });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
});


module.exports=router;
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


router.post("/api/call", async (req, res) => {
  const { to } = req.body; // E.g., "+919876543210"
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const fromTwilio = process.env.TWILIO_PHONE_NUMBER;

  const client = twilio(accountSid, authToken);

  try {
    const call = await client.calls.create({
      twiml: `<Response>
  <Say voice="woman">Thanks for the call. hello aryan rathour .</Say>
  <Pause length="1"/>
  <Say voice="woman">Let us know if we can help you in any way during your development. Solutioneers infotech</Say>
</Response>`,
      to: to,
      from: fromTwilio,
    });

    console.log("✅ Call SID:", call.sid);
    res.json({ success: true, sid: call.sid });
  } catch (error) {
    console.error("❌ Error:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports=router;
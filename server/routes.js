const express = require('express');
const twilioCallingAgents = require('./controller/twilioCallingAgent');
const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;



const router = express.Router();

router.post('/twilio-calling-agent', twilioCallingAgents );

router.get('/twiml', (req, res) => {
  const { message } = req.query;

  const twiml = `
    <Response>
      <Start>
        <Stream url="ws://https://9641af212985.ngrok-free.app/ws" />
      </Start>
      <Say>${message}</Say>
    </Response>
  `;

  res.set('Content-Type', 'text/xml');
  res.send(twiml.trim());
});


router.post('/api/handle-user-response', async (req, res) => {
  const userSpeech = req.body.SpeechResult;

  if (!userSpeech) {
    console.error("⚠️ No speech result received");
    return res.type("text/xml").send(`<Response><Say>Sorry, I didn’t catch that. Please try again later.</Say><Hangup/></Response>`);
  }

  try {
    const aiResponse = await getDynamicResponse(userSpeech); // or your NLU logic
    console.log("🤖 AI Response:", aiResponse);

    return res.type("text/xml").send(`
      <Response>
        <Say>${aiResponse}</Say>
        <Hangup/>
      </Response>
    `);
  } catch (err) {
    console.error("❌ Error in handle-user-response:", err.message);
    return res.type("text/xml").send(`
      <Response>
        <Say>Sorry, an internal error occurred.</Say>
        <Hangup/>
      </Response>
    `);
  }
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
      <Start>
        <Stream url="ws://https://9641af212985.ngrok-free.app/ws" />
      </Start>
   <Say voice="woman">Let us know if we can help you in any way during your development. Solutioneers infotech</Say>
    </Response>`,
//       twiml: `<Response>
//   <Say voice="woman">Thanks for the call. hello aryan rathour .</Say>
//   <Pause length="1"/>
//   <Say voice="woman">Let us know if we can help you in any way during your development. Solutioneers infotech</Say>
// </Response>`,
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

router.get('/twiml/:filename', (req, res) => {
  const { filename } = req.params;
  const audioUrl = `https://telecore-env.eba-hkpba8hc.ap-south-1.elasticbeanstalk.com/tts-audio/${filename}.mp3`;

  const twiml = `
    <?xml version="1.0" encoding="UTF-8"?>
    <Response>
      <Play>${audioUrl}</Play>
    </Response>
  `;

  res.set('Content-Type', 'text/xml');
  res.send(twiml);
});

module.exports=router;
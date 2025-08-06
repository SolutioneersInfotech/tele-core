// const twilioCallingAgents = async (req, res) => {
//   const accountSid = process.env.TWILIO_ACCOUNT_SID;
//   const authToken = process.env.TWILIO_AUTH_TOKEN;
//   const client = require("twilio")(accountSid, authToken);

//   const phoneNumbers = ["+919336741568"]; // your list
//   const fromTwilio = process.env.TWILIO_PHONE_NUMBER; // your Twilio number
//   const twimlUrl = "https://handler.twilio.com/twiml/your_twiml_bin_or_url";

//   console.log("accountSid", accountSid);
//   console.log("authToken", authToken);
//   console.log("fromTwilio", fromTwilio);

//   phoneNumbers.forEach(async (to) => {
//     try {
//       const call = await client.calls.create({
//         url: twimlUrl,
//         to: to,
//         from: fromTwilio,
//       });
//       console.log(`Call initiated to ${to} - SID: ${call.sid}`);
//     } catch (error) {
//       console.error(`Failed to call ${to}:`, error.message);
//     }
//   });
// };

// module.exports = twilioCallingAgents;

const createTwimlForIntent = require("./createTwimlForIntent");
const extractIntentEntities = require("../nlu");
const getDynamicResponse = require("../dialogueManager");

const twilioCallingAgents = async (req, res) => {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const client = require("twilio")(accountSid, authToken);

  const phoneNumbers = req.body.phoneNumbers || [];
  const fromTwilio = process.env.TWILIO_PHONE_NUMBER;
  const transcript = req.body.transcript;

  const results = [];

  for (const number of phoneNumbers) {
    try {
      const { intent, entities } = await extractIntentEntities(transcript);

      const twimlUrl = await createTwimlForIntent(
        number.replace("+", ""),
        intent,
        entities,
        transcript
      );
      console.log("twimlUrl", twimlUrl);

      const reply = await getDynamicResponse(
        number.replace("+", ""),
        intent,
        entities,
        transcript
      );

      // console.log("reply", reply);

      const call = await client.calls.create({
  twiml: `
    <?xml version="1.0" encoding="UTF-8"?>
    <Response>
      <Gather action="https://tele-core.onrender.com/api/handle-user-response" method="POST" numDigits="1" timeout="10">
        <Play>https://tele-core.onrender.com/tts-audio/919336741568_1754480641216.mp3</Play>
      </Gather>
      <Say>No input received. Goodbye!</Say>
    </Response>
  `,
  to: number,
  from: fromTwilio,
});


      console.log(`✅ Call to ${number} started - SID: ${call.sid}`);
      results.push({
        number,
        sid: call.sid,
        reply,
      });
    } catch (err) {
      console.error(`❌ Failed to call ${number}:`, err.message);
      results.push({
        number,
        error: err.message,
      });
    }
  }

  // ✅ Single response
  return res.json({
    success: true,
    message: "Calls initiated",
    results,
  });
};

module.exports = twilioCallingAgents;


const createTwimlForIntent = require("./createTwimlForIntent");
const extractIntentEntities = require("../nlu");
const getDynamicResponse = require("../dialogueManager");
const VoiceResponse = require("twilio").twiml.VoiceResponse;

const twilioCallingAgents = async (req, res) => {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  console.log("accountSid",accountSid);
  console.log("authToken",authToken);
  
  const client = require("twilio")(accountSid, authToken);

  const phoneNumbers = req.body.phoneNumbers || [];
  const fromTwilio = process.env.TWILIO_PHONE_NUMBER;
  console.log("fromTwilio",fromTwilio);
  
  const template = req.body.template;

  const results = [];

  for (const number of phoneNumbers) {
    try {
      const { intent, entities } = await extractIntentEntities(template);

      const twimlUrl = await createTwimlForIntent(
        number.replace("+", ""),
        intent,
        entities,
        template
      );
      console.log("twimlAudio", twimlUrl);

      // const reply = await getDynamicResponse(
      //   number.replace("+", ""),
      //   intent,
      //   entities,
      //   transcript
      // );

      // console.log("reply", reply);

      const response = new VoiceResponse();
      const gather = response.gather({
        input: "speech dtmf",
        bargeIn: true,
        action:
          "https://tele-core-production.up.railway.app/api/handle-user-response",
        method: "POST",
        numDigits: 1,
        timeout: 3,
      });
      gather.play(twimlUrl);

      // If no input received, fallback message
      response.say("No input received. Goodbye!");

      console.log("fromTwilio", fromTwilio);

      if (!accountSid || !authToken || !fromTwilio) {
  throw new Error("Missing Twilio credentials. Check environment variables.");
}

      const call = await client.calls.create({
        twiml: response.toString(),
        to: number,
        from: fromTwilio,
        record: true,
        recordingChannels: "dual",
        recordingTrack: "both",
      });

      console.log(`✅ Call to ${number} started - SID: ${call.sid}`);
      results.push({
        number,
        sid: call.sid,
        // reply,
      });
    } catch (err) {
      console.error(`❌ Failed to call ${number}:`, err);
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

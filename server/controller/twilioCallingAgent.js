const createTwimlForIntent = require("./createTwimlForIntent");
const extractIntentEntities = require("../nlu");
const getDynamicResponse = require("../dialogueManager");
const { transcribeAudioBase64 } = require("../sttlogic");
const synthesizeSpeech = require("../tts");

const twilioCallingAgents = async (req, res) => {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const client = require("twilio")(accountSid, authToken);

  const contacts = req.body.contacts || [];
  const fromTwilio = process.env.TWILIO_PHONE_NUMBER;
  const transcript = req.body.transcript;

  const results = [];

  for (const contact of contacts) {
    const name = Object.keys(contact)[0];
    const number = contact[name];

    try {

      // const result = await transcribeAudioBase64(data.audioData, sessionId);

      const { intent, entities } = await extractIntentEntities(transcript);
      console.log("intent", intent);
      console.log("entities", entities);
      
      

      const twimlUrl = await createTwimlForIntent(number.replace('+', ''), intent, entities, transcript);

      // const filename = await createTwimlForIntent(
      //   number.replace("+", ""),
      //   intent,
      //   entities,
      //   transcript
      // );

      // const twimlUrl = `https://telecore-env.eba-hkpba8hc.ap-south-1.elasticbeanstalk.com/api/twiml/${filename}`;

      // console.log("twimlUrl", twimlUrl);

      const replyText = await getDynamicResponse(intent, entities); // from dialogueManager

      // console.log("replyText", replyText);

      const replyAudioBase64 = await synthesizeSpeech(replyText); // Your TTS function

      const call = await client.calls.create({
        // url: twimlUrl,
        // twiml: `<Response><Connect><Stream url="wss://yourdomain.com/ws" /></Connect></Response>`,
        url: "http://localhost:5000/api/twiml",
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

// const createTwimlForIntent = require("./createTwimlForIntent");
// const extractIntentEntities = require("../nlu");
// const getDynamicResponse = require("../dialogueManager");
// const { transcribeAudioBase64 } = require("../sttlogic");
// const synthesizeSpeech = require("../tts");
// const generatePersonalizedCalls = require("./generatePersonalizedCalls");

// const twilioCallingAgents = async (req, res) => {
//   const accountSid = process.env.TWILIO_ACCOUNT_SID;
//   const authToken = process.env.TWILIO_AUTH_TOKEN;
//   const client = require("twilio")(accountSid, authToken);

//   const contacts = req.body.contacts || [];
//   const fromTwilio = process.env.TWILIO_PHONE_NUMBER;
//   const transcript = req.body.transcript;

//   const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));


//   const results = [];

//   for (const contact of contacts) {
//     const name = Object.keys(contact)[0];
//     const number = contact[name];

//     try {
//       const { intent, entities } = await extractIntentEntities(transcript);

//       const sessionId = `${name}-${number}`; // or just number
//       const userInput = transcript.callContext;

//       await sleep(3000);

//       const replyText = await getDynamicResponse(
//         sessionId,
//         intent,
//         entities,
//         userInput
//       ); // from dialogueManager

//       const sanitize = (text) =>
//         text
//           .replace(/&/g, "&amp;")
//           .replace(/</g, "&lt;")
//           .replace(/>/g, "&gt;")
//           .replace(/"/g, "&quot;")
//           .replace(/'/g, "&apos;");

//       const safeText = sanitize(replyText);

//       const call = await client.calls.create({
//         twiml: `<Response>
//       <Start>
//         // <Stream url="wss://9641af212985.ngrok-free.app/ws" />
//       </Start>
//    <Say voice="woman">${safeText}</Say>
//     <Gather input="speech" timeout="5" action="https://be3940a03dec.ngrok-free.app/api/handle-user-response" method="POST">
//     <Say>I am listening...</Say>
//   </Gather>
//   <Say>Thanks for your response. Goodbye!</Say>
//     </Response>`,

//         to: number,
//         from: fromTwilio,
//       });

//       console.log(`✅ Call to ${number} started - SID: ${call.sid}`);
//       results.push({
//         number,
//         sid: call.sid,
//         replyText,
//       });
//     } catch (err) {
//       console.error(`❌ Failed to call ${number}:`, err.message);
//       results.push({
//         number,
//         error: err.message,
//       });
//     }
//   }

//   // ✅ Single response
//   return res.json({
//     success: true,
//     message: "Calls initiated",
//     results,
//   });
// };

// module.exports = twilioCallingAgents;

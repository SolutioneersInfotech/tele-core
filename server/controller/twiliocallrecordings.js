const twilio = require("twilio");

const twilioCallRecordings = async (req, res) => {
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN ;

const client = twilio(accountSid, authToken);
  try {
    const recordings = await client.recordings.list({ limit: 20 }); // 20 latest recordings
    res.json(recordings);
  } catch (error) {
    console.error("Error fetching recordings:", error);
    res.status(500).json({ error: "Failed to fetch recordings" });
  }
} ;

module.exports= twilioCallRecordings;
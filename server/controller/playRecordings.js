const { default: axios } = require("axios");

const playRecording = async (req, res) => {
    console.log("hhhguvagvgjavgjvjghvjhv sjh hja sa ");
    
  try {
    const recordingSid = req.params.sid;
    const twilioAccountSid = process.env.TWILIO_ACCOUNT_SID;
    const twilioAuthToken = process.env.TWILIO_AUTH_TOKEN;

    const url = `https://api.twilio.com/2010-04-01/Accounts/${twilioAccountSid}/Recordings/${recordingSid}.mp3`;

    const response = await axios.get(url, {
      auth: {
        username: twilioAccountSid,
        password: twilioAuthToken,
      },
      responseType: "arraybuffer", // audio binary
    });

    res.set("Content-Type", "audio/mpeg");
    res.send(response.data);
  } catch (err) {
    console.log("err", err);
    
    res.status(500).send("Error fetching recording");
  }
};

module.exports = playRecording;
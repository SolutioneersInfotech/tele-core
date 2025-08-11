const FormData = require("form-data"); 
const fs = require("fs");


const trainVoice = async (req, res) => {
  try {
    // multer se file & field extract ho gaye
    const { name } = req.body;
    const file = req.file;

    console.log("name", name);
    console.log("file", file);
    
    

    if (!file || !name) {
      return res.status(400).json({ error: "file and name are required" });
    }

    // ElevenLabs ke liye FormData banaye
    const form = new FormData();
    form.append("file", file.buffer, file.originalname);
    form.append("name", name);

    fs.writeFileSync("test-audio.webm", req.file.buffer);
console.log("✅ Audio saved as test-audio.webm — अब इसे किसी भी player में चलाओ");

    const response = await fetch("https://api.elevenlabs.io/v1/voices/add", {
      method: "POST",
      headers: {
        "xi-api-key": process.env.ELEVENLABS_API_KEY,
        ...form.getHeaders(),
      },
      body: form,
    });

    const data = await response.json();
    res.status(response.status).json(data);
  } catch (error) {
    console.error("❌ Train Voice Error:", error);
    res.status(500).json({ error: error  , message : "❌ Train Voice Error"});
  }
};

module.exports=trainVoice;
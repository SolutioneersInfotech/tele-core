const fs = require('fs');
const path = require('path');
const synthesizeSpeech = require('../tts');
const elevenLabsTTS = require('./voice-train/elevenLabsTTS');
const uploadAudioToVdoCipher = require('./voice-train/uploadAudioToVdoCipher');

// const publicAudioPath = path.join(__dirname, '../public/tts-audio');

// if (!fs.existsSync(publicAudioPath)) {
//   console.log("📁 Directory doesn't exist. Creating:", publicAudioPath);
//   fs.mkdirSync(publicAudioPath, { recursive: true });
// }

// console.log("📁 Directory created (if not existed):", publicAudioPath);

const createTwimlForIntent = async (sessionId, intent, entities, template) => {
  console.log("📞 createTwimlForIntent called");

  const text = await require('../dialogueManager')(sessionId, intent, entities, template);
  console.log("📝 Text to synthesize:", text);

  // const audioBuffer = await synthesizeSpeech(text);
  // console.log("🔊 Audio buffer length:", audioBuffer?.length);

  const audioBuffer = await elevenLabsTTS(text);

  console.log("🔊 Audio buffer length:", audioBuffer?.length);
  console.log("🔊 Audio buffer :", audioBuffer);

  const filename = `${sessionId}_${Date.now()}.mp3`;

  // const playbackURL = await uploadAudioToVdoCipher(audioBuffer, filename);


  const filepath = path.join(publicAudioPath, filename);
  console.log("📁 Writing to:", filepath);

  if (!fs.existsSync(publicAudioPath)) {
  console.error("❌ Target directory does not exist:", publicAudioPath);
  return null;
}

  fs.writeFileSync(filepath, audioBuffer);
  console.log("✅ File written successfully!");

  const publicUrl = `https://tele-core-production.up.railway.app/tts-audio/${filename}`;

    return publicUrl;

  // console.log("playbackURL", playbackURL);
  

  // return playbackURL;


 const twiml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    `  <Play>${publicUrl}</Play>`,
    '  <Gather input="speech" action="https://tele-core.onrender.com/api/handle-user-response" method="POST">',
    '    <Say>Tell me how I can help you.</Say>',
    '  </Gather>',
    '</Response>'
  ].join('\n');


  const twimlPath = path.join(publicAudioPath, `${filename}.xml`);
  fs.writeFileSync(twimlPath, twiml);

  return `https://tele-core.onrender.com/tts-audio/${filename}.xml`;
  // const firstMessage = "Thanks for the call. hello aryan rathour .";
  // const secondMessage = "Let us know if we can help you in any way during your development. Solutioneers infotech";

  // const twiml = [
  //   '<?xml version="1.0" encoding="UTF-8"?>',
  //   '<Response>',
  //   `  <Say voice="woman">${firstMessage}</Say>`,
  //   `  <Pause length="1"/>`,
  //   `  <Say voice="woman">${secondMessage}</Say>`,
  //   '</Response>'
  // ].join('\n');

  // const filename = `${sessionId}_${Date.now()}`;
  // const twimlPath = path.join(publicAudioPath, `${filename}.xml`);
  // fs.writeFileSync(twimlPath, twiml);

  // return `https://tele-core.onrender.com/tts-audio/${filename}.xml`;
};

module.exports = createTwimlForIntent;

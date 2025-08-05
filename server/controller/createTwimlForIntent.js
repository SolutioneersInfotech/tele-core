const fs = require('fs');
const path = require('path');
const synthesizeSpeech = require('../tts');

const publicAudioPath = path.join(__dirname, '../public/tts-audio');

if (!fs.existsSync(publicAudioPath)) fs.mkdirSync(publicAudioPath, { recursive: true });

const createTwimlForIntent = async (sessionId, intent, entities, transcript) => {
  const text = await require('../dialogueManager')(sessionId, intent, entities, transcript);
  const audioBuffer = await synthesizeSpeech(text);

  const filename = `${sessionId}_${Date.now()}.mp3`;
  const filepath = path.join(publicAudioPath, filename);
  fs.writeFileSync(filepath, audioBuffer);

  const twimlPath = path.join(publicAudioPath, `${filename}.xml`);
  fs.writeFileSync(twimlPath, twiml); 

  return `https://tele-core.onrender.com/tts-audio/${filename}.xml`;

//   const publicUrl = `http://telecore-env.eba-hkpba8hc.ap-south-1.elasticbeanstalk.com/tts-audio/${filename}`;

// const twiml = [
//   '<?xml version="1.0" encoding="UTF-8"?>',
//   '<Response>',
//   `  <Play>${publicUrl}</Play>`,
//   '</Response>'
// ].join('\n');


//   const twimlPath = path.join(publicAudioPath, `${filename}.xml`);
//   fs.writeFileSync(twimlPath, twiml);

// return `http://telecore-env.eba-hkpba8hc.ap-south-1.elasticbeanstalk.com/tts-audio/${filename}.xml`;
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

const fs = require("fs");
const path = require("path");
const synthesizeSpeech = require("../tts");

const publicAudioPath = path.join(__dirname, "../public/tts-audio");

if (!fs.existsSync(publicAudioPath))
  fs.mkdirSync(publicAudioPath, { recursive: true });

const createTwimlForIntent = async (
  sessionId,
  intent,
  entities,
  transcript
) => {
  const text = await require("../dialogueManager")(
    sessionId,
    intent,
    entities,
    transcript
  );
  const audioBuffer = await synthesizeSpeech(text);

  const filename = `${sessionId}_${Date.now()}.mp3`;
  const filepath = path.join(publicAudioPath, filename);
  fs.writeFileSync(filepath, audioBuffer);

  const publicUrl = `https://tele-core.onrender.com/tts-audio/${filename}`;

  const twiml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Play>${publicUrl}</Play>`,
    "</Response>",
  ].join("\n");

  const twimlPath = path.join(publicAudioPath, `${filename}.xml`);
  fs.writeFileSync(twimlPath, twiml);

  return `https://tele-core.onrender.com/tts-audio/${filename}.xml`;
};

module.exports = createTwimlForIntent;

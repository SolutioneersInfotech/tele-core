const axios = require("axios");
const FormData = require("form-data");
const path = require("path");

/**
 * Uploads audio buffer to VdoCipher and returns playback URL
 * @param {Buffer} buffer - The audio file buffer
 * @param {string} filename - File name (e.g., myaudio.mp3)
 */
async function uploadAudioToVdoCipher(buffer, filename) {
  const apiSecret = process.env.VDOCIPHER_API_SECRET;
  if (!apiSecret) throw new Error("Missing VDOCIPHER_API_SECRET in env");

  console.log("VDOCIPHER_API_SECRET =>", apiSecret);

  const audioTitle = path.parse(filename).name;
  console.log("audioTitle =>", audioTitle);

  // 1️⃣ Get upload credentials
  const credentialRes = await axios.put(
    `https://dev.vdocipher.com/api/videos?title=${encodeURIComponent(audioTitle)}`,
    null,
    {
      headers: { Authorization: `Apisecret ${apiSecret}` },
    }
  );

  const { clientPayload, videoId } = credentialRes.data;
  if (!clientPayload?.uploadLink || !videoId) {
    throw new Error("Invalid credentials response: " + JSON.stringify(credentialRes.data));
  }

  // 2️⃣ Upload to S3
  const form = new FormData();
  form.append("key", clientPayload.key);
  form.append("policy", clientPayload.policy);
  form.append("x-amz-signature", clientPayload["x-amz-signature"]);
  form.append("x-amz-algorithm", clientPayload["x-amz-algorithm"]);
  form.append("x-amz-date", clientPayload["x-amz-date"]);
  form.append("x-amz-credential", clientPayload["x-amz-credential"]);
  form.append("success_action_status", "201");
  form.append("success_action_redirect", "");
  form.append("file", buffer, {
    filename,
    contentType: "audio/mpeg",
  });

  await axios.post(clientPayload.uploadLink, form, {
    headers: form.getHeaders(),
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
  });

  console.log("✅ Uploaded to VdoCipher, videoId:", videoId);

  // 3️⃣ Get playback URL
  const playbackRes = await axios.get(
    `https://dev.vdocipher.com/api/videos/${videoId}`,
    {
      headers: { Authorization: `Apisecret ${apiSecret}` },
    }
  );

  // Example: Get HLS manifest URL
  const playbackURL = playbackRes.data?.manifest?.hls;
  if (!playbackURL) {
    throw new Error("Playback URL not found in metadata: " + JSON.stringify(playbackRes.data));
  }

  return playbackURL;
}

module.exports = uploadAudioToVdoCipher;

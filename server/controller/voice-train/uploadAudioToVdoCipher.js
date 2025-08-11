const VDOCIPHER_API_SECRET = process.env.VDOCIPHER_API_SECRET;

async function uploadAudioToVdoCipher(buffer, filename) {
  // Step 1: Create video entry & get upload link
  const policyRes = await fetch("https://dev.vdocipher.com/api/videos", {
    method: "POST",
    headers: {
      "Authorization": `Apisecret ${VDOCIPHER_API_SECRET}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ title: filename })
  });

  const policyData = await policyRes.json();
  if (!policyRes.ok) throw new Error(`VdoCipher Policy Error: ${JSON.stringify(policyData)}`);

  const uploadLink = policyData.uploadLink;
  const videoId = policyData.id;

  // Step 2: Upload file
  const uploadRes = await fetch(uploadLink, {
    method: "PUT",
    headers: { "Content-Type": "audio/mpeg" },
    body: buffer
  });

  if (!uploadRes.ok) throw new Error(`Upload failed: ${await uploadRes.text()}`);

  console.log("✅ Uploaded to VdoCipher, videoId:", videoId);

  const playbackRes = await fetch(`https://dev.vdocipher.com/api/videos/${videoId}`, {
    headers: { "Authorization": `Apisecret ${VDOCIPHER_API_SECRET}` }
  });
  const playbackData = await playbackRes.json();

  // This gives you metadata including playback URL
  return playbackData;
}

module.exports=uploadAudioToVdoCipher;
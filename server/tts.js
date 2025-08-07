async function synthesizeSpeech(text) {
  console.log("🧠 Sending to Google TTS:", text);

  try {
    const request = {
      input: { text },
      voice: { languageCode: 'en-US', ssmlGender: 'FEMALE' },
      audioConfig: { audioEncoding: 'MP3' }
    };

    const [response] = await client.synthesizeSpeech(request);

    console.log("✅ TTS synthesis successful, buffer length:", response.audioContent?.length);
    return response.audioContent;

  } catch (error) {
    console.error("❌ TTS Error:", error.message);
    console.error(error); // detailed log
    return null; // so caller can handle it
  }
}

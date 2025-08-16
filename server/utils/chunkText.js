// server/utils/chunkText.js
function chunkText(text, maxChars = 200) {
  const sentences = text.split(/([.?!])/); // split by sentence
  const chunks = [];
  let current = "";

  for (let i = 0; i < sentences.length; i++) {
    const part = (sentences[i] || "").trim();
    if (!part) continue;

    if ((current + part).length > maxChars) {
      chunks.push(current.trim());
      current = part;
    } else {
      current += part + " ";
    }
  }

  if (current.length > 0) {
    chunks.push(current.trim());
  }

  return chunks;
}

module.exports = chunkText;


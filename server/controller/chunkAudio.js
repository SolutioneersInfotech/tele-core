/**
 * Splits a Buffer into smaller chunks
 * @param {Buffer} buffer - The audio buffer
 * @param {number} chunkSize - Size of each chunk in bytes
 * @returns {Buffer[]} - Array of smaller chunks
 */
function chunkBuffer(buffer, chunkSize) {
  let chunks = [];
  for (let i = 0; i < buffer.length; i += chunkSize) {
    chunks.push(buffer.slice(i, i + chunkSize));
  }
  return chunks;
}

// Example usage:
const fs = require("fs");

const audioData = fs.readFileSync("sample.wav");


const chunks = chunkBuffer(audioData, 3200);

console.log(`Total chunks: ${chunks.length}`);

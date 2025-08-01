// memory.js
const memory = {};

function getHistory(sessionId) {
  return memory[sessionId] || [];
}

function addMessage(sessionId, role, content) {
  if (!memory[sessionId]) memory[sessionId] = [];
  memory[sessionId].push({ role, content });
}

module.exports = { getHistory, addMessage };

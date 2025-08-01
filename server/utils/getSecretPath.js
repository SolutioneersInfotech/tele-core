const path = require("path");

function getSecretPath(filename) {
  if (process.env.NODE_ENV === "production") {
    return path.join("/etc/secrets", filename);
  } else {
    return path.join(__dirname, "..", filename); // ../ = project root
  }
}

module.exports = getSecretPath;

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function signInstaller(file, privatePem, publicHex) {
  const name = path.basename(file);
  const match = /^Suslik Media Setup-(\d+\.\d+\.\d+(?:\.\d+)?)\.(exe|msi)$/.exec(name);
  if (!match) throw new Error("Unexpected installer name");
  const key = crypto.createPrivateKey(privatePem);
  const pub = crypto.createPublicKey(key).export({ format: "jwk" });
  if (key.asymmetricKeyType !== "ed25519" || Buffer.from(pub.x, "base64url").toString("hex") !== publicHex?.toLowerCase()) {
    throw new Error("Signing key does not match UPDATE_PUBLIC_KEY");
  }
  const sha = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const message = Buffer.from("suslik-desktop-v1\n" + name + "\n" + match[1] + "\n" + sha);
  return crypto.sign(null, message, key).toString("base64");
}

if (require.main === module) {
  process.stdout.write(signInstaller(process.argv[2], process.env.UPDATE_SIGNING_KEY, process.env.UPDATE_PUBLIC_KEY));
}
module.exports = { signInstaller };

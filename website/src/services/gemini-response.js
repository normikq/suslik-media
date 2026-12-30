"use strict";

function readCandidate(body) {
  const candidate = body?.candidates?.[0];
  const finish = candidate?.finishReason;
  const reason = body?.promptFeedback?.blockReason || (finish && finish !== "STOP" ? finish : null);
  const parts = candidate?.content?.parts;
  const text = reason || !Array.isArray(parts) ? "" : parts
    .filter(part => part && part.thought !== true && typeof part.text === "string")
    .map(part => part.text)
    .join("");
  return { text, reason };
}

module.exports = { readCandidate };

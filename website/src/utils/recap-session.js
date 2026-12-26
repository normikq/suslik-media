"use strict";

const config = require("../config");
const formatters = new Map();

function localParts(ts, tz) {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat("en-GB", {
      timeZone: tz, year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23"
    }));
  }
  const parts = {};
  for (const { type, value } of formatters.get(tz).formatToParts(ts)) {
    if (type !== "literal") parts[type] = Number(value);
  }
  return parts;
}

function recapWindow(now = Date.now(), tz = "UTC") {
  const { year, month, day } = localParts(now, tz || "UTC");
  const januaryWindow = month === 1 && day <= 5;
  return {
    open: config.RECAP_FORCE_OPEN || januaryWindow || (month === 12 && day >= 16),
    maxYear: januaryWindow ? year - 1 : year
  };
}

function recapSession(tz) {
  const channel = Boolean((config.DISCORD_BOT_TOKEN && /^\d{1,25}$/.test(config.DISCORD_RECAP_CHANNEL_ID))
    || config.DISCORD_RECAP_WEBHOOK_URL);
  const voice = Boolean(config.DISCORD_BOT_TOKEN && config.DISCORD_GUILD_ID);
  return {
    recap_enabled: Boolean(config.STATS_ENABLED),
    recap_window_open: recapWindow(Date.now(), tz).open,
    recap_share_enabled: channel || voice,
    recap_share_targets: { channel, voice }
  };
}

function recapUser(user) {
  return /^u_\d{1,25}$/.test(user.id) ? { recap_opt_out: Boolean(user.recap_opt_out) } : {};
}

module.exports = { localParts, recapWindow, recapSession, recapUser };

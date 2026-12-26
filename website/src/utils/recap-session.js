"use strict";

const config = require("../config");

function recapSession() {
  const channel = Boolean((config.DISCORD_BOT_TOKEN && /^\d{1,25}$/.test(config.DISCORD_RECAP_CHANNEL_ID))
    || config.DISCORD_RECAP_WEBHOOK_URL);
  const voice = Boolean(config.DISCORD_BOT_TOKEN && config.DISCORD_GUILD_ID);
  return {
    recap_enabled: Boolean(config.STATS_ENABLED),
    recap_share_enabled: channel || voice,
    recap_share_targets: { channel, voice }
  };
}

function recapUser(user) {
  return /^u_\d{1,25}$/.test(user.id) ? { recap_opt_out: Boolean(user.recap_opt_out) } : {};
}

module.exports = { recapSession, recapUser };

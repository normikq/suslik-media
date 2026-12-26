"use strict";

const config = require("../config");

function recapSharing() {
  return {
    channel: Boolean((config.DISCORD_BOT_TOKEN && /^\d{1,25}$/.test(config.DISCORD_RECAP_CHANNEL_ID))
      || config.DISCORD_RECAP_WEBHOOK_URL),
    voice: Boolean(config.DISCORD_BOT_TOKEN && config.DISCORD_GUILD_ID)
  };
}

function recapSession() {
  const { channel, voice } = recapSharing();
  return {
    recap_enabled: Boolean(config.STATS_ENABLED),
    recap_share_enabled: channel || voice
  };
}

function recapUser(user) {
  return /^u_\d{1,25}$/.test(user.id) ? { recap_opt_out: Boolean(user.recap_opt_out) } : {};
}

module.exports = { recapSession, recapUser, recapSharing };

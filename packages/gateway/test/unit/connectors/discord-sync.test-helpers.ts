export const ENSURE_MCP = { ensureDiscordMcpRunning: async (): Promise<void> => {} };
export const CURSOR_PREFIX = "nimbus-dsc1:";

export const GUILDS_URL = "https://discord.com/api/v10/users/@me/guilds";
export const CHANNELS_RE = /^https:\/\/discord\.com\/api\/v10\/guilds\/[^/]+\/channels$/;
export const MESSAGES_RE = /^https:\/\/discord\.com\/api\/v10\/channels\/[^/]+\/messages\?limit=50/;

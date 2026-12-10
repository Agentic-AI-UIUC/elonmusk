// All settings come from environment variables. See .env.example.
const list = (v) => new Set((v || '').split(',').map((s) => s.trim()).filter(Boolean));
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const cfg = {
  discordToken: process.env.DISCORD_TOKEN,
  appId: process.env.DISCORD_APP_ID,
  guildId: process.env.GUILD_ID,
  mtsRoleId: process.env.MTS_ROLE_ID,
  adminRoleIds: list(process.env.ADMIN_ROLE_IDS),
  // Who the bot names (never pings) when it lacks a Discord permission, e.g. "Ada or Grace".
  adminContacts: (process.env.ADMIN_CONTACTS || '').trim() || 'a server admin',
  // Where the bot suggests taking a long admin audit from a public channel, e.g. "#staff".
  staffChannelHint: (process.env.STAFF_CHANNEL_HINT || '').trim() || 'a staff channel',
  // Small info channels whose full text goes into every prompt (what the club is, roles, project lists).
  infoChannelNames: [...list(process.env.INFO_CHANNEL_NAMES || 'information,about,rules,roles,faq')].map((s) => s.toLowerCase()),
  adminUserIds: list(process.env.ADMIN_USER_IDS),
  // The bot answers in every channel it can read; tiers come from channel permissions (access.js, place.js).
  // These three are hints only: the MTS category/channels mark "club" channels for the briefing and the
  // default channel for scripts/ask.js. They no longer decide where the bot answers.
  mtsCategoryIds: list(process.env.MTS_CATEGORY_IDS),
  mtsChannelIds: list(process.env.MTS_CHANNEL_IDS),
  publicChannelIds: list(process.env.PUBLIC_CHANNEL_IDS),
  // Channels (or threads) where the bot stays quiet even when pinged.
  ignoreChannelIds: list(process.env.IGNORE_CHANNEL_IDS),
  // After a restart: answer pings that came in while it was down, up to this many minutes back.
  catchupMinutes: num(process.env.CATCHUP_MINUTES, 30),
  // Channels whose messages count as "canon" in search (announcements, role descriptions, ...).
  canonChannelIds: list(process.env.CANON_CHANNEL_IDS),
  logChannelId: process.env.LOG_CHANNEL_ID || '',
  // Who may give the bot server-admin orders (roles, channels, moderation): these people and anyone holding these roles.
  operatorUserIds: list(process.env.OPERATOR_USER_IDS),
  operatorRoleIds: list(process.env.OPERATOR_ROLE_IDS),

  llm: {
    baseURL: process.env.LLM_BASE_URL,
    apiKey: process.env.LLM_API_KEY,
    model: process.env.LLM_MODEL || 'xai.grok-4.3',
    maxTokens: num(process.env.LLM_MAX_TOKENS, 12000),
    timeoutMs: num(process.env.LLM_TIMEOUT_MS, 60000),
    vision: process.env.LLM_VISION !== 'false',
    // Grok 4.3 on Bedrock accepts reasoning_effort. High everywhere that isn't throwaway banter (medium kept only for one-liners).
    effortMts: process.env.LLM_REASONING_MTS || 'high',
    effortPublic: process.env.LLM_REASONING_PUBLIC || 'high',
  },
  fallback: {
    baseURL: process.env.FALLBACK_BASE_URL,
    apiKey: process.env.FALLBACK_API_KEY || process.env.LLM_API_KEY,
    model: process.env.FALLBACK_MODEL || 'moonshotai.kimi-k2-thinking',
    maxTokens: num(process.env.FALLBACK_MAX_TOKENS, 6000),
    timeoutMs: num(process.env.FALLBACK_TIMEOUT_MS, 60000),
    vision: process.env.FALLBACK_VISION === 'true',
  },

  dbPath: process.env.DB_PATH || './data/bot.db',
  tz: process.env.BOT_TZ || 'America/Chicago',
  perUserDailyLimit: num(process.env.PER_USER_DAILY_LIMIT, 250),        // MTS members (any channel)
  publicPerUserDailyLimit: num(process.env.PUBLIC_PER_USER_DAILY_LIMIT, 100), // public mode
  dailyTokenBudget: num(process.env.DAILY_TOKEN_BUDGET, 5_000_000),
  maxRounds: num(process.env.MAX_TOOL_ROUNDS, 16),
  maxRoundsMts: num(process.env.MAX_TOOL_ROUNDS_MTS, 18),
  githubOrg: process.env.GITHUB_ORG || 'Agentic-AI-UIUC',
  githubToken: process.env.GITHUB_TOKEN || '',
  summaryHour: num(process.env.SUMMARY_HOUR, 3),
  digestWeekday: num(process.env.DIGEST_WEEKDAY, 1), // 1 = Monday
  digestHour: num(process.env.DIGEST_HOUR, 9),
};

export function checkConfig() {
  const missing = [];
  for (const [k, v] of Object.entries({
    DISCORD_TOKEN: cfg.discordToken, DISCORD_APP_ID: cfg.appId, GUILD_ID: cfg.guildId,
    MTS_ROLE_ID: cfg.mtsRoleId, LLM_BASE_URL: cfg.llm.baseURL, LLM_API_KEY: cfg.llm.apiKey,
  })) if (!v) missing.push(k);
  if (missing.length) throw new Error(`Missing env: ${missing.join(', ')}`);
}

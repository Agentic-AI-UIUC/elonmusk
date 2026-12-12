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

  // Layered models (router.js picks per ask, ROUTE_TIERS overrides). main, Grok 4.6: images and the first backup.
  // bulk, Grok 4.3 with 1M context: the answers and commands, the memory layer that reads the whole server
  // history, the fact-check, briefings, profiles, learning, summaries. fallback, Kimi K2 Thinking: last resort.
  llm: {
    baseURL: process.env.LLM_BASE_URL,
    apiKey: process.env.LLM_API_KEY,
    model: process.env.LLM_MODEL || 'xai.grok-4.6',
    maxTokens: num(process.env.LLM_MAX_TOKENS, 12000),
    timeoutMs: num(process.env.LLM_TIMEOUT_MS, 90000),
    contextTokens: num(process.env.LLM_CONTEXT_TOKENS, 500_000),
    vision: process.env.LLM_VISION !== 'false',
    // Grok 4.3 on Bedrock accepts reasoning_effort. High everywhere that isn't throwaway banter (medium kept only for one-liners).
    effortMts: process.env.LLM_REASONING_MTS || 'high',
    effortPublic: process.env.LLM_REASONING_PUBLIC || 'high',
  },
  bulk: {
    baseURL: process.env.BULK_BASE_URL || process.env.LLM_BASE_URL,
    apiKey: process.env.BULK_API_KEY || process.env.LLM_API_KEY,
    model: process.env.BULK_MODEL || 'xai.grok-4.3',
    maxTokens: num(process.env.BULK_MAX_TOKENS, 12000),
    timeoutMs: num(process.env.BULK_TIMEOUT_MS, 120000),
    contextTokens: num(process.env.BULK_CONTEXT_TOKENS, 1_000_000),
    vision: process.env.BULK_VISION !== 'false',
  },
  // Memory layer: before (and while) the main model thinks, the bulk model reads every message this audience can
  // see and returns the evidence for the question. Verifier: the bulk model checks each substantive draft.
  recall: {
    enabled: process.env.RECALL_ENABLED !== 'false',
    maxChars: num(process.env.RECALL_MAX_CHARS, 2_600_000),
    effort: process.env.RECALL_EFFORT || 'low',
    timeoutMs: num(process.env.RECALL_TIMEOUT_MS, 75000),
    dailyMax: num(process.env.RECALL_DAILY_MAX, 400),
  },
  verify: {
    enabled: process.env.VERIFY_ENABLED !== 'false',
    effort: process.env.VERIFY_EFFORT || 'low',
    timeoutMs: num(process.env.VERIFY_TIMEOUT_MS, 15000),
  },
  // Router (router.js). ROUTE_TIERS overrides which model runs each kind of ask, e.g. "banter:bulk,admin:main".
  // A main-model call slower than this many seconds on a banter ask is dropped for the next model in the chain.
  route: {
    tiers: process.env.ROUTE_TIERS || '',
    banterTimeoutMs: num(process.env.BANTER_TIMEOUT_MS, 25000),
  },
  // USD per 1M tokens (Bedrock list prices, Standard tier, Dec 2026): input, cached input read, output.
  // MODEL_PRICES overrides or adds models as JSON: {"xai.grok-4.6":[2.2,0.55,6.6]}.
  prices: {
    'xai.grok-4.6': [2.2, 0.55, 6.6],
    'xai.grok-4.3': [1.25, 0.2, 2.5],
    'moonshotai.kimi-k2-thinking': [0.6, 0.6, 2.5],
    ...(() => { try { return JSON.parse(process.env.MODEL_PRICES || '{}'); } catch { return {}; } })(),
  },
  fallback: {
    baseURL: process.env.FALLBACK_BASE_URL,
    apiKey: process.env.FALLBACK_API_KEY || process.env.LLM_API_KEY,
    model: process.env.FALLBACK_MODEL || 'moonshotai.kimi-k2-thinking',
    maxTokens: num(process.env.FALLBACK_MAX_TOKENS, 6000),
    timeoutMs: num(process.env.FALLBACK_TIMEOUT_MS, 60000),
    contextTokens: num(process.env.FALLBACK_CONTEXT_TOKENS, 250_000),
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
  // Notion edits (notion.js): a Notion web session (secret, from SSM like the Discord token) and which account in it
  // the bot acts as. Without a token the bot still reads public Notion docs; NOTION_WRITE=false turns edits off.
  notion: {
    token: (process.env.NOTION_TOKEN || '').trim(),
    actAs: (process.env.NOTION_ACT_AS || '').trim(),
    write: process.env.NOTION_WRITE !== 'false',
  },
  // Elon's own browser (browser.js): a Chrome in Amazon Bedrock AgentCore that does things on websites, with a live
  // page people can watch (deploy/live-view) and a screenshot of the final screen in the reply. BROWSER_ID is the
  // AgentCore browser (a custom one, with recording); BROWSER_PROFILE_ID keeps cookies and logins between runs.
  browser: {
    enabled: process.env.BROWSER_ENABLED !== 'false',
    region: process.env.BROWSER_REGION || process.env.AWS_REGION || 'us-east-2',
    browserId: (process.env.BROWSER_ID || '').trim(),
    profileId: (process.env.BROWSER_PROFILE_ID || '').trim(),
    width: num(process.env.BROWSER_WIDTH, 1920),
    height: num(process.env.BROWSER_HEIGHT, 1080),
    // AgentCore closes a session by itself after this long, whatever happens to the bot.
    sessionTimeoutSec: num(process.env.BROWSER_SESSION_TIMEOUT_SEC, 3600),
    maxSteps: num(process.env.BROWSER_MAX_STEPS, 60),
    maxMinutes: num(process.env.BROWSER_MAX_MINUTES, 15),
    keepOpenMin: num(process.env.BROWSER_KEEP_OPEN_MIN, 10),
    handoffMin: num(process.env.BROWSER_HANDOFF_MIN, 8),
    maxConcurrent: num(process.env.BROWSER_MAX_CONCURRENT, 4),
    perUserDaily: num(process.env.BROWSER_PER_USER_DAILY, 30),
    dailyMax: num(process.env.BROWSER_DAILY_MAX, 300),
    // The model that drives it: main (Grok 4.6, reads the screenshots) by default.
    tier: process.env.BROWSER_TIER === 'bulk' ? 'bulk' : 'main',
    effort: process.env.BROWSER_EFFORT ?? 'medium',
    // Puzzles and dense pages can take the model a couple of minutes to think through.
    modelTimeoutMs: num(process.env.BROWSER_MODEL_TIMEOUT_MS, 180_000),
    fps: num(process.env.BROWSER_LIVE_FPS, 3),
    // The live page: the viewer Lambda's URL, the HMAC key for its links (secret, from SSM) and the bucket the
    // frames go to (fetch-secrets.sh works it out from the account id).
    liveBase: (process.env.LIVE_VIEW_URL || '').trim(),
    liveSecret: (process.env.LIVE_VIEW_SECRET || '').trim(),
    bucket: (process.env.LIVE_BUCKET || '').trim(),
  },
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

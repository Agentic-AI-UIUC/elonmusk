// All settings come from environment variables. See .env.example.
import { tmpdir } from 'node:os';
import path from 'node:path';

const list = (v) => new Set((v || '').split(',').map((s) => s.trim()).filter(Boolean));
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

const regions = (v, d) => (v || d).split(',').map((x) => x.trim()).filter(Boolean);
// The lanes that worked on Dec 17, 2026 (other regions answer "account is being verified" or have no us. profile).
const US_REGIONS = 'us-east-2,us-east-1,us-west-2,us-west-1';
const GLOBAL_REGIONS = 'us-east-2,us-east-1,us-west-2,us-west-1,eu-west-1,eu-central-1,ap-northeast-1,ap-southeast-1,ap-southeast-2';
// "anthropic.claude-opus-4-6-v1" -> "Claude Opus 4.6", for "what model are you" and the logs.
export function prettyModel(id) {
  const o = String(id || '').match(/^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/i);
  if (o) return `GPT-${o[1]}${o[2] ? ` ${o[2][0].toUpperCase()}${o[2].slice(1)}` : ''}`;
  const g = String(id || '').match(/grok-(\d+)(?:[.-](\d+))?/i);
  if (g) return `Grok ${g[1]}${g[2] ? `.${g[2]}` : ''}`;
  const m = String(id || '').match(/claude-(opus|sonnet|haiku)-(\d+)-(\d{1,2})(?!\d)/i) || String(id || '').match(/claude-(\d+)-(\d{1,2})-(opus|sonnet|haiku)/i);
  if (!m) return id || '';
  const [fam, maj, min] = /\d/.test(m[1]) ? [m[3], m[1], m[2]] : [m[1], m[2], m[3]];
  return `Claude ${fam[0].toUpperCase()}${fam.slice(1).toLowerCase()} ${maj}.${min}`;
}
function model(prefix, d) {
  const e = (k) => process.env[`${prefix}_${k}`];
  return {
    ...d,
    model: e('MODEL') || d.model,
    label: e('LABEL') || prettyModel(e('MODEL') || d.model) || d.label,
    maxTokens: num(e('MAX_TOKENS'), d.maxTokens),
    timeoutMs: num(e('TIMEOUT_MS'), d.timeoutMs),
    contextTokens: num(e('CONTEXT_TOKENS'), d.contextTokens),
    rpm: num(e('RPM'), d.rpm),
    vision: e('VISION') !== 'false',
    // Set <PREFIX>_BASE_URL to call an OpenAI-compatible endpoint (Bedrock mantle, e.g. Grok) instead of Claude.
    baseURL: (e('BASE_URL') || '').trim(),
    // 'responses' (OpenAI) or 'chat' (everyone else). See llm-responses.js.
    api: e('API') || (/^https:\/\/api\.openai\.com\//.test(e('BASE_URL') || '') ? 'responses' : 'chat'),
    apiKey: (e('API_KEY') || process.env.LLM_API_KEY || '').trim(),
    usRegions: regions(e('US_REGIONS') ?? process.env.LLM_US_REGIONS, US_REGIONS),
    globalRegions: regions(e('GLOBAL_REGIONS') ?? process.env.LLM_GLOBAL_REGIONS, GLOBAL_REGIONS),
  };
}

export const cfg = {
  discordToken: process.env.DISCORD_TOKEN,
  appId: process.env.DISCORD_APP_ID,
  guildId: process.env.GUILD_ID,
  mtsRoleId: process.env.MTS_ROLE_ID,
  fdeRoleIds: list(process.env.FDE_ROLE_IDS || process.env.MTS_ROLE_ID),
  fdeChannelIds: list(process.env.FDE_CHANNEL_IDS),
  execRoleIds: list(process.env.EXEC_ROLE_IDS),
  execChannelIds: list(process.env.EXEC_CHANNEL_IDS),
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

  // Layered models (llm-client.js). The defaults below are Claude on Amazon Bedrock; the live bot's own choices are in
  // deploy/smol/bot.env. main, Claude Opus 4.6: every answer and command,
  // images and the browser driver. bulk, Claude Sonnet 4.6: the memory layer that reads the whole server history,
  // the fact-check, briefings, profiles, learning, summaries. fallback, Claude Haiku 4.5: last resort.
  // Each model is called through lanes (source region x us./global. profile) because this account gets 5 requests
  // a minute per model per region and profile type; LLM_US_REGIONS / LLM_GLOBAL_REGIONS list them.
  llm: model('LLM', {
    model: 'anthropic.claude-opus-4-6-v1', label: 'Claude Opus 4.6', maxTokens: 16000, timeoutMs: 120000, contextTokens: 1_000_000, rpm: 5,
    // Effort per kind of ask is set by router.js; these are the defaults for callers without a route.
    effortMts: process.env.LLM_REASONING_MTS || 'medium',
    effortPublic: process.env.LLM_REASONING_PUBLIC || 'low',
  }),
  bulk: model('BULK', { model: 'anthropic.claude-sonnet-4-6', label: 'Claude Sonnet 4.6', maxTokens: 16000, timeoutMs: 150000, contextTokens: 1_000_000, rpm: 10 }),
  // The browser driver needs Claude (computer-use tool). When main and bulk are not Claude it uses this one.
  browserLlm: model('BROWSER_LLM', { model: 'anthropic.claude-sonnet-4-6', label: 'Claude Sonnet 4.6', maxTokens: 16000, timeoutMs: 150000, contextTokens: 1_000_000, rpm: 10 }),
  // Vision models the browser driver may fall back to on the same endpoint, best first.
  browserBackupModel: process.env.BROWSER_BACKUP_MODEL ? { model: process.env.BROWSER_BACKUP_MODEL, label: process.env.BROWSER_BACKUP_MODEL, baseURL: (process.env.BROWSER_BACKUP_BASE_URL || '').trim(), api: process.env.BROWSER_BACKUP_API || 'chat', apiKey: (process.env.BROWSER_BACKUP_API_KEY || process.env.LLM_API_KEY || '').trim(), vision: true, maxTokens: 6000, timeoutMs: 90_000, contextTokens: 200_000 } : null,
  fallback: model('FALLBACK', { model: 'anthropic.claude-haiku-4-5-20251001-v1:0', label: 'Claude Haiku 4.5', maxTokens: 8000, timeoutMs: 60000, contextTokens: 200_000, rpm: 10, effort: false, thinking: false }),
  // Test hook: send Bedrock calls to this URL instead of AWS (test/fallback.test.js).
  llmEndpoint: (process.env.LLM_ENDPOINT || '').trim(),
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
  // USD per 1M tokens (Bedrock list prices, global profiles, Dec 2026): input, cache read, output, cache write (5 min).
  // Opus 4.6 and Sonnet 4.6 bill their whole 1M window at these rates. MODEL_PRICES overrides or adds models as JSON.
  prices: {
    'anthropic.claude-opus-4-6-v1': [5, 0.5, 25, 6.25],
    'anthropic.claude-sonnet-4-6': [3, 0.3, 15, 3.75],
    'anthropic.claude-haiku-4-5-20251001-v1:0': [1, 0.1, 5, 1.25],
    'xai.grok-4.6': [2.2, 0.55, 6.6],
    'xai.grok-4.3': [1.25, 0.2, 2.5],
    'gpt-6.2-sol': [2, 0.1, 10],
    'gpt-6.1-terra': [1, 0.05, 5],
    'gpt-6-luna': [0.1, 0.01, 0.5],
    ...(() => { try { return JSON.parse(process.env.MODEL_PRICES || '{}'); } catch { return {}; } })(),
  },

  dbPath: process.env.DB_PATH || './data/bot.db',
  // Where this copy runs, in a few words, for "how do you work". Empty: the prompt works it out.
  hostLabel: (process.env.BOT_HOST_LABEL || '').trim(),
  // What changed, for people who remember an older setup (the archive is full of answers about it).
  hostNote: (process.env.BOT_HOST_NOTE || '').trim(),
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
    backend: ['local', 'safari-preview', 'notte'].includes(process.env.BROWSER_BACKEND) ? process.env.BROWSER_BACKEND : 'agentcore',
    localRoot: (process.env.BROWSER_LOCAL_ROOT || '').trim(),
    previewDriver: (process.env.BROWSER_PREVIEW_DRIVER || '').trim(),
    previewWindowTool: (process.env.BROWSER_PREVIEW_WINDOW_TOOL || '').trim(),
    // The headless macOS VM Preview runs in: an SSH config file, the VM's name there, and the capture tool inside it.
    // previewVmTool starts it. previewVmIdleMin 0 keeps it on all day with Safari open and waiting; any other number shuts
    // it down after that many quiet minutes.
    previewVmTool: (process.env.BROWSER_PREVIEW_VM_TOOL || '').trim(),
    previewVmIdleMin: num(process.env.BROWSER_PREVIEW_VM_IDLE_MIN, 5),
    previewVmSsh: (process.env.BROWSER_PREVIEW_VM_SSH || '').trim(),
    previewVm: (process.env.BROWSER_PREVIEW_VM || 'elon-browser').trim(),
    previewVmWindowTool: (process.env.BROWSER_PREVIEW_VM_WINDOW_TOOL || '/usr/local/bin/preview-window').trim(),
    previewAccess: process.env.BROWSER_PREVIEW_ACCESS === 'owner' ? 'owner' : 'everyone',
    previewProxyPort: num(process.env.BROWSER_PREVIEW_PROXY_PORT, 17645),
    queueMin: num(process.env.BROWSER_QUEUE_MIN, 6),
    previewSignins: (process.env.BROWSER_PREVIEW_SIGNINS || '').trim(),
    localViewPort: num(process.env.BROWSER_LOCAL_VIEW_PORT, 0),
    localOwnerId: (process.env.BROWSER_LOCAL_OWNER_ID || '').trim(),
    // Notte (browser-notte.js): a cloud Chrome per requester and channel, over CDP. The key also serves web search.
    notte: {
      apiKey: (process.env.NOTTE_API_KEY || '').trim(),
      apiUrl: (process.env.NOTTE_API_URL || 'https://api.notte.cc').trim(),
      country: (process.env.NOTTE_PROXY_COUNTRY ?? 'us').trim().toLowerCase(), // residential exit; empty for none
      maxMinutes: num(process.env.NOTTE_MAX_MINUTES, 60),
    },
    region: process.env.BROWSER_REGION || process.env.AWS_REGION || 'us-east-2',
    browserId: (process.env.BROWSER_ID || '').trim(),
    profileId: (process.env.BROWSER_PROFILE_ID || '').trim(),
    width: num(process.env.BROWSER_WIDTH, 1280),
    height: num(process.env.BROWSER_HEIGHT, 800),
    // AgentCore closes a session by itself after this long (8 h is its maximum); the shared computer renews before that.
    sessionTimeoutSec: num(process.env.BROWSER_SESSION_TIMEOUT_SEC, 28800),
    maxSteps: num(process.env.BROWSER_MAX_STEPS, 80),
    maxMinutes: num(process.env.BROWSER_MAX_MINUTES, 20),
    // The shared computer stays on this long without a task (tabs and the page a follow-up means stay put); a second
    // session opened while it was busy closes after extraKeepOpenMin.
    keepOpenMin: num(process.env.BROWSER_KEEP_OPEN_MIN, 360),
    extraKeepOpenMin: num(process.env.BROWSER_EXTRA_KEEP_OPEN_MIN, 10),
    maxTokens: num(process.env.BROWSER_MAX_TOKENS, 4096),
    handoffMin: num(process.env.BROWSER_HANDOFF_MIN, 8),
    maxConcurrent: num(process.env.BROWSER_MAX_CONCURRENT, 4),
    perUserDaily: num(process.env.BROWSER_PER_USER_DAILY, 30),
    dailyMax: num(process.env.BROWSER_DAILY_MAX, 300),
    // The model that drives it: main (Claude Opus 4.6, with Anthropic's computer-use tool) by default.
    tier: process.env.BROWSER_TIER === 'bulk' ? 'bulk' : 'main',
    effort: process.env.BROWSER_EFFORT ?? 'medium',
    // Puzzles and dense pages can take the model a couple of minutes to think through.
    modelTimeoutMs: num(process.env.BROWSER_MODEL_TIMEOUT_MS, 180_000),
    fps: num(process.env.BROWSER_LIVE_FPS, 3),
    // The public page for Preview runs (deploy/live-worker): live while it works, a sped-up replay after. The secret signs
    // its links and is the same on the Worker. Without ffmpeg the page keeps the steps and the last screen, no video.
    shareUrl: (process.env.LIVE_SHARE_URL || '').trim(),
    shareSecret: (process.env.LIVE_SHARE_SECRET || '').trim(),
    shareDir: (process.env.BROWSER_LIVE_DIR || '').trim() || path.join(tmpdir(), 'elon-live'),
    ffmpeg: (process.env.BROWSER_FFMPEG || '').trim(),
    liveFps: num(process.env.BROWSER_WINDOW_FPS, 5),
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
    MTS_ROLE_ID: cfg.mtsRoleId, LLM_MODEL: cfg.llm.model,
  })) if (!v) missing.push(k);
  if (missing.length) throw new Error(`Missing env: ${missing.join(', ')}`);
}

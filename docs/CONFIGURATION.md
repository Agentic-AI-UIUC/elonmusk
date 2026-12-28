# Configuration

All settings are environment variables (`src/config.js`). They're split across two files so secrets never sit next to the rest:

| File | In git | Holds | Template |
|-|-|-|-|
| `.env` | no | secrets for local runs, and your own server's ids | `.env.example` |
| `deploy/bot.env` | yes | the club's live server ids, model settings and limits | itself: edit it in a fork |
| `deploy/smol/bot.env` | yes | the live host's settings, read after `deploy/bot.env`: models, browser, paths | itself |
| `deploy/deploy.env` | no, optional | for the older AWS setup: your AWS CLI profile, if it isn't the default (the club's AWS settings are in `deploy/env.sh`) | `deploy/deploy.env.example` |

`npm run dev`, `npm run ask` and `npm run register:dev` load `deploy/bot.env` and then `.env`, and the later file wins. In production, `deploy/smol/start.sh` loads `deploy/bot.env`, `deploy/smol/bot.env` and the machine's `secrets.env`, in that order. (The older AWS setup used systemd and SSM Parameter Store.)

## Discord application

1. Create an application at https://discord.com/developers/applications and add a bot user. Its application id is `DISCORD_APP_ID` and its token is `DISCORD_TOKEN`.
2. Under Bot, turn on the Server Members and Message Content privileged intents. The other intents the bot uses (guilds, messages, scheduled events, moderation, voice states, reactions, expressions, invites) need no approval.
3. Invite it with the `bot` and `applications.commands` scopes and permissions `2842643328789751`:

   ```
   https://discord.com/oauth2/authorize?client_id=<DISCORD_APP_ID>&scope=bot%20applications.commands&permissions=2842643328789751
   ```

   That integer is: Create Invite, Kick, Ban, Manage Channels, Manage Server, Add Reactions, View Audit Log, View Channels, Send Messages, Manage Messages, Embed Links, Attach Files, Read Message History, Use External Emojis, Connect, Mute, Deafen and Move Members, Manage Nicknames, Manage Roles, Manage Webhooks, Manage Expressions, Create Expressions, Manage and Create Events, Manage Threads, Create Public and Private Threads, Send Messages in Threads, Moderate Members (timeouts), Send Polls and Pin Messages. Without the admin ones it still answers questions, and the admin tools tell the operator which permission is missing along with this link (`src/admin.js` `BOT_PERMISSIONS`).
4. Move the bot's role above every role it should hand out or moderate. It can't touch roles above its own.
5. It only reads channels its role can see. Give it access to every channel it should know about, including the internal categories.
6. Register the slash commands as guild commands: `npm run register:dev` locally, or `deploy/deploy.sh --register` in production. Run it again whenever `src/command-defs.js` changes.

The bot serves one server. It ignores every guild except `GUILD_ID`.

## Environment variables

### Secrets

| Variable | Required | Purpose |
|-|-|-|
| `DISCORD_TOKEN` | yes | bot token |
| `GITHUB_TOKEN` | no | enables `github_search` code search; public repo reads work without it |
| `NOTION_TOKEN` | no | a Notion web session (`token_v2`) for Notion edits (`notion_find`, `notion_edit`). Without it the bot still reads public Notion docs. On the server it comes from SSM `/elon-musk-bot/NOTION_TOKEN` |

### Notion edits

| Variable | Default | Purpose |
|-|-|-|
| `NOTION_ACT_AS` | (the only account) | email of the Notion account the bot acts as when the `NOTION_TOKEN` session holds several. It never acts as any other |
| `NOTION_WRITE` | `true` | `false` keeps live Notion reads and turns edits off |

The account needs edit access to the docs (shared with it, or a public link that allows editing). Edits go through Notion's internal web API (`app.notion.com/api/v3`), the same calls its web app makes; property changes use the `updateBlockPropertyValue` operation Notion has required since late 2026. `node scripts/notion-live-test.js <scratch page link>` runs every edit and its undo against a page you own.

### Browser

The live bot uses Notte:

| Variable | Default | Purpose |
|-|-|-|
| `BROWSER_BACKEND` | `agentcore` | `notte` for a Notte cloud browser per person and channel; `safari-preview` and `local` run on a Mac |
| `NOTTE_API_KEY` | (off) | secret. Also turns on Notte's web search |
| `NOTTE_PROXY_COUNTRY` | `us` | country the browser appears from; empty for no proxy |
| `NOTTE_MAX_MINUTES` | `60` | Notte closes a session after this long whatever the bot does |
| `BROWSER_PREVIEW_SIGNINS` | (none) | folder with the saved sign-ins of the bot's own accounts |
| `BROWSER_BACKUP_MODEL`, `BROWSER_BACKUP_BASE_URL`, `BROWSER_BACKUP_API_KEY` | (none) | a second vision model for the driver |

The AgentCore browser ([BROWSER.md](BROWSER.md)) turns on when `BROWSER_ID` is set; the live page needs `LIVE_VIEW_URL`, `LIVE_VIEW_SECRET` and `LIVE_BUCKET` too. AWS credentials come from the usual chain (the instance role on the server).

| Variable | Default | Purpose |
|-|-|-|
| `BROWSER_ID` | (off) | the AgentCore custom browser id |
| `BROWSER_PROFILE_ID` | (none) | AgentCore browser profile: cookies and logins load at session start and save after every task |
| `BROWSER_ENABLED` | `true` | `false` hides the tool |
| `BROWSER_REGION` | `AWS_REGION`, else `us-east-2` | where the browser lives |
| `BROWSER_WIDTH`, `BROWSER_HEIGHT` | `1920`, `1080` | the browser's screen |
| `BROWSER_SESSION_TIMEOUT_SEC` | `3600` | AgentCore closes a session after this long whatever the bot does |
| `BROWSER_MAX_STEPS` | `60` | driver turns per task |
| `BROWSER_MAX_MINUTES` | `15` | wall time per task |
| `BROWSER_KEEP_OPEN_MIN` | `10` | how long a channel's session stays open after a task, for follow-ups |
| `BROWSER_HANDOFF_MIN` | `8` | how long it waits for a person who was handed the browser |
| `BROWSER_MAX_CONCURRENT` | `4` | sessions open at once |
| `BROWSER_PER_USER_DAILY` | `30` | runs per person per day; operators are exempt |
| `BROWSER_DAILY_MAX` | `300` | runs per day for the whole server |
| `BROWSER_TIER` | `main` | model tier that drives it (`main` reads screenshots; `bulk` is cheaper) |
| `BROWSER_EFFORT` | `medium` | reasoning effort for the driver |
| `BROWSER_MODEL_TIMEOUT_MS` | `180000` | per model call, before falling back |
| `BROWSER_LIVE_FPS` | `3` | most frames a second uploaded to the live page |
| `LIVE_SHARE_URL`, `LIVE_SHARE_SECRET` | (none) | live page and replays for the Safari backend: see [deploy/live-worker](../deploy/live-worker/README.md) |
| `BROWSER_FFMPEG` | (none) | path to ffmpeg, for the replay video |
| `BROWSER_PREVIEW_VM_IDLE_MIN` | `5` | Safari backend: quiet minutes before its VM shuts down; `0` keeps it on with Safari open (see [deploy/mac](../deploy/mac/README.md)) |
| `LIVE_VIEW_URL` | (none) | the live-view Lambda's function URL |
| `LIVE_VIEW_SECRET` | (secret) | HMAC key for live links, shared with the Lambda. On the server it comes from SSM `/elon-musk-bot/LIVE_VIEW_SECRET` |
| `LIVE_BUCKET` | (none) | the bucket the frames go to (`fetch-secrets.sh` sets it from the account id) |

### Server

| Variable | Required | Default | Purpose |
|-|-|-|-|
| `GUILD_ID` | yes | | the one server the bot serves |
| `DISCORD_APP_ID` | yes | | application id (command registration, invite link) |
| `MTS_ROLE_ID` | yes | | the internal team role; its members get internal mode |
| `MTS_CATEGORY_IDS` | | | hint only: which internal channels hold MTS context. Who can ask where comes from live Discord permissions |
| `MTS_CHANNEL_IDS` | | | extra internal channels outside those categories |
| `PUBLIC_CHANNEL_IDS` | | | hint only. Any channel @everyone can read is public; any other channel the bot can read is internal |
| `IGNORE_CHANNEL_IDS` | | | channels (and their threads) the bot never answers in |
| `CATCHUP_MINUTES` | `30` | | on restart or newly gained access, answer unanswered pings from this many minutes back |
| `CANON_CHANNEL_IDS` | | | channels whose messages rank first in search (announcements, role descriptions, project lists) |
| `ADMIN_ROLE_IDS`, `ADMIN_USER_IDS` | | | bot admins: `/fact set`, `/fact delete`, `/bot ...`. Anyone with Manage Server also counts. |
| `OPERATOR_ROLE_IDS`, `OPERATOR_USER_IDS` | | | who may give server-admin orders in chat (moderation, roles, channels and the rest) |
| `ADMIN_CONTACTS` | | `a server admin` | who the bot names, without pinging, when it lacks a Discord permission (e.g. `"Ada or Grace"`; quote values with spaces) |
| `STAFF_CHANNEL_HINT` | | `a staff channel` | where the bot suggests taking a long admin audit asked for in a public channel |
| `INFO_CHANNEL_NAMES` | | `information,about,rules,roles,faq` | small info channels whose full text goes into every prompt |
| `LOG_CHANNEL_ID` | | | channel that gets a line for every answer |
| `GITHUB_ORG` | | `Agentic-AI-UIUC` | org the `github_*` tools read |
| `BOT_TZ` | | `America/Chicago` | timezone for reminders, summaries and "today" |

The bot answers only in public and internal places. A channel in neither list gets silence, and that includes private staff channels: put them in an internal category or in `MTS_CHANNEL_IDS`. Inside internal places, whoever can read the channel may ask, and the answer is scoped to that channel's readers (see [ARCHITECTURE.md](ARCHITECTURE.md#privacy-model)).

### Models

The live bot uses OpenAI with a backup on Nebius. Any tier takes an OpenAI-compatible address:

| Variable | Purpose |
|-|-|
| `LLM_BASE_URL`, `BULK_BASE_URL`, `FALLBACK_BASE_URL` | the address, e.g. `https://api.openai.com/v1`. Unset means Claude on Bedrock |
| `LLM_API_KEY`, `BULK_API_KEY`, `FALLBACK_API_KEY` | secret. The last two default to the first |
| `LLM_API` (and `BULK_API`, `FALLBACK_API`) | `responses` or `chat`. OpenAI's address picks `responses` by itself, everything else `chat` |
| `BOT_HOST_LABEL`, `BOT_HOST_NOTE` | where this copy runs and what changed, in words, for when people ask the bot |

With no address set, the models are Anthropic's Claude on Amazon Bedrock, called through Bedrock's native `InvokeModel` API with the AWS SDK, so the credentials are the usual AWS ones (the instance role on the server, your AWS profile locally); there is no API key. Three tiers: `main` (Claude Opus 4.6) writes every answer, runs every command and drives the browser; `bulk` (Claude Sonnet 4.6) runs the memory layer, the fact-check and the background jobs; `fallback` (Claude Haiku 4.5) is the last resort. [ARCHITECTURE.md](ARCHITECTURE.md#the-layers) explains the split.

Each model is called through lanes, one per source region and profile type (`us.` or `global.` cross-region inference profile), because Bedrock's per-minute quotas are per model, per region and per profile type. The client spreads calls over the lanes and skips a throttled one for 30 seconds.

| Variable | Default | Purpose |
|-|-|-|
| `LLM_MODEL` | `anthropic.claude-opus-4-6-v1` | main model (Bedrock model id, without the `us.`/`global.` prefix) |
| `LLM_MAX_TOKENS` | `16000` | max output tokens, thinking included |
| `LLM_TIMEOUT_MS` | `120000` | per-call timeout before the next model in the chain |
| `LLM_CONTEXT_TOKENS` | `1000000` | main model's window; bigger prompts skip it |
| `LLM_RPM` | `5` | requests a minute per lane (the account's applied quota) |
| `LLM_VISION` | `true` | send image attachments to the main model |
| `LLM_REASONING_MTS`, `LLM_REASONING_PUBLIC` | `medium`, `low` | effort when no route sets one. `low` answers straight away; `medium` and `high` turn on adaptive thinking |
| `LLM_US_REGIONS` | `us-east-2,us-east-1,us-west-2,us-west-1` | regions whose `us.` profile is a lane |
| `LLM_GLOBAL_REGIONS` | those four plus `eu-west-1,eu-central-1,ap-northeast-1,ap-southeast-1,ap-southeast-2` | regions whose `global.` profile is a lane |
| `BULK_MODEL` | `anthropic.claude-sonnet-4-6` | bulk model |
| `BULK_MAX_TOKENS`, `BULK_TIMEOUT_MS`, `BULK_CONTEXT_TOKENS`, `BULK_RPM` | `16000`, `150000`, `1000000`, `10` | |
| `FALLBACK_MODEL` | `anthropic.claude-haiku-4-5-20251001-v1:0` | fallback model (no effort setting or thinking) |
| `FALLBACK_MAX_TOKENS`, `FALLBACK_TIMEOUT_MS`, `FALLBACK_CONTEXT_TOKENS` | `8000`, `60000`, `200000` | |
| `BULK_US_REGIONS`, `BULK_GLOBAL_REGIONS` (and `FALLBACK_...`) | the `LLM_` lists | per-tier lane lists |
| `LLM_LABEL`, `BULK_LABEL`, `FALLBACK_LABEL` | from the model id | the name the bot gives when asked what it runs on |
| `ROUTE_TIERS` | | moves kinds of asks to Sonnet, e.g. `banter:bulk`. Kinds: banter, lookup, recall, research, admin, task, web, code, image, general. Default: everything on main |
| `BANTER_TIMEOUT_MS` | `25000` | a banter call slower than this goes to the next model |
| `RECALL_ENABLED` | `true` | the memory layer (`deep_recall`: one full-history read when search isn't enough) |
| `RECALL_MAX_CHARS` | `2600000` | cap on the corpus a read sends; the oldest messages drop first |
| `RECALL_EFFORT` | `low` | effort for the read |
| `RECALL_TIMEOUT_MS` | `75000` | |
| `RECALL_DAILY_MAX` | `400` | full-history reads per day across everyone |
| `VERIFY_ENABLED` | `true` | the fact-check pass (team channels, plus any reply that claims an action) |
| `VERIFY_EFFORT` | `low` | |
| `VERIFY_TIMEOUT_MS` | `15000` | a check that takes longer is skipped and the reply goes out |
| `MODEL_PRICES` | | JSON of USD per 1M tokens `[input, cache read, output, cache write]` per model id, for the cost columns in `usage_log` |
| `LLM_ENDPOINT` | | test hook: send every Bedrock call to this URL (the tests' fake Bedrock) |

IAM: the instance role needs `bedrock:InvokeModel` on `arn:aws:bedrock:*:<account>:inference-profile/us.anthropic.claude-*` and `.../global.anthropic.claude-*`, and on `arn:aws:bedrock:*::foundation-model/anthropic.claude-*` (a cross-region profile routes to the foundation model in other regions).

### Limits

| Variable | Default | Purpose |
|-|-|-|
| `PER_USER_DAILY_LIMIT` | `250` | questions per day for MTS members, wherever they ask |
| `PUBLIC_PER_USER_DAILY_LIMIT` | `100` | questions per day for everyone else |
| `DAILY_TOKEN_BUDGET` | `5000000` | tokens per day across everyone; `0` turns the cap off |
| `MAX_TOOL_ROUNDS` | `16` | tool rounds per answer in public places |
| `MAX_TOOL_ROUNDS_MTS` | `18` | tool rounds per answer in internal places |
| `MTS_ARCHIVE_MAX_CHARS` | `600000` | cap on the internal archive in the prompt; the oldest messages drop first |

Bot admins are exempt from the per-user limits. `/bot reset-limits` clears today's counts.

### Storage and jobs

| Variable | Default | Purpose |
|-|-|-|
| `DB_PATH` | `./data/bot.db` | SQLite database |
| `MODEL_CACHE_DIR` | `models/` next to the database | where the embedding model is downloaded (about 33 MB, fetched from Hugging Face on first run) |
| `MEMORY_DISABLED` | | `1` turns off semantic memory (no model download, keyword search only) |
| `SUMMARY_HOUR` | `3` | local hour after which nightly summaries and briefings run |
| `DIGEST_WEEKDAY` | `1` | weekly digest day (0 = Sunday); the digest is off until `/bot digest` sets a channel |
| `DIGEST_HOUR` | `9` | weekly digest hour |
| `LEARNING_DISABLED` | | `1` turns off self-improvement (no lessons or code issues) |
| `LEARN_INTERVAL_HOURS` | `3` | how often the bot reviews feedback from MTS and exec |
| `MAX_LESSONS_PER_SCOPE` | `20` | active lessons kept per place; the oldest extras retire |

### Test scripts only

| Variable | Used by | Purpose |
|-|-|-|
| `PROD_GUILD_ID` | `admin-live-test.js`, `admin-plus-live-test.js` | the real server's id, so these destructive tests refuse to run there |
| `OPERATOR_ID` | the same two | your user id in the throwaway test server |
| `EXEC_CHANNEL_ID` | `place-test.js` | optional private channel to print a channel map for |
| `TEST_DB` | `test-memory.js` | copy of a real database (default `data/local-test.db`) |
| `ONLY` | `test-agent.mjs` | run a single test case by number |

## Knowledge files

`knowledge/` holds what the bot knows about the club beyond Discord itself.

- `structure.md`: how the club is organized now (board, FDE levels, the member role, joining, applications), written from the club's public restructure announcement and #role-description, with exact quotes and what's not announced yet. It goes into every prompt as the CLUB STRUCTURE block, ahead of the website text. Update it when the club posts changes; until then the live #announcements and #role-description posts win over it.
- `club.md`: public text from the club website and GitHub. It goes into every prompt as the CLUB block (first 9,000 characters). It's in git, since everything in it is already public on the website and GitHub.
- `internal-notes.md`: optional maintainer notes for internal places only (MTS and staff channels), such as which internal doc tracks tasks. It's MTS and exec context, so it's gitignored; see `internal-notes.example.md`.
- `people.json`: the people directory, mapping Discord ids to real names, club roles, nicknames and LinkedIn URLs. It powers the PEOPLE block, real-name mentions ("Ada (@adalove)") and name-to-ping matching.
- `people.linkedin.json`: public LinkedIn summaries (headline, education, experience, projects, awards), matched to `people.json` by LinkedIn URL or name.

The two people files hold members' personal data, so they're gitignored. The formats are in `knowledge/people.example.json` and `knowledge/people.linkedin.example.json`. The bot runs fine without them and just knows people by their Discord names.

Docs linked in the server and member profiles are built automatically into the database (`scripts/build-knowledge.js` forces a rebuild).

## Club-specific text

The code is generic. These files hold text written for Agentic AI @ UIUC, so change them if you run the bot for another server:

- `src/prompt.js`: the persona and the house rules (example answers use placeholder names like Ada and Grace)
- `src/voice.js`: the voice guide measured from Elon's real posts
- `src/briefing.js`: the briefing prompts name the club
- `src/presence.js`: the X account (`HANDLE`) and the topic filter for the status
- `knowledge/club.md`, plus `knowledge/internal-notes.md` and the people files (both gitignored)
- the ids and `ADMIN_CONTACTS`, `STAFF_CHANNEL_HINT`, `INFO_CHANNEL_NAMES` in `deploy/bot.env`, and the AWS names in `deploy/env.sh`
- `GITHUB_ORG`

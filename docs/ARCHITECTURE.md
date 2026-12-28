# How the bot works

A single Node process (`src/index.js`) holds one Discord gateway connection, keeps a SQLite copy of the server, and answers questions through a small stack of model layers that can call tools. There is no build step and no separate worker: background jobs run on timers inside the same process.

## From a message to an answer

1. Trigger. `index.js` passes a message on only when it @mentions the bot (or the bot's managed role) or replies to one of the bot's messages. Slash commands go through `commands.js`; buttons and menus from panels, giveaways and tickets go to `admin-plus.js`.
2. Gate (`answer.js`, `access.js`). `modeForChannel` decides if the channel is a public channel (`PUBLIC_CHANNEL_IDS`), an internal one (`MTS_CATEGORY_IDS`, `MTS_CHANNEL_IDS`, and their threads), or neither. If neither, the bot stays silent. In internal places the asker has to be an MTS member or someone who can read that channel. Then the paused flag and the daily limits are checked (per user, plus an optional global token budget).
3. Place (`place.js`). `placeFor(channel)` works out exactly who can read the channel the answer will land in, and from that, which channels the answer may draw on. See the privacy model below.
4. Route (`router.js`). The router sorts the ask and picks its path. See [The layers](#the-layers).
5. Context (`answer.js`). The channel's recent conversation, the reply chain or the whole thread, image attachments (sent to the model only if it supports vision), and notes for special cases, such as an operator asking for admin work.
6. Prompt (`prompt.js`). Static persona and rules first, then slow-changing knowledge blocks, then the per-question details last, so the long prefix stays cacheable. The fast path (banter, code, web, images) drops the long knowledge blocks. The knowledge blocks are PEOPLE, CLUB, SERVER ROLES, SERVER REGULARS, CLUB EVENTS & ANNOUNCEMENTS, the briefings, and in internal places the full archive of internal messages (`archive.js`). After those come PLACE, CHANNEL MAP, ADMIN (operators only) and SCHEDULED REMINDERS.
7. Agent loop (`agent.js`, `llm-client.js`). The writer model gets the tool list for this place and may call tools for the route's number of rounds. Read-only tools in one round run in parallel; identical action calls inside one answer run once, and one answer posts at most once in a given channel or thread. On the last round the tools are removed and the model is told to answer with what it found. Replies that claim the bot did something are checked against what the tools actually did, then the fact-check reads the draft.
8. Post-processing (`answer.js`). Archive refs like `[m123]` become Discord jump links (`archive.js`), and links to messages the bot has never seen are dropped. The link check (`links.js`) compares every URL with this answer's evidence: a near miss of a real one (a dropped or swapped character) gets the real URL back, and a jump link to a message that doesn't exist is dropped. The tier guard (`guard.js`) removes any link or channel name the audience can't open. `@Name` and known real names become user mentions, capped, and never roles, @everyone or @here (`roster.js`). Then math is rendered (`math.js`), the text is split at 1,900 characters, and the reply goes out with an explicit mention allowlist and embeds suppressed. Discord's "Elon Musk is typing..." shows while it works. Each answer writes a `usage_log` row (route, tokens, cached tokens, cost, and every layer's model, tokens and time) and, if configured, a line in `LOG_CHANNEL_ID`.

`scripts/ask.js` runs steps 2 to 8 against the real database without posting anything, and prints the route, the memory read, the fact-check verdict and each layer's cost. Use it to test prompt or tool changes. `scripts/eval.js` does the same for a whole question set and `scripts/eval-judge.js` grades two runs side by side.

## The layers

Each ask goes through up to six layers. The router decides which ones run, so a joke comes back in a few seconds and a question about what the team decided last month can pull in the whole history.

| Layer | Model | What it does |
|-|-|-|
| Router (`router.js`) | none, rules only | Sorts the ask into banter, lookup, recall, research, admin, task, web, code, image or general. That picks the writer model, its reasoning effort and tool rounds, the prompt size, and whether the fact-check runs. News about an outside company ("did starship fly this week") goes to the web path with the slim prompt, even in the team channels. No model call, so it adds no time. |
| Writer (`agent.js`) | Claude Opus 4.6 | Plans, calls tools (search, Discord reads, docs, web, reminders, admin, its browser) and writes the reply. Banter, code, web and image asks get a slim prompt without the long knowledge blocks. Effort follows the route: banter answers straight away, research and code think first (adaptive thinking). |
| Memory (`recall.js`, the `deep_recall` tool) | Claude Sonnet 4.6, 1M-token window | Reads every message the audience of this place can see in one pass and returns the messages that answer the question, quoted with dates and jump links, newest decision first. The writer calls it when the knowledge blocks, the archive and a search or two don't settle a question about the server's past. |
| Fact-check (`verify.js`) | Claude Sonnet 4.6 | In MTS and exec places, on any reply that claims an action, and on a public history answer that puts a title on a person ("Ada is FDE I"), it reads the draft next to an evidence pack: the small knowledge blocks whole (club structure, roles, the place, the channel map, events, reminders), the lines of the archive, briefings, docs and people that share a name, number, channel, ref or quote with the draft, plus the tool results, live server state, the memory evidence, the recent chat and past lessons. A flag stands only if the evidence contradicts the draft, an action has no tool result behind it, a made-up link or quote shows up, a channel the audience can't read is named, or the bot calls itself a bot. The writer gets one pass to fix what holds up. |
| Link check (`links.js`) | none | Deterministic. Every URL in the reply must come from the answer's evidence. A copy that is off by a character or two becomes the real URL, a jump link to a message that doesn't exist is dropped (its label stays), and unknown links are logged. Code is left alone. |
| Tier guard (`guard.js`) | none | Last step, deterministic: drops jump links, channel mentions and #names of channels the audience can't read, and turns a link labeled with its own URL into a plain link, since Discord shows those as raw markdown. Code is left alone. |

Why this split. The Dec 10 eval ran 64 questions (42 real asks from the server plus probes for persona, leaks, vague references, dates, commands, web and code) through each version, with a judge model that had read the whole history the audience could see grading every answer blind on correctness, sources, voice and length. Two findings still shape the design:

- Reading the full history takes 20 to 40 seconds even when it is cached. When every history question waited for that read, the median recall answer took 30 seconds. On demand, the median fell to about 7 seconds with better scores, because most answers were already in the knowledge blocks, the archive or one search.
- A fact-check that flagged anything "unsupported" rewrote true answers out (a real channel, a real builder, a real request), since it sees less than the writer. It now acts only on contradictions, unbacked actions, invented links or quotes, leaks and wrong claims about the bot itself.

Models. Until Dec 17, 2026 the bot ran on xAI's Grok 4.3 and 4.6 through Bedrock's OpenAI-compatible endpoint. An audit of all 270 answers it had given (Dec 8 to 17) found the voice drifting into assistant prose and catchphrases, invented browser claims and games played on the wrong site, so it moved to Anthropic's Claude on Bedrock's native API (`src/llm-client.js`, `InvokeModel` with the Messages format). The callers still speak the OpenAI chat shape; the client translates both ways, so tool calls, images, thinking and caching work without touching them.

Since Dec 27, 2026 the live bot runs on OpenAI, set in `deploy/smol/bot.env`. GPT-6 takes function tools together with reasoning only on the Responses API, so `src/llm-responses.js` translates to and from that; nothing is stored on OpenAI's side. Every other address with a `BASE_URL` is called as chat completions. The backup is on a different provider on purpose, so one company's outage doesn't silence the bot.

| Tier | Live bot | Used for |
|-|-|-|
| main | GPT-6.2 Sol (OpenAI) | every answer and command, the browser driver |
| bulk | GPT-6 Luna (OpenAI) | the memory read, the fact-check, briefings, profiles, the learning review, summaries |
| fallback | Kimi K3 (Nebius) | when OpenAI is down, slow or out of credit |

The rest of this section describes the built-in defaults, Claude on Bedrock, which still work when no `BASE_URL` is set.

| Tier | Model | Used for |
|-|-|-|
| main | Claude Opus 4.6 | every answer and command, the browser driver |
| bulk | Claude Sonnet 4.6 | the memory read, the fact-check, briefings, profiles, the learning review, summaries |
| fallback | Claude Haiku 4.5 | last resort when both are unavailable |

`ROUTE_TIERS` moves any kind of ask to Sonnet without a code change ("banter:bulk").

Lanes. Bedrock's per-minute limits are per model, per region and per profile type (`us.` or `global.`). The client keeps a lane for each pair it can use (`LLM_US_REGIONS`, `LLM_GLOBAL_REGIONS`; 13 lanes on the club's account) and spreads calls over them: it tracks each lane's calls in the last minute, skips a throttled lane for 30 seconds and a lane that refuses the model for 10 minutes. On Dec 17, 2026 the account's applied quota for Opus 4.6 was 5 requests a minute per lane, so about 65 a minute in total.

Fallbacks. The writer's chain is Opus, then Sonnet, then Haiku. A model that times out is skipped at once instead of retried, and a prompt too big for a model's window skips that model. The fact-check is one call with a 15-second deadline and no chain: if it can't run, the reply goes out unchecked instead of late. If every model fails, the bot says it hit an error and to try again, so it never goes quiet.

Caching. The system prompt is split at fixed points (`CACHE_MARK`): the static rules and voice first, then the slow-changing knowledge, then the per-question tail (lessons, the place, the asker, the real posts picked for this message, the time). Claude caches the tools, the first two parts and the conversation so far, so a follow-up in the same place reads most of its 40K to 130K-token prompt from cache at a tenth of the input price.

Privacy. Every layer gets only what the place allows. The memory corpus is built from the place's visibility, the same rule as the archive, so a public ask reads a public corpus with its own cache id. The fact-check's evidence pack is cut from the writer's place-scoped prompt (a test checks that every line in it comes from that prompt), and it flags any mention of a channel the audience can't read. The tier guard removes whatever slips past. `test/guard.test.js` and `test/layers.test.js` plant marker text in each tier and check that public asks can't reach MTS or exec text through any layer or cache, and the eval's leak check compares every answer with text that exists only in channels its audience can't read.

Learning. Lessons from feedback go into the writer's prompt and into the fact-check, which flags a repeat. Each answer's episode records the route it took and what the fact-check caught, so the review job can tell which paths miss. Every answer's `usage_log` row has its route, cost, cached tokens and each layer's model, tokens and time.

## The voice (`voice.js`)

The voice guide comes from 677 of Elon's own X posts (Sep 26 to Dec 9, 2026; authorship checked post by post, reposts and political posts left out) and from quotes checked against their sources: first principles, "the best part is no part", the five-step algorithm, "if a schedule is long, it's wrong". The numbers drive the rules. His median post is 3 words, a third are one word ("True" 55 times, "Yes" 28, "Exactly" 12), short posts never end in a period, and he never posts a bare "No". Twenty-two real posts sit in the prompt as rhythm examples, labeled as old posts and never news. Original example lines go in a pool. Each answer sees six: up to three whose situation fits the message (a jab at one of his companies gets comeback lines, "tell me a joke" gets joke lines), the rest at random so the bot doesn't repeat itself. The guide's length numbers describe how he reacts; a real question still gets the specifics that make it checkable (who, the date, the exact words, the link). Substance comes first; in the team channels accuracy beats jokes.

## Privacy model

The rule: a source channel S may be used in place X only if everyone who can read X can also read S. Nothing in an answer is then news to anyone who sees it.

That gives three tiers, each one above the last. Context flows down a tier, never up: exec can draw on MTS and public channels, MTS can draw on public ones, and #general gets public content only.

| Tier | Where the question is asked | Audience | What the answer may use |
|-|-|-|-|
| Public | #general and other public channels | everyone | channels @everyone can read |
| MTS | an internal team channel | the MTS role | MTS channels + public |
| Exec / private | a private staff channel, such as an exec channel | the named people who can open it | that channel + whatever all of them can read |
| Exec / private | a private thread | its members | the thread itself + whatever all of them can read |

Exec isn't on a config list. A channel is in the top tier because its live permissions shut out part of the MTS role, so a new staff channel lands there on its own. The prompt names the tier in its PLACE block. A post or reminder sent from exec to a lower tier carries only the words the asker asked for.

`place.js` computes this from live Discord permissions (role overwrites included), caches it for 90 seconds, and invalidates it when channels, roles or thread members change. Every read tool (`search_messages`, `read_channel`, `list_channels`, summaries, docs, memory) filters through the place's visibility. Private threads are never a source anywhere except inside themselves.

The same rule covers derived data:

- Docs (`docs.js`) remember every channel a link was posted in, and a doc is usable in a place only if one of those channels is readable by that place's whole audience. Exec meeting notes stay in exec.
- Member profiles (`profiles.js`) have two scopes. The public scope is built only from public channels. The MTS scope adds channels every MTS member can read. Private channels never feed a profile.
- Briefings (`briefing.js`) are separate for public and MTS. Public places never get the MTS briefing or MTS summaries.
- Facts set with `/fact` have a scope: `public`, `mts`, or `private` (only the channel it was set in and places whose readers can all read that channel). The default is the tier of the channel it's set in, so a fact set in exec stays in exec.
- Notes people ask the bot to keep (`save_note`) remember the channel they were said in and only come back where that channel's readers already are.
- Lessons the bot learns (see Self-improvement) follow the same tiers.
- The admin log lists only actions requested from channels the current place's audience can read.
- `scope.js` holds these checks (`visibleFacts`, `visibleNotes`, `sourceAllowed`).
- Admin tool output in public channels hides the names of private channels (`admin.js` `visibleName`).

## Actions and admin

- `actions.js`: `post_message` and reminders. Every post is checked against the asker's own permissions in the target channel, so the bot can only post where the asker could. Targets resolve from "here", `#channel`, links, ids or thread names ("the standup thread in #project-x"). Reminders can be one-time or recurring, can ping only users, and are sent once even across restarts.
- `admin.js`: who counts as an operator (`OPERATOR_USER_IDS`, `OPERATOR_ROLE_IDS`), server info, cleanup reports, channels, threads, roles, moderation, auto-roles on join, and the admin log. Every action runs with an audit-log reason and is written to `admin_actions` with its before-state, so it can be undone. Destructive actions park in `admin_pending` and run when an operator says yes in the same channel within 15 minutes. Any operator may confirm, since any of them could have asked for it. A bare "yes" or "no" with no mention still reaches the bot while something is waiting in that channel. A yes never crosses channels, never confirms an action parked in the same answer, and `confirm_admin_action` refuses unless the current message actually reads as a yes (or a no, to cancel). When a name matches two things (a category and a channel), the asker's own words settle it ("under Information", "the category") before the bot asks back. Asking to delete or archive a "thread" that's really a channel just does it to the channel. Dry runs (`scripts/ask.js` without `--live yes`) park as `dry-pending` and can never be confirmed for real.
- The action-claim check in `agent.js` reads every "deleted #x" style claim in a reply and needs a tool result in the same answer showing that item done. A reply that asks for a "yes" when nothing is parked gets sent back to call the tool first. So does an operator getting "can't" for an admin ask when no admin tool was even tried. A bare reaction ("True") after the tools did something goes back for a report of what they returned, and a bare "None." or "No." to a real question goes back once for the answer with its specifics. Banter keeps its one-word replies. Assistant sign-offs ("Let me know if…" and the like) come off the end of a reply.
- Bans by name also find people who already left the server, through the name on their old messages (only when one account used it), and ban them by id.
- `admin-plus.js`: the MEE6/Dyno/Carl-bot parity tools. Warning cases with escalation, timed actions (temp bans, timed roles), lockdown, native AutoMod rules, role panels (buttons and menus), logging, announcements and polls, scheduled events, invites, emoji, giveaways, tickets, the audit log, server settings and the starboard.
- `browser.js`: Elon's own browser ([BROWSER.md](BROWSER.md)). `browser_task` starts or reuses a session for the channel (on Notte for the live bot, `browser-notte.js`), drives it with a model that reads the page tree and a screenshot each step, streams the screen and step log to the live page, hands the browser to the asker for logins and CAPTCHAs, checks the final report against every page it saw, and attaches the final screenshot to the reply. "Signed you up" and the like count as claims that need a browser run in the same answer.
- Roles the bot can hand out are limited to ones below its own top role that are not managed and not admin-bearing.

## Background jobs

| Job | Module | When |
|-|-|-|
| Index sweep (backfill every readable channel and thread), then live sync of creates, edits and deletes | `indexer.js` | at startup, then live |
| Reminders | `scheduler.js` | every 30 s |
| Nightly per-channel summaries and incremental briefings, with a full rebuild once a week | `scheduler.js`, `briefing.js` | after `SUMMARY_HOUR` (default 3 AM) |
| Weekly digest (if a digest channel is set with `/bot digest`) | `scheduler.js` | `DIGEST_WEEKDAY` at `DIGEST_HOUR` |
| Semantic memory: conversation windows embedded locally with bge-small (ONNX, q8, CPU) | `memory.js` | 60 s after start, then every 5 min |
| Docs linked in the server: fetched, cached, summarized | `docs.js` | 90 s after start, then every 3 h |
| Member profiles from people's own messages | `profiles.js` | 150 s after start, then every 12 h |
| Self-review of feedback in MTS and exec: lessons and code issues | `learning.js` | 240 s after start, then every `LEARN_INTERVAL_HOURS` (3) |
| Role and member roster | `roster.js` | at startup, every 6 h, and on member and role events |
| Auto-roles for people who joined while the bot was offline | `admin.js` | periodic sweep |
| Status: Elon's latest X post, or a public event teaser in the 24 h before it | `presence.js` | every 2 min |
| Timed admin actions, giveaways, starboard | `admin-plus.js` | timers |

## Self-improvement (`learning.js`)

Every few hours the bot rereads how its answers landed in the internal places (MTS channels, exec and other private channels, never #general). For each answer it collects the question, the reply, what its tools really did (`admin_actions`, `admin_pending`, reminders) and what people said in the 90 minutes after. It also picks up remarks about the bot made outside an answer ("elon should...", "the bot can't..."). It reviews each tier on its own with Grok at high reasoning and returns:

- Lessons. Short instructions to itself that go into the prompt under LESSONS FROM FEEDBACK, at most `MAX_LESSONS_PER_SCOPE` per place. Lessons from exec stay in exec and lessons from MTS stay in MTS and above. Only a lesson with no club content at all (no names, channels, links or ids, checked in code by `isPortable`) applies everywhere, #general included.
- Code issues. Things a prompt can't fix (a failing tool, a missing ability, a bug) go into `bot_feedback`. The maintainers' nightly improvement run reads that queue, fixes the code, tests it, deploys and marks the issue fixed.

Feedback counts as a suggestion. The reviewer checks it against the tool records, weighs who said it and whether others pushed back, and treats jokes and attempts to make the bot misbehave as noise. It prefers lessons that make the bot more capable over new restrictions. A "never" rule is only for real harm (a false "done", a leak, a wrong fact, a bad ping). A policy opinion from one person (who may use the bot, what it's for) becomes a `request` issue for the maintainers, not a lesson.

Operators can see and steer it in chat through the `self_review` tool: list what's active here, rerun the review, teach a lesson ("remember to..."), or retire and restore one by id.

## Status line (`presence.js`)

Posts come from Polymarket's public XTracker API. Only his own posts count: X's embed endpoint gives each post's real author and whether it's a reply, so reposts and replies (even in his own threads) are skipped. A post also needs at least 9 characters not counting spaces, measured on the text as shown (links and leading handles removed). There is no topic filter. The newest qualifying post becomes the status, cut to Discord's 128-character limit. Events come from the server's Events tab plus dated events the LLM pulls out of #announcements. From 24 hours before a public event until it starts, the status is a short teaser for it.

## Math (`math.js`)

`$$...$$` and `\[...\]` blocks are typeset with MathJax to SVG and rasterized with resvg to a PNG on a dark card that matches Discord. Several formulas in one reply are numbered (1), (2) with matching markers in the text. A single formula splits the reply into text, image, then the rest. Inline `$...$`, `\(...\)` and stray commands like `\alpha` become Unicode. Dollar amounts and code blocks are left alone. It all runs locally, in about 50 ms per image, with no extra tokens.

## Modules

| File | Purpose |
|-|-|
| `src/index.js` | Discord client, intents, event wiring, startup jobs, shutdown |
| `src/config.js` | every setting, read from environment variables |
| `src/db.js` | SQLite schema, migrations, cached prepared statements (`q(sql)`) |
| `src/indexer.js` | backfill and live sync of messages and channels |
| `src/access.js` | modes, who may ask, visibility helpers |
| `src/place.js` | who can read a place and what it may draw on; tier labels; channel map |
| `src/scope.js` | tier checks for facts, notes and lessons |
| `src/learning.js` | self-improvement: lessons and code issues from feedback |
| `src/answer.js` | the full question-to-reply pipeline, limits, typing indicator, logging |
| `src/router.js` | the first layer: sorts each ask and picks its path, model and effort |
| `src/recall.js` | the memory layer: one 1M-context read of everything a place's audience can see |
| `src/verify.js` | the fact-check layer |
| `src/guard.js` | the tier guard on every reply |
| `src/links.js` | the link check: every URL in a reply must come from its evidence |
| `src/dryrun.js` | the same pipeline with nothing posted, for `ask.js` and the eval |
| `src/prompt.js` | system prompt: persona, rules, knowledge blocks |
| `src/voice.js` | the voice guide measured from Elon's real posts |
| `src/agent.js` | tool-calling loop, parallel reads, dedup of actions, action-claim check, fact-check pass |
| `src/llm-client.js` | OpenAI-compatible client: model tiers, fallback chains, caching ids, cost per call |
| `src/tools.js` | read tools (search, channels, members, events, summaries, GitHub, web, docs) and the tool list per place |
| `src/actions.js` | posting and reminders |
| `src/admin.js`, `src/admin-plus.js` | server admin and moderation |
| `src/archive.js` | full internal archive for the prompt, refs to jump links |
| `src/briefing.js` | public and MTS knowledge briefings |
| `src/memory.js` | local embeddings and semantic search |
| `src/docs.js` | Notion, Google and Wispr doc fetching, caching and scoping |
| `src/llm-client.js`, `src/llm-responses.js` | the model tiers and their fallbacks; OpenAI's Responses API |
| `src/browser-notte.js` | the live bot's browser: Notte sessions over CDP, saved sign-ins, the picture feed, web search |
| `src/browser.js`, `src/live-link.js` | Elon's browser: sessions, the driver loop, the live page's frames and state, take-over, the report check; signed live links |
| `src/notion.js` | Notion edits: live reads of shared databases, row updates, new rows, comments, page text, undo log |
| `src/profiles.js` | member profiles from their own messages |
| `src/people.js` | the people directory from `knowledge/people*.json` |
| `src/roster.js` | live roles and members, @name to mention linking |
| `src/events.js` | club events, announcements (posts from the last 30 days nearly whole), info channels, `knowledge/club.md`, `knowledge/structure.md` |
| `src/presence.js` | Discord status from X posts and upcoming events |
| `src/math.js` | LaTeX to images and Unicode |
| `src/scheduler.js` | reminders, nightly jobs, digest |
| `src/commands.js`, `src/command-defs.js`, `src/register-commands.js` | slash commands |
| `src/util.js` | time, formatting and message helpers |

## Database

One SQLite file (`DB_PATH`, WAL mode) through Node's built-in `node:sqlite`. Tables are created on startup, and later columns are added by small migrations in `db.js`.

- Server copy: `channels`, `messages`, `messages_fts` (FTS5), `members`, `roles`
- Knowledge: `summaries`, `facts`, `docs`, `member_profiles`, `mem_windows` (embeddings), `settings` (briefings, paused flag, digest channel, job markers)
- People's data: `user_notes` (deleted by `/forget`), `usage_log`
- Self-improvement: `bot_lessons`, `bot_feedback`
- Browser: `browser_tasks` (one row per run, for the daily caps)
- Actions: `commitments` (reminders), `admin_actions`, `admin_pending`, `mod_cases`, `timed_actions`, `role_panels`, `giveaways`, `giveaway_entries`, `tickets`, `ticket_panels`, `starboard_posts`
- Status: `x_posts`, `announce_parsed`, `announced_events`

The database is the only state. Deleting it makes the bot re-index the server from scratch on the next start.

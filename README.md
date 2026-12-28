# Elon Musk, the Agentic AI @ UIUC Discord bot

The bot that runs the [Agentic AI @ UIUC](https://agenticaiuiuc.com) Discord server. It answers questions from the server's own history, posts reminders, renders math, and does the moderation and server admin you'd normally split across MEE6, Dyno and Carl-bot, all in plain chat.

The name is a club joke: it plays Elon in chat, and asked what it really is, it says which model it runs on and where.

## What it does

- Answers when you @mention it or reply to one of its messages, in #general, the internal team ("MTS") channels and private staff channels. Everywhere else, including DMs, it stays quiet.
- A layered brain. A router sorts each message (banter, a lookup, a history question, research across channels, a command, current events, code, an image) and picks the effort, tools and prompt size, so a joke comes back in a couple of seconds and a hard question gets the heavy path. GPT-6.2 Sol writes the answers and runs the commands. When search isn't enough, GPT-6 Luna reads the whole server history the asker may see in one pass with its 1M-token window. In the team channels a fact-check reads each answer before it posts, a link check makes sure every URL came from something the bot actually read, and a tier guard drops anything the audience can't open. Claude Haiku 4.5 is the last fallback, so it never goes quiet. A blind-judged eval on the server's real data decides whether a change ships.
- It writes like the real Elon on X: short, deadpan, one-word replies when that's the right answer. Every answer sees about a dozen of his real posts picked for the message (closest in meaning plus a spread of his short reactions) out of about 2,600 whose author was checked against 𝕏, and a voice guide measured from 677 of them. Asked what it runs on, it says so.
- Answers come from the server itself: every channel and thread it can read is indexed into SQLite with full-text search and local embeddings, plus the docs people link (Notion, Google Docs/Slides/Sheets/Forms, Drive folders, Wispr Flow notes), the club's GitHub org, and the web. Internal answers cite Discord jump links.
- Each answer only uses sources that every person who can read the reply could already open. There are three tiers: public, MTS, then exec and other private channels. #general never sees team-only content, and exec content never reaches the team channels. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#privacy-model) explains how.
- Posts messages and one-time or recurring reminders in any channel the asker could post in themselves.
- Works in Notion, not just reads it: "UIUC-2 is done, update the notion" moves the card to Done, and it can fill in any column (status, assignee, priority, dates, labels), add rows, comment and add or replace text on a page. It reports old -> new as Notion shows it after the write, logs every edit so "undo that" works, only touches Notion docs shared where the whole audience can read them, and in public channels only edits for operators.
- Has its own computer: a cloud Chrome browser (Notte) that it drives by looking at the screen, for anyone in any channel. It stays open a while for follow-ups, knows the official sites of the games people ask for (Krillion is krillion.io) and keeps notes on each site it learns. "rsvp me to lu.ma/xyz", "solve today's wordle", "fill out this form": it posts a live link anyone can watch, clicks, types and fills its way through the site, gets through most CAPTCHAs, stops at a login nobody saved, and replies with the result and a screenshot of the final screen. [docs/BROWSER.md](docs/BROWSER.md) has how it works and what it was tested on.
- Server admin in plain English for operators: roles, channels, threads, warnings with escalation, timeouts, temp bans, lockdown, native AutoMod, role panels, logging, announcements and polls, events, invites, emoji, giveaways, tickets, starboard and the audit log. Destructive actions wait for an operator to say "yes" in the same channel.
- Renders `$$...$$` formulas as images and inline LaTeX as Unicode, so math reads properly in Discord.
- Its Discord status shows Elon's latest club-appropriate X post. In the 24 hours before a public club event it switches to a line about that event.
- Learns from how people react to it in the MTS and exec channels. It keeps short lessons in its prompt, scoped to the tier they came from, and files code issues for the maintainers' nightly fix run. Feedback is weighed as a suggestion, not followed word for word.
- Nightly per-channel summaries, a rolling knowledge briefing, member profiles built from what people post, and an optional weekly digest.
- It never pings roles, @everyone or @here.

Slash commands: `/ask`, `/catchup`, `/remind`, `/reminders`, `/unremind`, `/forget`, plus `/fact` and `/bot` for bot admins. Everything else is natural language.

## Quick start (local)

You need Node 24 or newer, a Discord application with a bot user, and an OpenAI-compatible LLM endpoint.

```sh
git clone https://github.com/Agentic-AI-UIUC/elonmusk.git
cd elonmusk
npm ci
cp .env.example .env    # your token and LLM key, plus your test server's ids
npm run register:dev    # registers the slash commands in GUILD_ID
npm run dev             # starts the bot with deploy/bot.env, then .env on top
```

`deploy/bot.env` is the club's live config, and it's in git. Whatever you set in `.env` wins over it, so your own server's ids go in `.env` and the club's file stays untouched.

`npm run dev` logs in with whatever token is in `.env`. If that is the production token, you now have two copies of the live bot answering every message. Use your own test application and a throwaway server for local work.

To try a question without posting anything:

```sh
npm run ask -- --user <your discord id> --channel <channel id> "what did we decide about the hackathon?"
```

Add `--live yes` only when you really want it to act (post, schedule, moderate).

## Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how a question becomes an answer, the privacy model, the modules, the database.
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): Discord app setup, every environment variable, knowledge files, and which files hold club-specific text.
- [docs/BROWSER.md](docs/BROWSER.md): Elon's browser, the live page, take-over, limits and cost.
- [deploy/smol/README.md](deploy/smol/README.md): where the live bot runs since Dec 27, 2026, and how to deploy.
- [deploy/README.md](deploy/README.md): the earlier AWS setup.
- [CONTRIBUTING.md](CONTRIBUTING.md): getting access, testing, and the rules changes have to keep.
- [docs/HOW-IT-WAS-BUILT.md](docs/HOW-IT-WAS-BUILT.md): how the bot was set up step by step, the Discord and AWS commands, the dead ends, and the prompts used to build it.

## Working on the production bot

The live bot runs on one small Linux VM on smol machines (it was on EC2 until Dec 24, 2026). The code here is everything you need to run your own copy. Its config and club text are all in this repo. Deploying to it needs the club's smol machines key and the bot's secrets, plus the few files that stay private: the people directory (`knowledge/people*.json`, members' personal data) and `knowledge/internal-notes.md` (MTS and exec context). Ask Rishabh ([@rishabhcli](https://github.com/rishabhcli)) for them first. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Stack

Node 24+ (ESM, no build step), discord.js 14, GPT-6.2 Sol and GPT-6 Luna through OpenAI with Kimi K3 on Nebius as backup (Claude on Amazon Bedrock also works), Playwright over CDP for the Notte browser, SQLite through the built-in `node:sqlite`, `@huggingface/transformers` for local embeddings (bge-small, CPU), MathJax and resvg for formula images, chrono-node for dates.

## License

MIT. See [LICENSE](LICENSE).

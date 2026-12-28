# The bot on a smol machine

The live copy since Dec 27, 2026. One small Linux VM on [smol machines](https://smolmachines.com) runs the bot, [Notte](https://notte.cc) runs its browsers, and OpenAI answers (`gpt-6.2-sol`, with `gpt-6-luna` for reading history). If OpenAI is down or out of credit, Kimi K3 on Nebius takes over by itself. Nothing runs on AWS or on anyone's Mac.

Run only one copy. Two copies both answer.

## Everyday

Point `SMOL_ENV_FILE` at a file with `SMOL_API_KEY`, then `node deploy/smol/deploy.mjs` and:

| Command | |
|-|-|
| `status`, `logs 100` | how it is doing |
| `release` | puts the working tree live, and goes back by itself if the new one doesn't log in |
| `off`, `on` | stops and starts the bot |
| `secrets` | sends the secrets file again after a key changes; then `off`, `on` |
| `signin linkedin.com` | opens the login page of one of the bot's accounts for you to sign in. Only cookies are kept |
| `backup copy.db` | saves the newest database copy here |

## What is where

- `/workspace/current` is the release, `/workspace/state` the database and sign-ins, `/workspace/logs/bot.log` the log.
- `/backups` gets a database copy every 6 hours and keeps 28. It is separate storage (`elon-musk-bot-backups`) that outlives the machine.
- The machine has no open ports. It restarts the bot after a crash and after its own restart.
- Settings are in `bot.env` here, read after `deploy/bot.env`. Secrets: `DISCORD_TOKEN`, `NOTION_TOKEN`, `LIVE_SHARE_URL`, `LIVE_SHARE_SECRET`, `LLM_API_KEY` (OpenAI), `FALLBACK_API_KEY` and `BROWSER_BACKUP_API_KEY` (Nebius), `NOTTE_API_KEY`.

## From nothing

`create`, `secrets`, `db <file>`, `release`, `on`.

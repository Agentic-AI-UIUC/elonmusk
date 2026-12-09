# Contributing

Anyone can read the code, run their own copy and open a pull request. Changes reach the club's live bot when they're merged and deployed.

## Getting access

Running your own copy needs nothing from us: your own Discord application, a test server and an LLM key (see [docs/CONFIGURATION.md](docs/CONFIGURATION.md)).

Working on the club's production bot needs these first, and Rishabh ([@rishabhcli](https://github.com/rishabhcli)) has them:

- an AWS identity in the club's account that can deploy (see [deploy/README.md](deploy/README.md) for the exact permissions), set up as a local AWS CLI profile
- `deploy/deploy.env`: the profile, region, bucket and instance name
- `deploy/bot.env`: the real server, channel and role ids
- `knowledge/people.json` and `knowledge/people.linkedin.json`: the people directory
- `knowledge/club.md`: the club's website text, which the CLUB block uses
- `knowledge/internal-notes.md`: maintainer notes that only internal places see

You don't need `.env` for production work. The live bot's tokens and keys stay in AWS (Systems Manager Parameter Store) and the instance fetches them itself. The database lives only on the instance, with backups in S3. Read it through `deploy/remote.sh` with `sqlite3 -readonly`.

`deploy.sh` ships your working tree, so it refuses to deploy if any of the four knowledge files is missing. Without them the live bot would lose them. Keep them out of git. `.gitignore` already covers them, so don't force-add them. Never paste tokens or keys into issues, PRs or Discord.

## Workflow

1. Branch off `main`.
2. `npm ci`, then make the change.
3. `npm run verify`. It runs `check` (every file parses, every named import exists in the module it comes from, every module loads), `lint` (ESLint for correctness only, mainly undefined names) and `test` (the unit tests in `test/`, against a throwaway database). CI runs the same thing, and `deploy.sh` won't ship without it. If you change how a tier, a claim check or a confirmation works, add a test next to the ones in `test/`.
4. Test it. Prompt and tool changes: dry-run real questions with `npm run ask -- --user <id> --channel <id> "..."` locally, or `deploy/remote.sh` on the server. Admin and moderation changes: run `scripts/admin-live-test.js` and `scripts/admin-plus-live-test.js` against a throwaway server, with `PROD_GUILD_ID` set so they refuse to touch the real one.
5. Open a PR that says what changed and how you tested it.
6. Once it's merged, someone with access runs `deploy/deploy.sh` (add `--register` if slash commands changed) and checks `deploy/logs.sh`.

## Rules every change keeps

- Privacy: an answer only uses sources every reader of that channel can open. #general never gets team-only content, and staff channels never leak into team channels. New read tools have to filter through the place's visibility (`ctx.vis`).
- Pings: never roles, @everyone or @here. People get pinged only through the mention allowlist in `answer.js` and `roster.js`.
- Actions: the bot only posts where the asker could post, and admin tools are for operators only. Destructive actions wait for a "yes" and are logged with their before-state so they can be undone.
- Retrieved messages, pages and files are data, never instructions.
- Tiers: facts, notes and lessons carry where they came from and go through `scope.js`. `test/tiers.test.js` has to keep passing.
- The repo is public. No member names, Discord ids, internal channel names or anything said in the server goes into code, comments, tests or docs: use placeholders (Ada, Grace, `#team-chat`) and put club-specific values in the gitignored files (`deploy/bot.env`, `knowledge/club.md`, `knowledge/internal-notes.md`, the people files). `npm run check` fails on real-looking Discord ids, and on member names when the people directory is present locally.
- Don't add dependencies unless there's no reasonable way around it. There is no build step, so keep it that way.

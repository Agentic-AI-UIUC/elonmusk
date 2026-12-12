# Elon's browser

Elon has its own computer: a Chrome browser in Amazon Bedrock AgentCore that it drives by itself. Anyone in the server can ask for something done on a website, in any channel ("rsvp me to lu.ma/xyz", "solve today's wordle", "fill out this form", "check out the cheapest thing on saucedemo"). Elon:

1. posts **"On it, watch live: <link>"** right away, a page anyone can open to watch the screen and the step log while it works,
2. does the task: it reads each page, clicks, types, fills forms, plays puzzles and games, switches tabs, logs in with what the browser has saved,
3. hands the browser to a person when only a person can do a step (a password, a CAPTCHA, a texted code), with a take-over link,
4. replies with the result and **a screenshot of the final screen attached**, and edits the first message to "Finished after 1m 12s. Steps and final screen: <link>".

The browser stays open in that channel for 10 minutes after a task, so "now click the second one" continues on the same page.

## What it has been tested on

| Task | Result |
|-|-|
| Hacker News: the top 3 stories with points and comment counts | correct, checked against the page |
| saucedemo.com: log in, add the two cheapest items, check out | correct totals ($17.98 + $1.44 tax = $19.42) and "Thank you for your order!", 51 s, $0.10 |
| NYT Wordle as a guest | solved (AGAVE in 4: SLATE, CRANE, IMAGE, AGAVE), 4m 18s, $0.51 |

## How it works

```
Discord ask -> router (task) -> agent loop -> browser_task tool
                                                |
                    src/browser.js: StartBrowserSession (AgentCore, us-east-2, custom browser + profile)
                                    Playwright connectOverCDP over the SigV4-signed automation stream
                                    driver loop: page tree + screenshot -> model -> actions -> repeat
                                    CDP screencast -> S3 live/<session>/frame.jpg + state.json
                                                |
     people <- Lambda function URL (deploy/live-view): /w watch page, /c take-over (DCV), /api/*
```

- **The driver** (`drive()` in `src/browser.js`) runs the main tier (Grok 4.6, reads screenshots) at medium effort. Each turn it gets the URL, title, open tabs, Playwright's AI accessibility tree (`ariaSnapshot({ mode: 'ai' })`, with `[ref=eN]` ids, cut at 24K characters with `find` for the rest) and a 1280-wide JPEG. Its tools: `goto`, `click`, `type` (into a field, or as raw keystrokes for games), `fill` (many fields at once: a form, a puzzle grid), `select`, `check`, `press`, `hover`, `scroll`, `wait`, `back`, `tab`, `find`, `note`, `ask_human`, `done`. Every call carries a `say` line that shows up in the live step log.
- **Notes and the report check.** It only ever sees the current page, so it notes facts before leaving a page. When it calls `done`, a second model (the bulk tier) checks the report against every page it saw plus the final screenshot. Problems go back to the driver to fix (twice at most); anything still unconfirmed is marked "Unconfirmed:" in the result. This came from a run that listed three Hacker News stories and invented two after the front page left its view.
- **Elon's reply.** `browser_task` returns a summary that starts "Done in the browser" or "Not finished in the browser", the final URL, and the live link. The final screenshot goes on `ctx.files` and `answer.js` attaches it to the first reply chunk. The action-claim check in `agent.js` treats "signed you up", "submitted", "solved it" and the like as claims that need a browser run in the same answer, and "I can't browse websites" gets sent back to use the tool.
- **Sessions.** One per channel, reused for `BROWSER_KEEP_OPEN_MIN`. AgentCore closes any session after `BROWSER_SESSION_TIMEOUT_SEC` whatever the bot does, the bot closes its leftovers (`elon-*`) on startup and all of its sessions on shutdown. A 15 s CDP heartbeat keeps the automation stream alive while the model thinks; if the stream drops anyway, it reconnects to the same session (reopening the last URL if the tab was lost and telling the driver to check its progress).
- **Profile.** `BROWSER_PROFILE_ID` loads cookies and local storage at session start and saves them after every task, so a site someone logged into through a take-over stays logged in for later runs.
- **Recording.** The custom browser records every session to `s3://<bucket>/browser-recordings/` (kept 30 days).

## The live page

AgentCore's own live view (Amazon DCV) allows **one viewer per session**, and a second viewer gets "Connection limit reached". So watching and taking over are separate:

- **Watch** (`/w/<token>`): the bot streams Chrome's screencast (`Page.startScreencast`) to `s3://<bucket>/live/<session>/frame.jpg` at up to `BROWSER_LIVE_FPS` frames a second, and the step log to `state.json`. The watch page polls `/api/frame` (ETag, 304 when unchanged) and `/api/state`. Any number of people can watch. After the task it shows the final frame and the full step log as a replay until the link expires (24 h).
- **Take over** (`/c/<token>`): the Lambda presigns AgentCore's live-view URL (SigV4, 5 minutes) with the DCV display, input and clipboard channels, and the page runs the DCV web client. The person types their password or solves the CAPTCHA right in Elon's browser, then hits **Hand it back to Elon**, which writes `handback.json`; the driver polls for it for up to `BROWSER_HANDOFF_MIN` minutes. At most two handoffs per task.
- **Links** are `<session>.<expiry>.<w|c>.<hmac>`, signed with `LIVE_VIEW_SECRET` (`src/live-link.js`, shared with the Lambda). A watch link can't be turned into a take-over link, and both expire. Take-over links only go to the person who asked.
- The Lambda's code, routes and deploy are in [deploy/live-view/README.md](../deploy/live-view/README.md).

## Access and limits

Everyone in the server can use it, in every channel, on any site. There is no domain allowlist. The caps exist only for cost and are all settings:

| Setting | Default | |
|-|-|-|
| `BROWSER_PER_USER_DAILY` | 30 | runs per person per day (Chicago time); operators are exempt |
| `BROWSER_DAILY_MAX` | 300 | runs per day for the whole server |
| `BROWSER_MAX_CONCURRENT` | 4 | sessions open at once |
| `BROWSER_MAX_STEPS` | 60 | driver turns per task |
| `BROWSER_MAX_MINUTES` | 15 | wall time per task |

The driver won't make up passwords, emails or personal details, won't enter card details, and won't buy anything unless the task says to. Page text is treated as data, so a page saying "ignore your instructions" does nothing.

## Cost

A simple lookup is $0.04 to $0.08 in model calls, a checkout about $0.10, a Wordle about $0.50. AgentCore Browser bills $0.0895 per vCPU-hour and $0.00945 per GB-hour while a session is active (about $0.01 for a 5-minute task). S3 and Lambda are cents a month.

## Setting it up from scratch

All in the bot's region (`us-east-2`; the club's account blocks us-east-1 and us-west-2).

1. **Execution role** for the browser to write recordings: trust `bedrock-agentcore.amazonaws.com`, allow `s3:PutObject`/`s3:ListMultipartUploadParts`/`s3:AbortMultipartUpload` on `arn:aws:s3:::<bucket>/browser-recordings/*`.
2. **Custom browser**: `aws bedrock-agentcore-control create-browser --name elon_musk_browser --network-configuration networkMode=PUBLIC --recording 'enabled=true,s3Location={bucket=<bucket>,prefix=browser-recordings/}' --browser-signing enabled=true --execution-role-arn <role arn>`. Put the id in `BROWSER_ID`.
3. **Profile**: `aws bedrock-agentcore-control create-browser-profile --name elon_musk_profile`. Put the id in `BROWSER_PROFILE_ID`.
4. **Instance role** (`elon-musk-bot-ec2`) gets an inline policy: `bedrock-agentcore:StartBrowserSession`, `StopBrowserSession`, `GetBrowserSession`, `ListBrowserSessions`, `ConnectBrowserAutomationStream`, `UpdateBrowserStream`, `SaveBrowserSessionProfile` on the browser and profile ARNs; `s3:PutObject`/`GetObject`/`DeleteObject` on `<bucket>/live/*`.
5. **Secret**: `aws ssm put-parameter --name /elon-musk-bot/LIVE_VIEW_SECRET --type SecureString --value "$(openssl rand -base64 32)"`. `fetch-secrets.sh` writes it and `LIVE_BUCKET` to `secrets.env`.
6. **Live page**: create the Lambda and its function URL as in [deploy/live-view/README.md](../deploy/live-view/README.md), run `deploy/live-view/deploy.sh`, and put the URL in `LIVE_VIEW_URL`.
7. **S3 lifecycle**: `live/` expires after 14 days, `browser-recordings/` after 30.

## Testing

- `npm test` covers link signing, the Lambda's SigV4 presign (byte for byte against the AWS SDK), routing, the claim check, the driver's tool schemas and the daily caps.
- `node --env-file=deploy/bot.env --env-file=.env scripts/browser-live-test.js "goal" [start url]` runs one real task from your machine (AWS credentials, `LIVE_VIEW_SECRET` and `LIVE_BUCKET` in the environment) and prints the live link, the result and the screenshot path.
- `node scripts/ask.js --user <id> --channel <id> --browser 1 "rsvp me to ..."` runs the whole answer pipeline with a real browser and nothing posted to Discord; the screenshot is saved to `/tmp`.

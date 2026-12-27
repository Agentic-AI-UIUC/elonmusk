# Live page and replays

A Cloudflare Worker with one Durable Object per browser run. While a run is on, the bot connects out to it and sends the Safari window and the step log, and anyone with the link watches. When the run ends, the bot uploads a sped-up video and the same link plays it. Nothing on the Mac listens for the public.

- `/w/<token>` is the page. Tokens are signed (`src/live-link.js`), so a link can't be guessed, and it only watches.
- `/push/<run>` is the bot's side, with a separate kind of token that is never posted.
- A run is deleted 30 days after it started. `DELETE /push/<run>` with a push token removes one sooner.
- Request logs are off, because the link is the permission.
- It fits the Workers free plan.

## Deploy

```
cd deploy/live-worker
npx wrangler@4 login --scopes account:read user:read workers:write workers_scripts:write
npx wrangler@4 deploy
openssl rand -base64 32 | npx wrangler@4 secret put LIVE_SHARE_SECRET
```

Give the bot the same secret and the Worker's address:

| Setting | |
|-|-|
| `LIVE_SHARE_URL` | the Worker's address, `https://elon-live.<your subdomain>.workers.dev` |
| `LIVE_SHARE_SECRET` | the same value as on the Worker (keep it in `secrets.env`) |
| `BROWSER_FFMPEG` | path to ffmpeg, for the video |
| `BROWSER_WINDOW_FPS` | frames a second from the window, 5 by default |
| `BROWSER_LIVE_DIR` | where frames wait until the video is made; emptied after each run |

Without `LIVE_SHARE_URL` and `LIVE_SHARE_SECRET` runs still work, with only the picture in the Discord message.

## How the replay is timed

Waits longer than 0.9 seconds are cut to that, then everything is sped up so the video is about a sixth of the run, between 5 and 45 seconds. A bar under the window shows the step, the real clock and the speed. The page maps steps back to places in the video, so clicking one jumps to it.

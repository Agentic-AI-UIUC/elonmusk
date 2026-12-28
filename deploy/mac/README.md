# Mac deployment

> Not in use since Dec 27, 2026: the live bot moved to [a smol machine](../smol/README.md). Don't start this next to it, or both answer.

The Mac runs the Discord process, SQLite, backups and the owner's viewer. The browser is Safari Technology Preview inside a headless macOS VM, so nothing opens on the Mac's own screen and the bot never takes focus. Discord, Notion and the Bedrock models are still remote. AgentCore and the old live-view Lambda aren't used; the public live page is a Cloudflare Worker (`deploy/live-worker`).

## Bot

- LaunchAgent `com.agenticai.elonmusk.mac`, starting at login and restarting if it exits. Keep `ProcessType` at `Interactive`: with `Background`, macOS runs the VM at priority 4 and Preview times out whenever the Mac is busy.
- Private runtime: `~/Library/Application Support/ElonMuskBot`. Each deploy copies source and dependencies into `releases/`. The database, logs, backups, saved sign-ins and VM tools stay outside it.
- Settings load in order from `deploy/bot.env`, `secrets.env` and `mac.env`. Keep credentials there, never in the plist, the repository or logs.
- `launchctl print "gui/$(id -u)/com.agenticai.elonmusk.mac"` shows the job. `launchctl kickstart -k` with the same name restarts it.
- `deploy/mac/deploy.sh` puts the working tree live: a new folder in `releases/`, a restart, and the old release back if the new one doesn't log in. After changing `vm.sh` or `preview-window.swift`, copy them to the runtime and the VM too (`provision` below).
- When editing the plist, replace the whole `ProgramArguments` array. `plutil -replace ProgramArguments.2` inserts instead of replacing.
- The bot can't run with the Mac off or the user logged out. It keeps the Mac awake on AC power.

## Browser VM

`vm.sh` drives a Tart VM named `elon-browser` (4 CPUs, 8 GB of memory). `vm.sh service` runs it around the clock as its own LaunchAgent, `com.agenticai.elonmusk.vm`: it outlives bot restarts and comes back by itself after a crash (about 11 seconds) or a login. Set `BROWSER_PREVIEW_VM_IDLE_MIN=0` with it.

With the VM always on, the bot also keeps Safari open and one empty session waiting. Measured on Dec 26: starting Safari took 9 to 12 seconds of every ask, a waiting session takes none, and right after another job it's 1.6 seconds. Sessions don't share cookies or storage. Once a minute the bot checks that the VM answers and that its clock is right (it has no internet to set it by, and a wrong clock breaks HTTPS), and it starts Safari over twice a day while idle.

To go back to a VM that only runs during jobs: `launchctl bootout gui/$(id -u)/com.agenticai.elonmusk.vm`, delete its plist, and set `BROWSER_PREVIEW_VM_IDLE_MIN` to a number of minutes.

First-time setup, with `tart.app` in `<runtime>/vm/`:

1. `vm.sh create`, then `vm.sh up`. The first `up` fails after its wait because SSH isn't reachable yet; the VM keeps running.
2. `vm.sh relay` adds the bot's SSH key and installs `vsock-relay.c`, which carries SSH over a private socket. Tart's `exec` channel drops on large transfers, and macOS blocks background services from the VM's network address.
3. `vm.sh provision <Safari Technology Preview.app> <preview-window>` copies Preview and the window capture tool (built from `preview-window.swift`), turns on automation and turns off password SSH.

The VM has no internet or LAN of its own. Preview's proxy points at a port forwarded to the bot's public-only filter, and every session proves the filter is in use before it opens a page. The bot refuses to browse without the VM and never falls back to the desktop.

## What people see

- The Discord message has a link to the live page and a picture of the window that updates. When the run ends, the same link plays it back sped up, and the video is attached to the message too. The answer gets a final screenshot of the whole window.
- Frames are taken in the VM (`preview-window stream`) and sent out by the bot. Each one is held until the page passed the privacy check before and after it: no password, card or code field, no address with a token, no inbox, notifications or settings of the bot's own accounts.
- An orange ring marks each click.
- To read, the driver uses `read`: several pages in one call, each scrolled top to bottom, with all their text back at once. The same LinkedIn profile took 18 model turns of scrolling before it and 4 after, with more of the profile read.
- `BROWSER_FFMPEG` builds the video. Without it the page keeps the steps and the last screen.
- One browser job runs at a time and the rest wait. `BROWSER_PREVIEW_ACCESS=owner` limits the browser to the owner.
- `BROWSER_LOG_STEPS=full` logs every step, for debugging only.

## Signing the bot in

`http://127.0.0.1:17643/` on the Mac lists LinkedIn, X, Reddit, Instagram and any other site you add. **Sign in** opens the login page in the bot's Safari; click the window and type or paste. It saves by itself once the site has a signed-in cookie (other sites: press **Save sign-in**). `http://127.0.0.1:17643/#linkedin.com` goes straight to one.

- Only the site's cookies are kept, one private file per site in `signins/`. Passwords go from your keyboard to the page and nowhere else.
- Every later session starts signed in, and rotated cookies are saved back. LinkedIn sometimes drops a session and shows "We're signing you in": the bot waits there a few seconds and carries on. When a site shows its login page to a saved sign-in, the list says so and the bot tells people it needs you.
- The site's own account setup screens are yours to fill in. The bot skips them.
- A sign-in window nobody touches for a minute closes when someone needs the browser, and after six minutes anyway.
- Anyone in the server can have it read with that account. Connecting, following, posting, messaging and the like are blocked in code unless a server operator asked. Messages, notifications and settings are off limits to everyone.
- Use an account that belongs to a real person who is fine with that. LinkedIn doesn't allow made-up members.

## Going back

- Point the plist at an older folder in `releases/` with its matching `mac.env`, then restart.
- Don't run this and the EC2 bot together. To move back, stop this job, take a fresh SQLite snapshot, restore it there, then start that service and its backup timer.

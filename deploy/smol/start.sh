#!/bin/sh
# One run of the live release. The machine's own command calls this again whenever it ends, so a crash, a deploy and a
# host restart all come back the same way. `touch /workspace/paused` keeps the bot off.
[ -f /workspace/paused ] && { sleep 15; exit 0; }
cd /workspace/current || exit 1
umask 077
exec node --disable-warning=ExperimentalWarning --env-file=deploy/bot.env --env-file=deploy/smol/bot.env --env-file=/workspace/secrets.env deploy/smol/run.mjs >> /workspace/logs/bot.log 2>&1

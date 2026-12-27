#!/bin/bash
# Puts the working tree live on this Mac: copies it to a new release folder, points the LaunchAgent at it, restarts the
# bot and waits until it is back on Discord. Puts the old release back if it isn't. Usage: deploy/mac/deploy.sh
set -euo pipefail
umask 077
repo=$(cd "$(dirname "$0")/../.." && pwd)
state="${MAC_BOT_STATE:-$HOME/Library/Application Support/ElonMuskBot}"
label=com.agenticai.elonmusk.mac
job="gui/$(id -u)/$label"
plist="$HOME/Library/LaunchAgents/$label.plist"
log="$state/logs/stdout.log"
node=$(plutil -extract ProgramArguments.0 raw "$plist")
old=$(plutil -extract WorkingDirectory raw "$plist")
rel="$state/releases/$(date +%Y%m%d-%H%M%S)"

cd "$repo"
"$node" scripts/check.mjs
for f in knowledge/people.json knowledge/internal-notes.md knowledge/exec-notes.md knowledge/context-guards.json; do [ -s "$f" ] || { echo "Missing $f: the bot would forget who people are." >&2; exit 1; }; done
mkdir -p "$rel/deploy"
cp -R src knowledge package.json "$rel/"
cp -R deploy/mac deploy/bot.env "$rel/deploy/"
cp -Rc node_modules "$rel/"

point() { # the release folder named in the LaunchAgent
  "$node" -e '
    const { execFileSync: run } = require("node:child_process"), [file, rel] = process.argv.slice(1);
    const p = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", file]));
    const from = p.WorkingDirectory;
    p.WorkingDirectory = rel;
    p.ProgramArguments = p.ProgramArguments.map((a) => a.replaceAll(from, rel));
    run("plutil", ["-convert", "xml1", "-o", file, "-"], { input: JSON.stringify(p) });' "$plist" "$1"
}
restart() {
  local before; before=$(grep -cF '[bot] logged in as' "$log" || true)
  launchctl bootout "$job" 2>/dev/null || true
  for _ in $(seq 1 80); do launchctl print "$job" >/dev/null 2>&1 || break; sleep 1; done # it finishes answers first
  launchctl bootstrap "gui/$(id -u)" "$plist"
  for _ in $(seq 1 60); do [ "$(grep -cF '[bot] logged in as' "$log" || true)" -gt "$before" ] && return 0; sleep 1; done
  return 1
}
cp "$plist" "$state/backups/launchagent-before-$(basename "$rel").plist"
point "$rel"
if restart; then echo "Live: $(basename "$rel") (was $(basename "$old"))"; else
  echo "The new release did not log in. Going back to $(basename "$old")." >&2
  point "$old"; restart || true; exit 1
fi

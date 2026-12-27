#!/bin/bash
# Usage: deploy/deploy.sh [--no-restart] [--register]
set -euo pipefail
. "$(dirname "$0")/env.sh"; need_bucket
[ -f "$(dirname "$0")/bot.env" ] || { echo "deploy/bot.env is missing; it is in git, so restore it with: git checkout deploy/bot.env" >&2; exit 1; }
RESTART=1; REGISTER=0; ALLOW_MISSING=0
for a in "$@"; do case $a in --no-restart) RESTART=0;; --register) REGISTER=1;; --allow-missing-knowledge) ALLOW_MISSING=1;; *) echo "unknown flag $a" >&2; exit 1;; esac; done
# The release is a tarball of this working tree, so private (gitignored) knowledge files missing here
# would vanish from the live bot. Refuse unless that's on purpose.
MISSING=""
for f in knowledge/people.json knowledge/people.linkedin.json knowledge/internal-notes.md knowledge/exec-notes.md knowledge/context-guards.json; do
  [ -f "$(dirname "$0")/../$f" ] || MISSING="$MISSING $f"
done
if [ -n "$MISSING" ] && [ "$ALLOW_MISSING" != 1 ]; then
  echo "missing private files:$MISSING" >&2
  echo "deploying without them removes them from the live bot; ask the maintainer for them, or pass --allow-missing-knowledge" >&2
  exit 1
fi
REPO=$(cd "$(dirname "$0")/.." && pwd)
# Preflight: syntax, imports that resolve, every module loading, undefined names (lint) and the unit
# tests. A missing export crash-looped the live bot on Dec 8; a typo'd variable broke answers on Dec 9.
[ -x "$REPO/node_modules/.bin/eslint" ] || (cd "$REPO" && npm ci --no-audit --no-fund >/dev/null)
(cd "$REPO" && npm run --silent verify >/tmp/elon-preflight.log 2>&1) || { tail -40 /tmp/elon-preflight.log >&2; echo "preflight failed, not deploying" >&2; exit 1; }
echo "preflight ok: $(grep -E '^check ok|^ℹ pass' /tmp/elon-preflight.log | tr '\n' ' ')"
TS=$(date -u +%Y%m%d-%H%M%S)
TGZ=$(mktemp -d)/$TS.tgz

IID=$(aws ec2 describe-instances --filters Name=tag:Name,Values=$INSTANCE_NAME Name=instance-state-name,Values=running --query 'Reservations[0].Instances[0].InstanceId' --output text)
[ "$IID" != None ] || { echo "no running $INSTANCE_NAME instance" >&2; exit 1; }

echo "packaging $TS"
COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "$TGZ" -C "$REPO" --exclude=node_modules --exclude=data --exclude=.git --exclude='*.db' --exclude='*.db-*' --exclude=.env --exclude='.env.*' --exclude='._*' .
aws s3 cp "$TGZ" "s3://$BUCKET/releases/$TS.tgz" --only-show-errors
rm -f "$TGZ"

REMOTE=$(cat <<EOS
set -euo pipefail
export PATH=/usr/local/bin:/usr/bin:\$PATH AWS_DEFAULT_REGION=$AWS_REGION
TS=$TS; RESTART=$RESTART; REGISTER=$REGISTER
BASE=/opt/elon-musk-bot; R=\$BASE/releases/\$TS
PREV=\$(readlink \$BASE/app || true)
mkdir -p \$R \$BASE/.home
aws s3 cp s3://$BUCKET/releases/\$TS.tgz /tmp/\$TS.tgz --only-show-errors
tar -xzf /tmp/\$TS.tgz -C \$R; rm -f /tmp/\$TS.tgz
chown -R bot:bot \$R \$BASE/.home
chmod +x \$R/deploy/*.sh
runuser -u bot -- env HOME=\$BASE/.home PATH=/usr/local/bin:/usr/bin bash -c "cd \$R && npm ci --omit=dev --no-audit --no-fund"
ln -sfn \$R \$BASE/app.new && mv -T \$BASE/app.new \$BASE/app
cp \$R/deploy/elon-musk-bot.service \$R/deploy/elon-musk-bot-backup.service \$R/deploy/elon-musk-bot-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now elon-musk-bot-backup.timer
ls -1dt \$BASE/releases/* | tail -n +6 | xargs -r rm -rf
echo "release \$TS installed -> \$(readlink \$BASE/app)"
if [ "\$RESTART" = 1 ]; then
  \$BASE/app/deploy/fetch-secrets.sh
  if [ "\$REGISTER" = 1 ]; then
    runuser -u bot -- bash -c "set -a; . \$BASE/app/deploy/bot.env; . \$BASE/secrets.env; set +a; cd \$BASE/app && /usr/local/bin/node src/register-commands.js"
  fi
  systemctl enable elon-musk-bot
  START=\$(date +%s)
  systemctl restart elon-musk-bot
  # Health gate: the bot must log in within 90 s, or the previous release goes back live.
  OK=0
  for i in \$(seq 1 30); do
    sleep 3
    # grep without -q reads all input, so pipefail can't trip on journalctl getting SIGPIPE
    if journalctl -u elon-musk-bot --since "@\$START" --no-pager 2>/dev/null | grep "logged in as" >/dev/null; then OK=1; break; fi
  done
  journalctl -u elon-musk-bot -n 20 --no-pager || true
  if [ "\$OK" != 1 ]; then
    echo "HEALTH CHECK FAILED: no login within 90 s"
    if [ -n "\$PREV" ] && [ -d "\$PREV" ]; then
      ln -sfn \$PREV \$BASE/app.new && mv -T \$BASE/app.new \$BASE/app
      systemctl restart elon-musk-bot
      echo "ROLLED BACK to \$PREV"
    fi
    exit 1
  fi
  echo "health ok: logged in"
else
  echo "skipped restart (--no-restart)"
fi
EOS
)
PARAMS=$(mktemp)
node -e 'const s=require("fs").readFileSync(0,"utf8");console.log(JSON.stringify({commands:[s],executionTimeout:["900"]}))' <<<"$REMOTE" > "$PARAMS"
CID=$(aws ssm send-command --instance-ids "$IID" --document-name AWS-RunShellScript --parameters "file://$PARAMS" --query Command.CommandId --output text)
rm -f "$PARAMS"
echo "SSM command $CID on $IID"
while :; do
  S=$(aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query Status --output text 2>/dev/null || echo Pending)
  case $S in Success|Failed|Cancelled|TimedOut) break;; esac; sleep 3
done
aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query '[StandardOutputContent]' --output text
echo "--- stderr ---"
aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query '[StandardErrorContent]' --output text
echo "status: $S"
[ "$S" = Success ]

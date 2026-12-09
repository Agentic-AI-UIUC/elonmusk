#!/bin/bash
# Run a local shell script on the bot's instance as root through SSM and print its output.
# Usage: deploy/remote.sh script.sh [timeout-seconds]
# Example (dry-run a question on the server, nothing is posted):
#   printf '%s\n' 'cd /opt/elon-musk-bot/app' \
#     'runuser -u bot -- env HOME=/opt/elon-musk-bot/.home PATH=/usr/local/bin:/usr/bin bash -c "set -a; . deploy/bot.env; . /opt/elon-musk-bot/secrets.env; set +a; node scripts/ask.js --user <id> --channel <id> \"question\""' > /tmp/q.sh
#   deploy/remote.sh /tmp/q.sh 240
set -euo pipefail
. "$(dirname "$0")/env.sh"
[ -f "${1:-}" ] || { echo "usage: deploy/remote.sh script.sh [timeout]" >&2; exit 1; }
T=${2:-120}
IID=$(aws ec2 describe-instances --filters Name=tag:Name,Values=$INSTANCE_NAME Name=instance-state-name,Values=running --query 'Reservations[0].Instances[0].InstanceId' --output text)
[ "$IID" != None ] || { echo "no running $INSTANCE_NAME instance" >&2; exit 1; }
PARAMS=$(mktemp)
printf '{"commands":["echo %s | base64 -d | bash"],"executionTimeout":["%s"]}' "$(base64 < "$1" | tr -d '\n')" "$T" > "$PARAMS"
CID=$(aws ssm send-command --instance-ids "$IID" --document-name AWS-RunShellScript --parameters "file://$PARAMS" --timeout-seconds "$T" --query Command.CommandId --output text)
rm -f "$PARAMS"
for i in $(seq 1 $((T / 3 + 10))); do
  S=$(aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query Status --output text 2>/dev/null || echo Pending)
  case $S in Success|Failed|Cancelled|TimedOut) break;; esac; sleep 3
done
echo "status=$S"
aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query StandardOutputContent --output text
aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query StandardErrorContent --output text | grep -v '^$' | tail -20 || true
[ "$S" = Success ]

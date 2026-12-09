#!/bin/bash
# Usage: deploy/logs.sh [lines]   (shows service status + recent journal via SSM)
set -euo pipefail
. "$(dirname "$0")/env.sh"
N=${1:-100}
[[ "$N" =~ ^[0-9]+$ ]] || { echo "lines must be a number" >&2; exit 1; }
IID=$(aws ec2 describe-instances --filters Name=tag:Name,Values=$INSTANCE_NAME Name=instance-state-name,Values=running --query 'Reservations[0].Instances[0].InstanceId' --output text)
[ "$IID" != None ] || { echo "no running instance" >&2; exit 1; }
CID=$(aws ssm send-command --instance-ids "$IID" --document-name AWS-RunShellScript \
  --parameters "commands=[\"systemctl status elon-musk-bot --no-pager -l | head -20\",\"journalctl -u elon-musk-bot -n $N --no-pager\"]" \
  --query Command.CommandId --output text)
for i in $(seq 1 30); do
  S=$(aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query Status --output text 2>/dev/null || echo Pending)
  case $S in Success|Failed|Cancelled|TimedOut) break;; esac; sleep 2
done
aws ssm get-command-invocation --command-id "$CID" --instance-id "$IID" --query StandardOutputContent --output text

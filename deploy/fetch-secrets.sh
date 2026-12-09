#!/bin/bash
# Run as root on the instance. Writes /opt/elon-musk-bot/secrets.env from SSM Parameter Store.
set -euo pipefail
. "$(dirname "$0")/env.sh"; unset AWS_PROFILE
OUT=/opt/elon-musk-bot/secrets.env
get() { aws ssm get-parameter --name "$SSM_PREFIX/$1" --with-decryption --query Parameter.Value --output text; }
TOKEN=$(get DISCORD_TOKEN)
KEY=$(get LLM_API_KEY)
[ -n "$TOKEN" ] && [ -n "$KEY" ] || { echo "empty secret from SSM" >&2; exit 1; }
umask 077
TMP=$(mktemp /opt/elon-musk-bot/.secrets.XXXXXX)
printf 'DISCORD_TOKEN=%s\nLLM_API_KEY=%s\nFALLBACK_API_KEY=%s\n' "$TOKEN" "$KEY" "$KEY" > "$TMP"
chown bot:bot "$TMP"; chmod 600 "$TMP"
mv -f "$TMP" "$OUT"

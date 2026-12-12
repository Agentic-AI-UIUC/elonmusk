#!/bin/bash
# Run as root on the instance. Writes /opt/elon-musk-bot/secrets.env from SSM Parameter Store.
set -euo pipefail
. "$(dirname "$0")/env.sh"; unset AWS_PROFILE
OUT=/opt/elon-musk-bot/secrets.env
get() { aws ssm get-parameter --name "$SSM_PREFIX/$1" --with-decryption --query Parameter.Value --output text; }
TOKEN=$(get DISCORD_TOKEN)
KEY=$(get LLM_API_KEY)
# Optional: the Notion login for Notion edits (notion.js). Missing is fine: the bot just can't edit Notion.
NOTION=$(get NOTION_TOKEN 2>/dev/null || true)
# Optional: the key that signs the browser's live links (browser.js, deploy/live-view). Missing: no live page.
LIVE=$(get LIVE_VIEW_SECRET 2>/dev/null || true)
# The live page's frames go to the deploy bucket, named after this account (so the id is never written down).
ACCT=$(aws sts get-caller-identity --query Account --output text 2>/dev/null || true)
[ -n "$TOKEN" ] && [ -n "$KEY" ] || { echo "empty secret from SSM" >&2; exit 1; }
umask 077
TMP=$(mktemp /opt/elon-musk-bot/.secrets.XXXXXX)
printf 'DISCORD_TOKEN=%s\nLLM_API_KEY=%s\nFALLBACK_API_KEY=%s\n' "$TOKEN" "$KEY" "$KEY" > "$TMP"
[ -n "$NOTION" ] && printf 'NOTION_TOKEN=%s\n' "$NOTION" >> "$TMP"
[ -n "$LIVE" ] && printf 'LIVE_VIEW_SECRET=%s\n' "$LIVE" >> "$TMP"
case $ACCT in ''|None) ;; *) printf 'LIVE_BUCKET=elon-musk-bot-deploy-%s\n' "$ACCT" >> "$TMP";; esac
chown bot:bot "$TMP"; chmod 600 "$TMP"
mv -f "$TMP" "$OUT"

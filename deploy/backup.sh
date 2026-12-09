#!/bin/bash
# Daily SQLite backup to S3. Runs on the instance.
set -euo pipefail
. "$(dirname "$0")/env.sh"; unset AWS_PROFILE; need_bucket
DB=/opt/elon-musk-bot/data/bot.db
[ -f "$DB" ] || { echo "no db yet, skipping"; exit 0; }
D=$(TZ=America/Chicago date +%F)
TMP=$(mktemp /tmp/bot-backup.XXXXXX.db)
trap 'rm -f "$TMP" "$TMP.gz"' EXIT
rm -f "$TMP"
sqlite3 "$DB" ".backup $TMP"
gzip -c "$TMP" > "$TMP.gz"
aws s3 cp "$TMP.gz" "s3://$BUCKET/backups/$D.db.gz" --only-show-errors
echo "backup uploaded: backups/$D.db.gz"

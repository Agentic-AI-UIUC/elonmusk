#!/bin/bash
# Builds and ships the live-view Lambda (deploy/live-view/README.md). Usage: deploy/live-view/deploy.sh
# Needs the AWS CLI logged in to the club's account and npm (to fetch the DCV web client).
set -euo pipefail
. "$(dirname "$0")/../env.sh"; need_bucket
FN=${LIVE_VIEW_FUNCTION:-elon-musk-live-view}
BROWSER_ID=${BROWSER_ID:-$(grep -E '^BROWSER_ID=' "$(dirname "$0")/../bot.env" | cut -d= -f2-)}
DCV_SDK=${DCV_SDK:-bedrock-agentcore@0.6.0}   # the AgentCore TypeScript SDK ships the DCV web client (AWS EULA)
[ -n "$BROWSER_ID" ] || { echo "BROWSER_ID is not set in deploy/bot.env" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../.." && pwd)
B=$(mktemp -d); trap 'rm -rf "$B"' EXIT

cp "$HERE/index.mjs" "$HERE/sigv4.mjs" "$HERE/watch.html" "$HERE/control.html" "$B/"
cp "$REPO/src/live-link.js" "$B/live-link.mjs"
( cd "$B" && npm pack "$DCV_SDK" --silent >/dev/null && tar -xzf ./*.tgz \
    package/dist/src/tools/browser/live-view/nice-dcv-web-client-sdk/dcvjs-umd \
  && mv package/dist/src/tools/browser/live-view/nice-dcv-web-client-sdk/dcvjs-umd dcvjs && rm -rf package ./*.tgz )
[ -f "$B/dcvjs/dcv.js" ] || { echo "DCV web client missing from $DCV_SDK" >&2; exit 1; }
# Served gzipped (dcv.js is 2 MB raw).
find "$B/dcvjs" -type f -name '*.js' -exec gzip -9 {} \;
( cd "$B" && zip -qr fn.zip index.mjs sigv4.mjs live-link.mjs watch.html control.html dcvjs )
echo "package: $(du -h "$B/fn.zip" | cut -f1)"

SECRET=$(aws ssm get-parameter --name "$SSM_PREFIX/LIVE_VIEW_SECRET" --with-decryption --query Parameter.Value --output text)
[ -n "$SECRET" ] || { echo "empty $SSM_PREFIX/LIVE_VIEW_SECRET" >&2; exit 1; }
ENVJSON=$(LIVE_VIEW_SECRET="$SECRET" LIVE_BUCKET="$BUCKET" BROWSER_REGION="$AWS_REGION" BROWSER_ID="$BROWSER_ID" node -e '
  const k = ["LIVE_VIEW_SECRET", "LIVE_BUCKET", "BROWSER_REGION", "BROWSER_ID"];
  process.stdout.write(JSON.stringify({ Variables: Object.fromEntries(k.map((x) => [x, process.env[x]])) }));')
aws lambda update-function-code --function-name "$FN" --zip-file "fileb://$B/fn.zip" --query 'LastUpdateStatus' --output text >/dev/null
aws lambda wait function-updated-v2 --function-name "$FN"
aws lambda update-function-configuration --function-name "$FN" --runtime nodejs22.x --handler index.handler --memory-size 512 --timeout 15 \
  --environment "$ENVJSON" --query 'LastUpdateStatus' --output text >/dev/null
aws lambda wait function-updated-v2 --function-name "$FN"
URL=$(aws lambda get-function-url-config --function-name "$FN" --query FunctionUrl --output text)
echo "live view deployed: $URL"
curl -fsS -o /dev/null -w "health: %{http_code}\n" "$URL"

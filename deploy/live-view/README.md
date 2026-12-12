# Live view

The page people open from Elon's "On it, watch live" link: a Lambda function URL that serves the watch page, the take-over page and their data. How the browser itself works is in [docs/BROWSER.md](../../docs/BROWSER.md).

| Route | What it does |
|-|-|
| `GET /w/<token>` | watch page: the browser's screen (polled frames) and the step log, for any number of people; a replay once the run ends |
| `GET /c/<token>` | take-over page: AgentCore's interactive DCV stream, one person at a time, while the session is open |
| `GET /api/state/<token>` | the run's `state.json` (status, goal, URL, steps, summary) |
| `GET /api/frame/<token>` | the latest frame (JPEG); `If-None-Match` gets a 304 when it hasn't changed |
| `POST /api/handback/<token>` | take-over links only: writes `handback.json` so the bot carries on |
| `GET /dcvjs/...` | the DCV web client, served gzipped |

The bot writes `live/<session>/state.json` and `frame.jpg` to the deploy bucket while it works. This function only reads them, writes `handback.json`, and presigns AgentCore's live-view URL (SigV4 query signing in `sigv4.mjs`, 300 s) for the take-over page. Tokens are `<session>.<expiry base36>.<w|c>.<hmac>`, checked with `LIVE_VIEW_SECRET` by the same code the bot signs them with (`src/live-link.js`, copied in as `live-link.mjs`). Pages send `no-store`, `nosniff`, `no-referrer` and `DENY` framing headers.

## Files

| File | |
|-|-|
| `index.mjs` | the handler |
| `sigv4.mjs` | presigned URLs for AgentCore's live-view stream (tested against the AWS SDK signer in `test/browser.test.js`) |
| `watch.html` | the watch page |
| `control.html` | the take-over page (DCV web client, "Hand it back to Elon") |
| `deploy.sh` | builds and ships it |

The DCV web client isn't in git. `deploy.sh` takes it from the AgentCore TypeScript SDK's npm package (`bedrock-agentcore@0.6.0`, `dist/src/tools/browser/live-view/nice-dcv-web-client-sdk/dcvjs-umd`), which ships it under the AWS EULA.

## Deploy

```bash
deploy/live-view/deploy.sh
```

It packs the function with the DCV client, sets `LIVE_VIEW_SECRET` (from SSM), `LIVE_BUCKET`, `BROWSER_REGION` and `BROWSER_ID` (from `deploy/bot.env`) as environment variables, updates the code and config, and checks the URL answers. Needs the AWS CLI on the club's account and npm.

## Creating it the first time

1. Role `elon-musk-live-view` (trusts `lambda.amazonaws.com`) with `AWSLambdaBasicExecutionRole` and an inline policy: `s3:GetObject` on `<bucket>/live/*`, `s3:PutObject` on `<bucket>/live/*/handback.json`, `s3:ListBucket` on the bucket with prefix `live/*` (so a missing frame is a 404, not a 403), and `bedrock-agentcore:ConnectBrowserLiveViewStream` + `GetBrowserSession` on the browser.
2. `aws lambda create-function --function-name elon-musk-live-view --runtime nodejs22.x --handler index.handler --role <role arn> --zip-file fileb://<any zip>`.
3. `aws lambda create-function-url-config --function-name elon-musk-live-view --auth-type NONE`, then the two public permissions (`lambda:InvokeFunctionUrl` with `--function-url-auth-type NONE`, and `lambda:InvokeFunction`). Links are the access control: without a valid signed token every route but `/dcvjs` returns "Link expired".
4. Run `deploy.sh` and put the URL in `LIVE_VIEW_URL` in `deploy/bot.env`.

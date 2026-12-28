# Deploying

> The older AWS setup. The live bot moved to [a smol machine](smol/README.md) on Dec 27, 2026.

Production is one small EC2 instance managed only through AWS Systems Manager (SSM): no SSH and no inbound ports. Releases go through S3, and secrets live in SSM Parameter Store.

To deploy the club's bot you need AWS access to the club's account as a local AWS CLI profile (put `AWS_PROFILE=...` in `deploy/deploy.env` if it isn't your default), plus the private files `knowledge/people.json`, `knowledge/people.linkedin.json` and `knowledge/internal-notes.md`, so releases keep them. Everything else is in git: `deploy/bot.env` is the live config and `deploy/env.sh` holds the AWS settings. `deploy.sh` refuses to run without the private files unless you pass `--allow-missing-knowledge`. Ask Rishabh ([@rishabhcli](https://github.com/rishabhcli)) for them.

## Layout

| Piece | Details |
|-|-|
| Instance | t4g.small, Amazon Linux 2023 arm64, Name tag `INSTANCE_NAME`, IMDSv2 required, no inbound rules |
| First boot | `user-data.sh`: installs Node (latest v26, checksum-verified), sqlite, and creates the `bot` user and `/opt/elon-musk-bot` |
| Code | `/opt/elon-musk-bot/releases/<timestamp>/`, with `/opt/elon-musk-bot/app` symlinked to the current one; the last 5 are kept |
| Data | `/opt/elon-musk-bot/data/bot.db` (the only state) |
| Secrets | SSM SecureString `$SSM_PREFIX/DISCORD_TOKEN` (plus the optional `$SSM_PREFIX/NOTION_TOKEN` for Notion edits and `$SSM_PREFIX/LIVE_VIEW_SECRET` for the browser's live links; `LIVE_BUCKET` is added from the account id), written to `/opt/elon-musk-bot/secrets.env` (mode 600) by `fetch-secrets.sh` before every start. The models (Claude on Bedrock) use the instance role's `bedrock:InvokeModel`, so there is no model key |
| Service | `elon-musk-bot.service` (systemd, restarts on failure, sandboxed, writes only to `data/`) |
| Backups | `elon-musk-bot-backup.timer` runs `backup.sh` daily at 04:30 America/Chicago and uploads `s3://$BUCKET/backups/YYYY-MM-DD.db.gz` |
| Browser | AgentCore custom browser and profile (`BROWSER_ID`, `BROWSER_PROFILE_ID` in `bot.env`), recordings in `s3://$BUCKET/browser-recordings/`, live frames in `live/`. The live page is a separate Lambda: [live-view/README.md](live-view/README.md). Details in [docs/BROWSER.md](../docs/BROWSER.md#setting-it-up-from-scratch) |
| S3 lifecycle | `releases/` and `backups/` expire after 30 days, `browser-recordings/` after 30, `live/` after 14 |

The instance role needs `AmazonSSMManagedInstanceCore` plus:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"],
      "Resource": "arn:aws:ssm:<region>:<account>:parameter/elon-musk-bot/*" },
    { "Effect": "Allow", "Action": "kms:Decrypt", "Resource": "*",
      "Condition": { "StringEquals": { "kms:ViaService": "ssm.<region>.amazonaws.com" } } },
    { "Effect": "Allow", "Action": "s3:GetObject", "Resource": "arn:aws:s3:::<bucket>/releases/*" },
    { "Effect": "Allow", "Action": "s3:PutObject", "Resource": "arn:aws:s3:::<bucket>/backups/*" }
  ]
}
```

Whoever deploys needs `ec2:DescribeInstances`, `ssm:SendCommand` and `ssm:GetCommandInvocation` on the instance, and `s3:PutObject` on `releases/`.

## Scripts

All of them load `env.sh`, which holds the club's AWS settings and reads your optional `deploy/deploy.env`. The bucket is `elon-musk-bot-deploy-<account id>`, worked out from whatever credentials you're using.

```sh
deploy/deploy.sh                 # verify, upload, npm ci, restart, health check (rolls back on failure)
deploy/deploy.sh --register      # same, and re-register slash commands
deploy/deploy.sh --no-restart    # install only
deploy/deploy.sh --allow-missing-knowledge   # ship without the private knowledge files (the live bot loses them)
deploy/logs.sh 200               # service status and the last 200 journal lines
deploy/remote.sh script.sh 240   # run any local script on the instance as root, print its output
```

`deploy.sh` refuses to ship code that fails `npm run verify` (parse, imports, module load, lint, unit tests). After the restart it waits up to 90 seconds for `[bot] logged in as` in the journal. If the bot doesn't log in, it puts the previous release back, restarts it, prints `ROLLED BACK` and exits non-zero. The last five releases stay in `/opt/elon-musk-bot/releases`. It tars the working tree (without `node_modules`, `data`, `.git`, `.env` or databases), so your local `deploy/bot.env`, `deploy/deploy.env` and `knowledge/people*.json` ship with the release. Deploying from a checkout without them gives the live bot an empty people directory.

Dry-run a question on the server against the live database. Nothing is posted:

```sh
cat > /tmp/q.sh <<'EOF'
cd /opt/elon-musk-bot/app
runuser -u bot -- env HOME=/opt/elon-musk-bot/.home PATH=/usr/local/bin:/usr/bin bash -c \
  "set -a; . deploy/bot.env; . /opt/elon-musk-bot/secrets.env; set +a; timeout 200 node scripts/ask.js --user <user id> --channel <channel id> 'your question'"
EOF
deploy/remote.sh /tmp/q.sh 240
```

## Common tasks

Rotate the Discord token or the LLM key:

```sh
aws ssm put-parameter --overwrite --type SecureString --name /elon-musk-bot/DISCORD_TOKEN --value "file://token.txt"
deploy/deploy.sh   # or restart the service; the unit refetches secrets on start
```

New Bedrock API key (for an IAM user with Bedrock access):

```sh
aws iam create-service-specific-credential --user-name <bedrock user> --service-name bedrock.amazonaws.com --credential-age-days <days>
```

Restore a backup: stop the service, `aws s3 cp s3://$BUCKET/backups/<day>.db.gz -`, gunzip it to `/opt/elon-musk-bot/data/bot.db` (owned by `bot`), delete the old `-wal` and `-shm` files, then start the service.

Stop the bot: `systemctl disable --now elon-musk-bot` through `remote.sh`, or stop the instance.

## Setting it up from scratch

[docs/HOW-IT-WAS-BUILT.md](../docs/HOW-IT-WAS-BUILT.md#3-aws) has the full command for each step.

1. Create the S3 bucket (`elon-musk-bot-deploy-<account id>`, or set `BUCKET`) with the two 30-day lifecycle rules, the instance role above, and a security group with no inbound rules.
2. Put the two secrets in Parameter Store under `SSM_PREFIX`.
3. Launch a t4g.small with Amazon Linux 2023 arm64, the role, the security group, `deploy/user-data.sh` as user data, and the Name tag from `INSTANCE_NAME`.
4. Change the defaults in `deploy/env.sh` (or override them in `deploy/deploy.env`) and the ids in `deploy/bot.env`, then run `deploy/deploy.sh --register`.

Rough monthly cost: t4g.small about $12.30, a 16 GB gp3 volume about $1.30, a public IPv4 address about $3.70, S3 under $0.10. About $17 in total, plus model usage.

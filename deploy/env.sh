# Sourced by the deploy scripts, on your machine and on the instance. The club's AWS settings are the
# defaults below. deploy/deploy.env (optional, gitignored) overrides them, e.g. AWS_PROFILE=myprofile.
DEPLOY_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [ -f "$DEPLOY_DIR/deploy.env" ]; then set -a; . "$DEPLOY_DIR/deploy.env"; set +a; fi
export AWS_REGION=${AWS_REGION:-us-east-2}
export AWS_DEFAULT_REGION=$AWS_REGION
INSTANCE_NAME=${INSTANCE_NAME:-elon-musk-bot}
SSM_PREFIX=${SSM_PREFIX:-/elon-musk-bot}
export PATH=/usr/local/bin:$PATH
# Releases and backups go to elon-musk-bot-deploy-<account id>, in whichever account the credentials
# belong to, so the account id never has to be written down.
need_bucket() {
  [ -n "${BUCKET:-}" ] && return
  local acct
  acct=$(aws sts get-caller-identity --query Account --output text 2>/dev/null) || acct=""
  case $acct in ''|None) echo "can't work out BUCKET: aws sts get-caller-identity failed (log in to AWS, or set BUCKET in deploy/deploy.env)" >&2; exit 1;; esac
  BUCKET=elon-musk-bot-deploy-$acct
}

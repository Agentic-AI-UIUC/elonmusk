# Sourced by the deploy scripts. Loads deploy/deploy.env (gitignored; copy deploy/deploy.env.example).
# On your machine it sets the AWS profile/region; on the instance it only provides BUCKET and SSM_PREFIX.
DEPLOY_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [ -f "$DEPLOY_DIR/deploy.env" ]; then set -a; . "$DEPLOY_DIR/deploy.env"; set +a; fi
export AWS_REGION=${AWS_REGION:-us-east-2}
export AWS_DEFAULT_REGION=$AWS_REGION
INSTANCE_NAME=${INSTANCE_NAME:-elon-musk-bot}
SSM_PREFIX=${SSM_PREFIX:-/elon-musk-bot}
export PATH=/usr/local/bin:$PATH
need_bucket() { [ -n "${BUCKET:-}" ] || { echo "BUCKET is not set: copy deploy/deploy.env.example to deploy/deploy.env (ask the maintainer for the values)" >&2; exit 1; }; }

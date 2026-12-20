#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$script_dir/.."
if [[ -f .env.local ]]; then
  set -a
  source .env.local
  set +a
fi

: "${DEPLOY_KEY:?DEPLOY_KEY is required}"
: "${DEPLOY_USER:?DEPLOY_USER is required}"
: "${DEPLOY_HOST:?DEPLOY_HOST is required}"
: "${DEPLOY_PATH:?DEPLOY_PATH is required}"

mkdir -p public/uploads
rsync -az -e "ssh -o BatchMode=yes -o ConnectTimeout=12 -i $DEPLOY_KEY" \
  "$DEPLOY_USER@$DEPLOY_HOST:$DEPLOY_PATH/public/uploads/" public/uploads/

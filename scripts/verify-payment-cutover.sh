#!/usr/bin/env bash
set -Eeuo pipefail

: "${DEPLOY_KEY:?DEPLOY_KEY is required}"
: "${DEPLOY_USER:?DEPLOY_USER is required}"
: "${DEPLOY_HOST:?DEPLOY_HOST is required}"

expected_status=${1:-stopped}
if [[ "$expected_status" != stopped && "$expected_status" != online ]]; then
  echo "Invalid payment cutover state." >&2
  exit 1
fi
if [[ "$expected_status" == stopped && "${DEPLOY_PAYMENT_CUTOVER_CONFIRMED:-false}" != true ]]; then
  echo "Deployment blocked: pause payment traffic, drain in-flight requests, stop the app, then explicitly confirm the payment cutover." >&2
  exit 1
fi

# Parse on the server. PM2's JSON contains environment values which must not be
# downloaded or printed. Fail closed if process state cannot be verified.
ssh -o BatchMode=yes -o ConnectTimeout=12 -i "$DEPLOY_KEY" "$DEPLOY_USER@$DEPLOY_HOST" \
  "pm2 jlist | node -e 'let input=\"\"; process.stdin.on(\"data\", chunk => input += chunk); process.stdin.on(\"end\", () => { try { const apps=JSON.parse(input).filter(app => app.name === \"textilepoms\"); if (apps.length !== 1 || apps[0].pm2_env.status !== process.argv[1]) process.exit(1); } catch { process.exit(1); } });' '$expected_status'" \
  || { echo "Deployment blocked: expected exactly one textilepoms PM2 process in $expected_status state." >&2; exit 1; }

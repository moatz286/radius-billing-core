#!/usr/bin/env bash
# Creates the first super admin on an environment, once. The password is typed here (hidden) and never printed or stored.
# Usage: infra/bootstrap-owner.sh <email> [production|staging]
set -eu
EMAIL=${1:?usage: bootstrap-owner.sh <email> [production|staging]}; ENVN=${2:-production}
G=${GCLOUD:-gcloud}; P=${PROJECT:-orbital-ship-515911-f1}; R=${REGION:-me-central1}
URL=$($G run services describe "radius-api-$ENVN" --region "$R" --project "$P" --format="value(status.url)")
read -rsp "Password for $EMAIL (12+ characters): " PW; echo
read -rsp "Again: " PW2; echo
[ "$PW" = "$PW2" ] || { echo "Passwords differ."; exit 1; }
[ ${#PW} -ge 12 ] || { echo "Too short."; exit 1; }
TOKEN=$($G secrets versions access latest --secret "radius-bootstrap-token-$ENVN" --project "$P")
BODY=$(EMAIL="$EMAIL" PW="$PW" node -e 'console.log(JSON.stringify({email:process.env.EMAIL,password:process.env.PW}))')
code=$(curl -s -o /tmp/bootstrap-owner.out -w '%{http_code}' -X POST "$URL/auth/bootstrap" -H "content-type: application/json" -H "x-bootstrap-token: $TOKEN" --data "$BODY")
echo "HTTP $code"; cat /tmp/bootstrap-owner.out | sed -E 's/"password":"[^"]*"/"password":"..."/'; echo; rm -f /tmp/bootstrap-owner.out

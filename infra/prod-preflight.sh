#!/usr/bin/env bash
# Read-only check of everything a production deploy needs. Changes nothing; prints no secret values.
# Usage: infra/prod-preflight.sh   (needs gcloud and gh logged in)
set -u
G=${GCLOUD:-gcloud}; P=${PROJECT:-orbital-ship-515911-f1}; R=${REGION:-me-central1}; REPO=${REPO:-moatz286/radius-billing-core}
fail=0; ok(){ echo "  OK    $*"; }; bad(){ echo "  FAIL  $*"; fail=1; }
host(){ sed -E 's#^[a-z]+://([^@]*@)?([^/:?]+).*#\2#'; }

echo "Secrets (production)"
for s in database-url jwt-secret bootstrap-token secret-key redis-url observe-app-key observe-app-secret; do
  $G secrets versions list "radius-$s-production" --project "$P" --filter="state=ENABLED" --limit=1 --format="value(name)" 2>/dev/null | grep -q . && ok "radius-$s-production" || bad "radius-$s-production missing"
done

echo "Redis host in the secret matches the instance"
want=$($G redis instances describe radius-redis-production --region "$R" --project "$P" --format="value(host)" 2>/dev/null)
have=$($G secrets versions access latest --secret radius-redis-url-production --project "$P" 2>/dev/null | host)
[ -n "$want" ] && [ "$want" = "$have" ] && ok "redis host $want" || bad "secret says '$have', instance is '$want'"

echo "Database"
$G sql databases list --instance radius-postgres --project "$P" --format="value(name)" 2>/dev/null | grep -qx radius_production && ok "radius_production exists" || bad "radius_production missing"
$G sql instances describe radius-postgres --project "$P" --format="value(settings.backupConfiguration.enabled,settings.backupConfiguration.pointInTimeRecoveryEnabled)" 2>/dev/null | grep -q "True.*True" && ok "backups and point-in-time recovery on" || bad "backups/PITR off"
[ "$($G sql instances describe radius-postgres --project "$P" --format='value(settings.availabilityType)' 2>/dev/null)" = REGIONAL ] && ok "high availability" || echo "  WARN  database is single-zone (no automatic failover)"

echo "GitHub production environment variables"
vars=$(gh variable list --env production --repo "$REPO" 2>/dev/null | awk '{print $1}')
for v in CORS_ORIGINS PORTAL_BASE_URL RADACCT_ARCHIVE_BUCKET RECEIPTS_BUCKET; do echo "$vars" | grep -qx "$v" && ok "$v" || bad "$v not set"; done
for v in WG_HUB_ENDPOINT WG_HUB_PUBLIC_KEY WG_HUB_TUNNEL_IP; do echo "$vars" | grep -qx "$v" && ok "$v" || echo "  WARN  $v not set (router tunnels need the hub)"; done

echo "Production services"
$G run services list --project "$P" --region "$R" --format="value(metadata.name)" 2>/dev/null | grep -q -- '-production$' && ok "production Cloud Run services exist" || echo "  INFO  no production services yet (first deploy creates them)"

echo; [ $fail = 0 ] && echo "READY: nothing blocking." || echo "NOT READY: fix the FAIL lines above."
exit $fail

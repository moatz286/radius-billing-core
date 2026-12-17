#!/bin/bash
# Runs on the hub VM every minute (systemd timer). Makes the machine match what the database and the
# registry say, and is safe to run any number of times:
#   - writes the environment (database login, encryption key) from Secret Manager
#   - keeps the WireGuard tunnel up, with one peer per active router in the `nas` table
#   - runs the newest FreeRADIUS and net-worker images, replacing a container only when its image or
#     its environment changed
#   - restarts FreeRADIUS when the set of routers (or a router's secret) changed, because it reads
#     them at start
# Settings come from instance metadata attributes, so this file is the only thing that is deployed.
set -euo pipefail
umask 077

# One pass at a time: the timer, the first boot and a person may all start one.
exec 9>/var/lock/radius-reconcile.lock
flock -n 9 || exit 0

MD=http://metadata.google.internal/computeMetadata/v1
attr() { curl -sf -H 'Metadata-Flavor: Google' "$MD/instance/attributes/$1"; }
PROJECT=$(attr project); REGION=$(attr region); REPO=$(attr repository); ENVN=$(attr environment)
ENV_SECRET=$(attr env-secret); WG_SECRET=$(attr wg-key-secret)
WG_ADDRESS=$(attr wg-address); WG_PORT=$(attr wg-port)
REG="$REGION-docker.pkg.dev/$PROJECT/$REPO"
STATE=/var/lib/radius; ETC=/etc/radius
mkdir -p "$STATE" "$ETC" /etc/wireguard

log() { logger -t radius-reconcile -- "$*"; echo "$*"; }

TOKEN=$(curl -sf -H 'Metadata-Flavor: Google' "$MD/instance/service-accounts/default/token" | jq -r .access_token)
secret() {
  curl -sf -H "Authorization: Bearer $TOKEN" \
    "https://secretmanager.googleapis.com/v1/projects/$PROJECT/secrets/$1/versions/latest:access" | jq -r .payload.data | base64 -d
}

# ---- environment -------------------------------------------------------------------------------
secret "$ENV_SECRET" > "$ETC/env.new"
ENV_CHANGED=0
if ! cmp -s "$ETC/env.new" "$ETC/env" 2>/dev/null; then mv "$ETC/env.new" "$ETC/env"; ENV_CHANGED=1; log "environment updated"; else rm -f "$ETC/env.new"; fi
# Read one value without sourcing the file: a URL holds characters the shell treats specially.
PSQL_URL=$(grep -m1 '^PSQL_URL=' "$ETC/env" | cut -d= -f2-)

# ---- WireGuard ---------------------------------------------------------------------------------
if [ ! -s /etc/wireguard/hub.key ] || ! [ "$(secret "$WG_SECRET")" = "$(cat /etc/wireguard/hub.key)" ]; then
  secret "$WG_SECRET" > /etc/wireguard/hub.key
fi
cat > /etc/wireguard/wg0.conf.new <<CONF
[Interface]
Address = $WG_ADDRESS
ListenPort = $WG_PORT
PrivateKey = $(cat /etc/wireguard/hub.key)
CONF
if ! cmp -s /etc/wireguard/wg0.conf.new /etc/wireguard/wg0.conf 2>/dev/null; then
  mv /etc/wireguard/wg0.conf.new /etc/wireguard/wg0.conf
  systemctl restart wg-quick@wg0
else
  rm -f /etc/wireguard/wg0.conf.new
fi
systemctl is-active --quiet wg-quick@wg0 || systemctl start wg-quick@wg0

# Tell whoever sets up routers what the hub's public key is (readable with gcloud, no SSH needed).
curl -sf -X PUT -H 'Metadata-Flavor: Google' --data "$(wg pubkey < /etc/wireguard/hub.key)" \
  "$MD/instance/guest-attributes/radius/hub-public-key" >/dev/null || true

# One peer per active router. A value that is not a key or an address is skipped, never written out.
PEERS=$(mktemp)
{
  wg-quick strip wg0
  psql "$PSQL_URL" -At -F ' ' -c 'select "wgPublicKey", "tunnelIp" from nas where "isActive" order by id' |
    while read -r key ip; do
      if [[ "$key" =~ ^[A-Za-z0-9+/]{43}=$ ]] && [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
        printf '\n[Peer]\nPublicKey = %s\nAllowedIPs = %s/32\n' "$key" "$ip"
      else
        log "skipping a router with a malformed key or address"
      fi
    done
} > "$PEERS"
wg syncconf wg0 "$PEERS"
rm -f "$PEERS"

# What the hub sees of each tunnel (last handshake, bytes), written to the nas table for the API's VPN monitoring. Keys are
# checked before they are used in the statement.
wg show wg0 dump | tail -n +2 | while IFS=$'\t' read -r key _psk _endpoint _ips handshake rx tx _keepalive; do
  if [[ "$key" =~ ^[A-Za-z0-9+/]{43}=$ ]] && [[ "$handshake" =~ ^[0-9]+$ ]] && [[ "$rx" =~ ^[0-9]+$ ]] && [[ "$tx" =~ ^[0-9]+$ ]]; then
    printf "UPDATE nas SET \"wgHandshakeAt\" = CASE WHEN %s > 0 THEN to_timestamp(%s) AT TIME ZONE 'UTC' END, \"wgRxBytes\" = %s, \"wgTxBytes\" = %s, \"wgCheckedAt\" = now() AT TIME ZONE 'UTC' WHERE \"wgPublicKey\" = '%s';\n" "$handshake" "$handshake" "$rx" "$tx" "$key"
  fi
done | psql "$PSQL_URL" -q -v ON_ERROR_STOP=0 >/dev/null || log "could not record tunnel state"

# ---- remote Winbox -----------------------------------------------------------------------------
# A router whose remote access is switched on (and not yet expired) is reachable at <hub>:<its port> until the API's end time: the
# hub forwards that port to the router's Winbox (8291) through the tunnel. The rules are rebuilt every pass, so an expired or
# switched-off router drops out within a minute. Connections already open stay up (conntrack).
sysctl -qw net.ipv4.ip_forward=1
for spec in "nat PREROUTING RADIUS_WINBOX_DNAT" "nat POSTROUTING RADIUS_WINBOX_SNAT" "filter FORWARD RADIUS_WINBOX_FWD"; do
  read -r tbl parent chain <<<"$spec"
  iptables -t "$tbl" -N "$chain" 2>/dev/null || true
  iptables -t "$tbl" -C "$parent" -j "$chain" 2>/dev/null || iptables -t "$tbl" -I "$parent" -j "$chain"
  iptables -t "$tbl" -F "$chain"
done
psql "$PSQL_URL" -At -F ' ' -c "select \"winboxPort\", \"tunnelIp\" from nas where \"isActive\" and \"winboxPort\" is not null and \"winboxUntil\" > now() at time zone 'utc'" |
  while read -r port ip; do
    if [[ "$port" =~ ^[0-9]{4,5}$ ]] && [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
      iptables -t nat -A RADIUS_WINBOX_DNAT -p tcp --dport "$port" -j DNAT --to-destination "$ip:8291"
      iptables -t nat -A RADIUS_WINBOX_SNAT -o wg0 -d "$ip" -p tcp --dport 8291 -j MASQUERADE
      iptables -A RADIUS_WINBOX_FWD -d "$ip" -p tcp --dport 8291 -j ACCEPT
    fi
  done

# ---- containers --------------------------------------------------------------------------------
echo "$TOKEN" | docker login -u oauth2accesstoken --password-stdin "$REGION-docker.pkg.dev" >/dev/null 2>&1

run_container() { # name, image, extra docker args...
  local name=$1 image=$2; shift 2
  docker pull -q "$image" >/dev/null
  local want have
  want=$(docker image inspect --format '{{.Id}}' "$image")
  have=$(docker inspect --format '{{.Image}}' "$name" 2>/dev/null || true)
  if [ "$want" != "$have" ] || [ "$ENV_CHANGED" = 1 ] || [ "$(docker inspect --format '{{.State.Running}}' "$name" 2>/dev/null || echo false)" != true ]; then
    log "starting $name from $image"
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker run -d --name "$name" --restart always --network host --env-file "$ETC/env" \
      --log-driver gcplogs --log-opt "gcp-project=$PROJECT" --log-opt labels=name \
      "$@" "$image" >/dev/null
    return 0
  fi
  return 1
}

FR_STARTED=0
run_container freeradius "$REG/radius-freeradius:$ENVN" && FR_STARTED=1
run_container net-worker "$REG/radius-net-worker:$ENVN" -e NODE_ENV=production -e PORT=8080 || true

# FreeRADIUS reads the routers (the nas table) only when it starts.
HASH=$(psql "$PSQL_URL" -At -c 'select nasname, secret from nas where "isActive" order by nasname' | sha256sum | cut -d' ' -f1)
if [ -f "$STATE/clients.hash" ] && [ "$HASH" != "$(cat "$STATE/clients.hash")" ] && [ "$FR_STARTED" = 0 ]; then
  log "the routers changed: restarting freeradius"
  docker restart freeradius >/dev/null
fi
echo "$HASH" > "$STATE/clients.hash"

docker image prune -f >/dev/null 2>&1 || true
date -u +%FT%TZ > "$STATE/last-run"

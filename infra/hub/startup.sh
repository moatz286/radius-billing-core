#!/bin/bash
# The VM's startup script: installs what the hub needs and the timer that runs reconcile.sh. Everything
# that changes lives in reconcile.sh (fetched from instance metadata each run), not here.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

if ! command -v docker >/dev/null || ! command -v wg >/dev/null || ! command -v psql >/dev/null || ! command -v jq >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq docker.io wireguard-tools postgresql-client jq curl ca-certificates
fi
systemctl enable --now docker

cat > /usr/local/bin/radius-reconcile <<'RUN'
#!/bin/bash
set -euo pipefail
curl -sf -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/reconcile-script -o /usr/local/bin/radius-reconcile.sh.new
install -m 700 /usr/local/bin/radius-reconcile.sh.new /usr/local/bin/radius-reconcile.sh
rm -f /usr/local/bin/radius-reconcile.sh.new
exec /usr/local/bin/radius-reconcile.sh
RUN
chmod 700 /usr/local/bin/radius-reconcile

cat > /etc/systemd/system/radius-reconcile.service <<'UNIT'
[Unit]
Description=Make the hub match the database and the registry
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/radius-reconcile
UNIT
cat > /etc/systemd/system/radius-reconcile.timer <<'UNIT'
[Unit]
Description=Reconcile the hub every minute

[Timer]
OnBootSec=15s
OnUnitInactiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now radius-reconcile.timer
systemctl start radius-reconcile.service || true  # the first pass, so the hub is up without waiting

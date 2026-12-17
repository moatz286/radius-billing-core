#!/bin/bash
# Runs the FreeRADIUS end-to-end test: a real FreeRADIUS and a real PostgreSQL, the real API on
# top, and the application's own tests talking RADIUS to it.
#
#   infra/freeradius/e2e.sh
#
# Needs Docker. Everything it starts is removed again, whatever the outcome.
set -euo pipefail
cd "$(dirname "$0")/../.."

NET=frnet; PG=fr-pg; FR=fr-server
DB=radius_fr_e2e
cleanup() { docker rm -f "$FR" "$PG" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT; cleanup

docker network create "$NET" >/dev/null
# fsync off and memory-backed: this database only lives for the test.
docker run -d --name "$PG" --network "$NET" --tmpfs /var/lib/postgresql/data:rw,size=1g \
  -e POSTGRES_PASSWORD=pw -e POSTGRES_DB="$DB" -e PGDATA=/var/lib/postgresql/data/pgdata \
  postgres:15 -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=200 >/dev/null
for _ in $(seq 1 40); do docker exec "$PG" pg_isready -U postgres -d "$DB" >/dev/null 2>&1 && break; sleep 1; done

docker build -q -t radius-fr:test infra/freeradius >/dev/null

# Migrate, and register the test network as a NAS (FreeRADIUS reads clients when it starts).
SUBNET=$(docker network inspect "$NET" -f '{{(index .IPAM.Config 0).Subnet}}')
RUN=(docker run --rm --network "$NET" -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD":/app -w /app
     -e DATABASE_URL="postgresql://postgres:pw@$PG:5432/$DB"
     -e TEST_DATABASE_URL="postgresql://postgres:pw@$PG:5432/postgres"
     -e FREERADIUS_HOST="$FR" -e FREERADIUS_SECRET=testing123 -e FREERADIUS_DB="$DB" node:22-slim)
"${RUN[@]}" npx prisma migrate deploy >/dev/null
docker exec "$PG" psql -U postgres -d "$DB" -q -c "INSERT INTO nas (nasname, shortname, type, secret, \"tenantId\", \"tunnelIp\", \"wgPublicKey\")
  VALUES ('$SUBNET', 'tests', 'other', 'testing123', gen_random_uuid(), '10.200.1.2', 'test-key')"

docker run -d --name "$FR" --network "$NET" -e RADIUS_DB_HOST="$PG" -e RADIUS_DB_USER=postgres \
  -e RADIUS_DB_PASSWORD=pw -e RADIUS_DB_NAME="$DB" radius-fr:test freeradius -X >/dev/null
for _ in $(seq 1 30); do docker logs "$FR" 2>&1 | grep -q "Ready to process requests" && break; sleep 1; done
docker logs "$FR" 2>&1 | grep -q "Ready to process requests" || { docker logs "$FR" 2>&1 | tail -30; echo "FreeRADIUS did not start"; exit 1; }

if ! "${RUN[@]}" npx vitest run apps/api/src/e2e; then
  docker logs "$FR" > "${FR_LOG:-/tmp/freeradius-e2e.log}" 2>&1
  echo "FreeRADIUS debug log saved to ${FR_LOG:-/tmp/freeradius-e2e.log}"
  exit 1
fi

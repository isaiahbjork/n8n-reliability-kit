#!/usr/bin/env bash
# Starts the local stack and loads the kit into it:
#   n8n 3.4.4 and Mailpit in Docker, the CRM stand-in on the host, then scripts/provision.mjs.
# Same services as docker-compose.yml, with plain `docker run` so it works without the compose plugin.
#
# N8N_RUNNERS_MAX_CONCURRENCY=32: the kit's outbound calls run inside Code nodes, and a call that is
# backing off holds a task-runner slot while it waits. With n8n's default of 10 slots, a CRM outage
# queued new deliveries' intake behind those waits (ack p95 8 s); with 32 it stayed under 1 s.
#
#   npm run up                    # production schedules
#   npm run up -- --fast          # the chaos run's schedules (needed for npm run chaos)
#   ENV_FILE=/path/to/.env npm run up
#
# ENV_FILE (default: ./.env if it exists) is handed to the n8n container with --env-file, so an
# ANTHROPIC_API_KEY in it reaches n8n without passing through this shell. Without one, the digest
# skips the optional two-line failure explanation and everything else runs the same.
set -euo pipefail
cd "$(dirname "$0")/.."

N8N_PORT=${N8N_PORT:-45678}
MAILPIT_PORT=${MAILPIT_PORT:-45725}
STANDINS_PORT=${STANDINS_PORT:-45710}
N8N_IMAGE=${N8N_IMAGE:-n8nio/n8n:3.4.4}
ENV_FILE=${ENV_FILE:-}
if [ -z "$ENV_FILE" ] && [ -f .env ]; then ENV_FILE=.env; fi

mkdir -p .run
if [ -f .run/standins.pid ] && kill -0 "$(cat .run/standins.pid)" 2>/dev/null; then
  echo "stand-ins already running (pid $(cat .run/standins.pid))"
else
  STANDINS_PORT=$STANDINS_PORT nohup node standins/server.mjs > .run/standins.log 2>&1 &
  echo $! > .run/standins.pid
fi

docker network create relkit >/dev/null 2>&1 || true
docker rm -f relkit-n8n relkit-mailpit >/dev/null 2>&1 || true
docker run -d --name relkit-mailpit --network relkit -p "$MAILPIT_PORT:8025" axllent/mailpit:v1.27 >/dev/null

env_args=()
if [ -n "$ENV_FILE" ]; then env_args=(--env-file "$ENV_FILE"); fi

docker run -d --name relkit-n8n --network relkit -p "$N8N_PORT:5678" \
  --add-host host.docker.internal:host-gateway \
  -v relkit-n8n-data:/home/node/.n8n \
  ${env_args[@]+"${env_args[@]}"} \
  -e GENERIC_TIMEZONE=UTC -e TZ=UTC \
  -e WEBHOOK_URL="http://localhost:$N8N_PORT/" \
  -e N8N_BLOCK_ENV_ACCESS_IN_NODE=false \
  -e DB_SQLITE_POOL_SIZE=3 \
  -e N8N_RUNNERS_MAX_CONCURRENCY=32 \
  -e N8N_DIAGNOSTICS_ENABLED=false -e N8N_PERSONALIZATION_ENABLED=false \
  -e N8N_SECURE_COOKIE=false \
  -e NODE_FUNCTION_ALLOW_BUILTIN=crypto \
  -e KIT_CRM_BASE="${KIT_CRM_BASE:-http://host.docker.internal:$STANDINS_PORT/kit}" \
  -e KIT_CRM_TYPICAL_BASE="http://host.docker.internal:$STANDINS_PORT/typical" \
  -e KIT_ALERT_TO="${KIT_ALERT_TO:-ops@example.com}" \
  -e KIT_ALERT_FROM="${KIT_ALERT_FROM:-n8n-kit@example.com}" \
  -e KIT_SELF_BASE="http://localhost:5678" \
  -e KIT_PUBLIC_BASE="http://localhost:$N8N_PORT" \
  "$N8N_IMAGE" >/dev/null

printf 'waiting for n8n'
for _ in $(seq 1 90); do
  if curl -fs "http://localhost:$N8N_PORT/healthz" >/dev/null 2>&1; then break; fi
  printf '.'; sleep 1
done
echo
[ "${SKIP_PROVISION:-}" = 1 ] || N8N_PORT=$N8N_PORT node scripts/provision.mjs ${@+"$@"} ${PROVISION_ARGS:-}
echo "n8n      http://localhost:$N8N_PORT"
echo "mailpit  http://localhost:$MAILPIT_PORT"
echo "crm      http://localhost:$STANDINS_PORT"

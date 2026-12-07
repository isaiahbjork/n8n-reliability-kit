#!/usr/bin/env bash
# Stops what scripts/up.sh started. Keeps the n8n volume (relkit-n8n-data) unless you pass --volumes.
set -uo pipefail
cd "$(dirname "$0")/.."
docker rm -f relkit-n8n relkit-mailpit >/dev/null 2>&1 && echo "containers removed"
if [ -f .run/standins.pid ]; then kill "$(cat .run/standins.pid)" 2>/dev/null && echo "stand-ins stopped"; fi
if [ "${1:-}" = "--volumes" ]; then docker volume rm relkit-n8n-data >/dev/null && echo "volume removed"; fi
docker network rm relkit >/dev/null 2>&1 || true

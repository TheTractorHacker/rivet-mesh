#!/usr/bin/env bash
# Creates a MeshCentral account while the server is stopped (MeshCentral's local database allows one process at a time).
#   ./scripts/create-account.sh <name> [--admin]
# Technician accounts get a random password nobody knows: Rivet signs them in with a short-lived login cookie, never a password.
# --admin asks for a password (or reads RIVET_MESH_ADMIN_PASSWORD). The password is passed to MeshCentral's CLI, so it is briefly visible
# in the process list of this machine; run this on a machine you control.
set -euo pipefail
cd "$(dirname "$0")/.."
name="${1:-}"; shift || true
[[ "$name" =~ ^[A-Za-z0-9._-]{1,100}$ ]] || { echo "usage: $0 <name: letters, digits, . _ -> [--admin]" >&2; exit 2; }
admin=""
if [ "${1:-}" = "--admin" ]; then
  admin="--admin"; pass="${RIVET_MESH_ADMIN_PASSWORD:-}"
  if [ -z "$pass" ]; then read -r -s -p "Password for $name (12+ characters): " pass; echo; fi
  [ "${#pass}" -ge 12 ] || { echo "password must be at least 12 characters" >&2; exit 2; }
elif [ $# -gt 0 ]; then echo "unknown option: $1" >&2; exit 2
else pass="$(head -c 48 /dev/urandom | base64 | tr -d '=+/' | head -c 40)Aa1!"; fi
if [ -f docker-compose.yml ] && command -v docker >/dev/null 2>&1 && docker compose ps -q mesh 2>/dev/null | grep -q .; then
  docker compose stop mesh
  docker compose run --rm --no-deps mesh node node_modules/meshcentral/meshcentral.js --datapath /data --createaccount "$name" --pass "$pass" --domain "" $admin
  docker compose start mesh
else
  data="${RIVET_MESH_DATA:-./data}"
  node node_modules/meshcentral/meshcentral.js --datapath "$data" --createaccount "$name" --pass "$pass" --domain "" $admin
fi
echo "Account '$name' created."

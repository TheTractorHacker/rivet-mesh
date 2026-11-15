#!/usr/bin/env bash
# First-time setup: creates .env with a freshly generated login cookie key. Usage: ./scripts/setup.sh mesh.example.com [proxy-ip-or-cidr]
set -euo pipefail
cd "$(dirname "$0")/.."
host="${1:-}"; proxy="${2:-}"
[ -n "$host" ] || { echo "usage: $0 <public DNS name> [reverse-proxy IP or CIDR]" >&2; exit 2; }
[ ! -e .env ] || { echo ".env already exists; not overwriting it (it holds your login key). Edit it by hand or delete it first." >&2; exit 1; }
if command -v openssl >/dev/null 2>&1; then key="$(openssl rand -hex 80)"; else key="$(node -e "console.log(require('crypto').randomBytes(80).toString('hex'))")"; fi
umask 077
sed -e "s|^RIVET_MESH_HOSTNAME=.*|RIVET_MESH_HOSTNAME=${host}|" \
    -e "s|^RIVET_MESH_LOGIN_KEY=.*|RIVET_MESH_LOGIN_KEY=${key}|" \
    -e "s|^RIVET_MESH_TRUSTED_PROXY=.*|RIVET_MESH_TRUSTED_PROXY=${proxy}|" \
    -e "s|^RIVET_MESH_CERT_URL=.*|RIVET_MESH_CERT_URL=https://${host}/|" .env.example > .env
chmod 600 .env
echo "Created .env (mode 600)."
[ -n "$proxy" ] || echo "NOTE: set RIVET_MESH_TRUSTED_PROXY in .env to your reverse proxy's IP or CIDR before starting (proxy mode requires it)."
cat <<NEXT

Next:
  1. Start the server:            docker compose up -d --build        (or: npm ci && npm start)
  2. Put a TLS reverse proxy in front: ${host}:443 -> 127.0.0.1:4430, WebSockets enabled (see README).
  3. Create the first administrator: ./scripts/create-account.sh <name> --admin
  4. In Rivet (Remote / Mesh settings) enter: server https://${host}, and the login key from .env (RIVET_MESH_LOGIN_KEY).
     Do not paste the key anywhere else or into chat; anyone holding it can sign in as any Mesh account.
NEXT

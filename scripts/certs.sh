#!/usr/bin/env bash
# Create the TLS certificate served by Traefik: infra/certs/cert.pem and key.pem, valid for
# <SHOP_HOSTNAME>, auth.<SHOP_HOSTNAME> and grafana.<SHOP_HOSTNAME> (SHOP_HOSTNAME read from .env).
# Uses mkcert when installed (trusted by browsers that trust the mkcert CA), otherwise openssl (self-signed).
# Usage: scripts/certs.sh [--force]   (--force replaces an existing certificate)
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env ]; then set -a; . ./.env; set +a; fi
host="${SHOP_HOSTNAME:-shop.localhost}"
dir=infra/certs

if [ -f "$dir/cert.pem" ] && [ "${1:-}" != "--force" ]; then
  echo "Certificate already present in $dir (use --force to replace it)."
  exit 0
fi

if command -v mkcert >/dev/null 2>&1; then
  mkcert -cert-file "$dir/cert.pem" -key-file "$dir/key.pem" "$host" "auth.$host" "grafana.$host"
else
  # MSYS_NO_PATHCONV: keeps Git Bash (Windows) from rewriting "/CN=..." as a path; no effect on Linux.
  MSYS_NO_PATHCONV=1 openssl req -x509 -newkey rsa:2048 -nodes -days 365 -sha256 \
    -keyout "$dir/key.pem" -out "$dir/cert.pem" -subj "/CN=$host" \
    -addext "subjectAltName=DNS:$host,DNS:auth.$host,DNS:grafana.$host"
  echo "Self-signed certificate created (mkcert not found): browsers will warn, use curl -k."
fi
chmod 600 "$dir/key.pem"
echo "Certificate for $host, auth.$host, grafana.$host written to $dir. Restart Traefik if it is running:"
echo "  docker compose restart traefik"

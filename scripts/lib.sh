#!/usr/bin/env bash
# Helpers shared by the scripts (sourced, not run).

# Repository root, and .env values exported for docker compose and the scripts.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
if [ -f .env ]; then set -a; . ./.env; set +a; fi

log() { printf '\033[1m[%s]\033[0m %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf '\033[31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# docker compose with the Let's Encrypt override when ACME_EMAIL is set.
compose() {
  if [ -n "${ACME_EMAIL:-}" ]; then
    docker compose -f docker-compose.yml -f docker-compose.letsencrypt.yml "$@"
  else
    docker compose "$@"
  fi
}

# Set KEY=VALUE in .env (replace the line, or append it).
set_env() {
  local key="$1" value="$2"
  touch .env
  if grep -q "^${key}=" .env; then
    sed -i "s|^${key}=.*|${key}=${value}|" .env
  else
    printf '%s=%s\n' "$key" "$value" >> .env
  fi
  export "$key=$value"
}

# Health status of a container: healthy, unhealthy, starting, or none.
health_of() {
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$1" 2>/dev/null || echo missing
}

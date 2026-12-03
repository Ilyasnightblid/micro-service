#!/usr/bin/env bash
# Scripted deployment, from a clean environment or to a new version (docs/operations.md).
#
#   scripts/deploy.sh [--build] [VERSION]                 on the server, in the repository checkout
#   scripts/deploy.sh [--build] [VERSION] --ssh HOST:DIR  from another machine, over SSH
#
#   VERSION  git tag to deploy (e.g. v1.0.0): checked out, and images tagged 1.0.0 are used.
#            Without it: the current checkout, with the image tag of .env (TAG, default latest).
#   --build  build the images on the server instead of pulling them from GHCR.
#
# First run: creates .env from .env.example with random passwords, creates the TLS certificate
# (unless ACME_EMAIL is set: Let's Encrypt), then starts everything and waits until every container is healthy.
set -euo pipefail

build=false version="" ssh_target=""
while [ $# -gt 0 ]; do
  case "$1" in
    --build) build=true; shift ;;
    --ssh) ssh_target="$2"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    -*) echo "Unknown option $1" >&2; exit 2 ;;
    *) version="$1"; shift ;;
  esac
done

# Remote mode: check the version out on the server first, so that the server runs the script of that version.
if [ -n "$ssh_target" ]; then
  host="${ssh_target%%:*}" dir="${ssh_target#*:}"
  remote="cd '$dir' && git fetch --tags --quiet"
  [ -n "$version" ] && remote="$remote && git checkout --quiet '$version'"
  remote="$remote && scripts/deploy.sh $($build && echo --build) $version"
  exec ssh -t "$host" "$remote"
fi

. "$(dirname "$0")/lib.sh"

command -v docker >/dev/null || die "Docker Engine with Compose v2 is required"
docker compose version >/dev/null || die "Docker Compose v2 is required (docker compose ...)"

# 1. Configuration: .env with random secrets on the first deployment.
if [ ! -f .env ]; then
  log "Creating .env from .env.example with random passwords"
  hostname_arg="${SHOP_HOSTNAME:-}" acme_arg="${ACME_EMAIL:-}"
  cp .env.example .env
  for key in POSTGRES_PASSWORD ORDERS_DB_PASSWORD CATALOG_DB_PASSWORD PAYMENT_DB_PASSWORD DELIVERY_DB_PASSWORD \
             KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD RABBITMQ_PASS GRAFANA_ADMIN_PASSWORD; do
    set_env "$key" "$(openssl rand -hex 16)"
  done
  # SHOP_HOSTNAME=... / ACME_EMAIL=... given on the command line are kept in the new .env.
  [ -n "$hostname_arg" ] && set_env SHOP_HOSTNAME "$hostname_arg"
  [ -n "$acme_arg" ] && set_env ACME_EMAIL "$acme_arg"
  set -a; . ./.env; set +a
  log "Host: ${SHOP_HOSTNAME}. Passwords are in .env (Keycloak and Grafana admin: KEYCLOAK_ADMIN_PASSWORD, GRAFANA_ADMIN_PASSWORD)"
fi

# 2. Version.
if [ -n "$version" ]; then
  git fetch --tags --quiet
  git checkout --quiet "$version"
  set_env TAG "${version#v}"
fi
log "Deploying $(git describe --tags --always 2>/dev/null || echo 'working tree'), images tag ${TAG:-latest}, host ${SHOP_HOSTNAME:-shop.localhost}"

# 3. TLS certificate (Let's Encrypt when ACME_EMAIL is set).
if [ -z "${ACME_EMAIL:-}" ]; then bash scripts/certs.sh; fi

# 4. Images.
if $build; then
  log "Building images"
  compose build
else
  log "Pulling images"
  compose pull || die "Pull failed: images not published for this tag, or GHCR login needed? Use --build to build them here."
fi

# 5. Start (migrations and realm import run at start-up) and wait until every container is healthy.
log "Starting the stack (first start: about 2 minutes, Keycloak is the slowest)"
compose up -d --remove-orphans --wait --wait-timeout 600
compose ps --format 'table {{.Service}}\t{{.Status}}'

cat <<EOF

Shop      https://${SHOP_HOSTNAME:-shop.localhost}/
Keycloak  https://auth.${SHOP_HOSTNAME:-shop.localhost}/   (admin console: user ${KEYCLOAK_ADMIN:-admin}, password in .env)
Grafana   https://grafana.${SHOP_HOSTNAME:-shop.localhost}/  (user ${GRAFANA_ADMIN_USER:-admin}, password in .env)
Check the workflow end to end:  bash scripts/smoke-test.sh
EOF

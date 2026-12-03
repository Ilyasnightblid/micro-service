#!/usr/bin/env bash
# Restore a dump made by scripts/backup.sh or by the pg-backup container (data loss up to the dump date: RPO 24 h).
#   scripts/restore.sh FILE.sql.gz
#   daily dumps:  docker compose cp pg-backup:/backups/shop-<date>.sql.gz .
# Stops every container that uses the database, replays the dump (it drops and recreates the databases),
# then starts them again. The error "current user cannot be dropped" is expected and harmless.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

file="${1:-}"
[ -f "$file" ] || die "Usage: scripts/restore.sh FILE.sql.gz"
read -r -p "Replace ALL current data with $file? [y/N] " answer
[ "$answer" = y ] || exit 1

users=(order-service catalog-service payment-service delivery-service keycloak pg-backup)
log "Stopping ${users[*]}"
compose stop "${users[@]}"
compose up -d --wait postgres
log "Restoring $file"
gunzip -c "$file" | compose exec -T postgres psql -q -U "${POSTGRES_USER:-shop_admin}" -d postgres >/dev/null
log "Starting the services again"
compose up -d --wait
log "Restore done"

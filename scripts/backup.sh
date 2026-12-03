#!/usr/bin/env bash
# On-demand dump of every database (shop schemas, roles, Keycloak), e.g. before an update.
# The pg-backup container also writes one dump per day in the pg_backups volume (7 days kept).
#   scripts/backup.sh [FILE]     default: backups/shop-<date-time>.sql.gz
set -euo pipefail
. "$(dirname "$0")/lib.sh"

file="${1:-backups/shop-$(date +%Y-%m-%d-%H%M%S).sql.gz}"
mkdir -p "$(dirname "$file")"
compose exec -T postgres pg_dumpall --clean --if-exists -U "${POSTGRES_USER:-shop_admin}" | gzip > "$file"
log "Backup written: $file ($(du -h "$file" | cut -f1))"

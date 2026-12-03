#!/usr/bin/env bash
# Rolling update (or rollback) of ONE service to an image tag, without stopping it (docs/operations.md, Exp 5).
#
#   scripts/update.sh SERVICE TAG [--build]
#   e.g. scripts/update.sh order-service 1.1.0      then, to roll back:  scripts/update.sh order-service 1.0.0
#
# Procedure: start as many new replicas as there are old ones (new image), wait until they are healthy (Traefik routes
# to them as soon as /health/ready answers 200), then stop the old replicas one by one (SIGTERM: in-flight requests
# finish, unacknowledged messages go back to the queue). If a new replica does not become healthy, the new replicas
# are removed and the old ones keep serving. The tag is saved in .env (<SERVICE>_TAG) so that later commands keep it.
# --build builds the image from the current checkout and tags it TAG (no registry needed).
# Database: migrations run at start-up and must be additive, so that the previous version still works (rollback
# without restore). A non-additive migration requires the restore procedure of docs/operations.md.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

service="${1:-}" tag="${2:-}"
[ -n "$service" ] && [ -n "$tag" ] || { sed -n '2,15p' "$0"; exit 2; }
build=false; [ "${3:-}" = "--build" ] && build=true
var="$(echo "$service" | tr 'a-z-' 'A-Z_')_TAG"
previous="${!var:-${TAG:-latest}}"

old_ids=($(compose ps -q "$service"))
count=${#old_ids[@]}
[ "$count" -gt 0 ] || die "$service is not running"
log "$service: $count replica(s) on tag $previous -> $tag"

export "$var=$tag"
if $build; then
  compose build "$service"
elif ! docker image inspect "$(compose config --images "$service" | head -1)" >/dev/null 2>&1; then
  compose pull "$service"
fi

# 1. New replicas next to the old ones (--no-recreate keeps the old containers as they are).
compose up -d --no-deps --no-recreate --scale "$service=$((count * 2))" "$service"
new_ids=()
for id in $(compose ps -q "$service"); do
  [[ " ${old_ids[*]} " == *" $id "* ]] || new_ids+=("$id")
done

# 2. Wait until every new replica is healthy (2 minutes at most).
for id in "${new_ids[@]}"; do
  for _ in $(seq 60); do
    status="$(health_of "$id")"
    [ "$status" = healthy ] && break
    sleep 2
  done
  if [ "$status" != healthy ]; then
    log "New replica $id is $status: removing the new replicas, $service stays on $previous"
    docker stop "${new_ids[@]}" >/dev/null && docker rm "${new_ids[@]}" >/dev/null
    export "$var=$previous"
    exit 1
  fi
done
log "${#new_ids[@]} new replica(s) healthy"

# 3. Let Traefik's health check (5 s) see the new replicas, then stop the old ones one at a time.
sleep 6
for id in "${old_ids[@]}"; do
  log "Stopping old replica $id"
  docker stop --time 30 "$id" >/dev/null
  docker rm "$id" >/dev/null
  sleep 2
done

set_env "$var" "$tag"
compose up -d --no-deps --no-recreate --scale "$service=$count" "$service" >/dev/null
compose ps "$service" --format 'table {{.Name}}\t{{.Image}}\t{{.Status}}'
log "$service updated to $tag (roll back with: scripts/update.sh $service $previous)"

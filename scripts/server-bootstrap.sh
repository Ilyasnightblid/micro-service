#!/usr/bin/env bash
# Prepare a fresh Debian or Ubuntu server for the stack (run once, as root): Docker Engine with the Compose plugin
# from Docker's official apt repository, plus git, curl, jq and openssl. Safe to run again (skips what is installed).
#   sudo bash scripts/server-bootstrap.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)." >&2; exit 1; }
. /etc/os-release
case "$ID" in ubuntu|debian) ;; *) echo "Unsupported distribution: $ID (Debian or Ubuntu expected)" >&2; exit 1 ;; esac

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl git jq openssl

if docker compose version >/dev/null 2>&1; then
  echo "Docker and Compose already installed: $(docker --version)"
else
  # https://docs.docker.com/engine/install/ (apt repository method)
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi

docker compose version
echo "Server ready: $(nproc) CPU, $(free -h | awk '/Mem:/ {print $2}') RAM, $(df -h / | awk 'NR==2 {print $4}') free on /"

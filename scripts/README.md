# scripts

Operations scripts (bash, run on the server from any directory). Details: `docs/operations.md`.

| Script | Purpose |
|---|---|
| `server-bootstrap.sh` | Once, as root on a fresh Debian/Ubuntu server: Docker Engine + Compose (official apt repository), git, curl, jq, openssl |
| `deploy.sh [--build] [VERSION] [--ssh HOST:DIR]` | Deploy from a clean environment or to a new version: `.env` with random passwords, certificate, images (build or pull), start, wait until healthy |
| `smoke-test.sh` | End-to-end check through Traefik: J1, J2, access denials, redirect, Prometheus |
| `update.sh SERVICE TAG [--build]` | Rolling update or rollback of one service, without downtime |
| `backup.sh [FILE]` / `restore.sh FILE` | On-demand dump of every database / restore a dump |
| `certs.sh [--force]` | TLS certificate for `<SHOP_HOSTNAME>`, `auth.` and `grafana.` (mkcert or openssl) |
| `lib.sh` | Helpers sourced by the scripts (`.env`, `compose`, `set_env`, `health_of`) |

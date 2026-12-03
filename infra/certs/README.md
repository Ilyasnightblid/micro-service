# infra/certs

TLS certificate served by Traefik (`cert.pem`, `key.pem`). Git-ignored: never commit a private key.

Create it with `scripts/certs.sh` (reads `SHOP_HOSTNAME` from `.env`). The certificate covers `<SHOP_HOSTNAME>`,
`auth.<SHOP_HOSTNAME>` and `grafana.<SHOP_HOSTNAME>`:
- with [mkcert](https://github.com/FiloSottile/mkcert) installed, it is signed by the local mkcert CA. Install the
  same CA on the machines whose browser opens the shop (`mkcert -CAROOT` shows where `rootCA.pem` is) to avoid warnings;
- otherwise it is self-signed with openssl: browsers warn once per hostname, scripts use `curl -k`.

On a public VM, `docker-compose.letsencrypt.yml` replaces it with Let's Encrypt certificates.

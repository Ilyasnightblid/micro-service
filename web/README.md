# web — demo SPA

Minimal client for the demonstration (Vite + TypeScript + oidc-client-ts, no framework), served as static files by
nginx behind Traefik at `https://<SHOP_HOSTNAME>/`. API calls go to the same host (`/api/v1/...`).

- Login with Keycloak at `https://auth.<SHOP_HOSTNAME>` (Authorization Code + PKCE, client `shop-web`);
  "Register" opens the Keycloak registration page (new accounts are customers).
- One view per role: anonymous and customer browse the catalog (category filters, size/colour choice, stock);
  customer orders (cart, delivery address, `Idempotency-Key` kept until success), follows their orders (progress bar,
  payments, history) and cancels them; staff accepts, rejects (reason) and marks orders ready; courier starts, ends or
  reports a problem on their deliveries (pickup → address card); admin sees every order, cancels, lists couriers and
  has links to Grafana and the Keycloak console. Lists refresh every 3 s.
- Login, registration and logout navigate straight to Keycloak (endpoints known in advance, no discovery request).
- Errors appear in a toast with the contract code and the correlation id, to find the request in `docker compose logs`.
- The SPA only hides buttons; access control is enforced by each service.

```bash
npm install
npm run build        # type check + production build in dist/
docker compose up -d --build web
```
Local development against a running stack: `npm run dev` serves on http://localhost:5173 but logins need the
`shop-web` redirect URI of that origin, so testing is simpler through `https://<SHOP_HOSTNAME>/`.

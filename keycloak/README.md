# keycloak

`realm-export.json` is imported by Keycloak at start-up (`start --import-realm`; skipped if the realm exists).
`${SHOP_HOSTNAME}` placeholders are resolved from the container environment.

- Realm `shop`, self-registration allowed (new accounts get the default role, i.e. `customer`).
- Roles: `customer`, `staff`, `courier`, `admin`. Access tokens: RS256, 5 minutes, audience `shop-api`
  (audience mapper), roles in `realm_access.roles`.
- Clients: `shop-web` (SPA, Authorization Code + PKCE), `shop-cli` (password grant for test scripts, demo only),
  `shop-api` (bearer-only, the audience checked by the services).
- 20 test users, password = username: `customer1`…`customer12`, `staff1`…`staff3`, `courier1`…`courier4`, `admin1`.
  Couriers have fixed ids, the same as the couriers seeded in the delivery-service database.

Get a token (test scripts):
```bash
curl -sk https://auth.shop.localhost/realms/shop/protocol/openid-connect/token \
  -d grant_type=password -d client_id=shop-cli -d username=customer1 -d password=customer1 | jq -r .access_token
```
To change the realm on a running system, use the admin console (`https://auth.<SHOP_HOSTNAME>/admin`,
credentials `KEYCLOAK_ADMIN` / `KEYCLOAK_ADMIN_PASSWORD`) or reset the dataset (`docker compose down -v`).

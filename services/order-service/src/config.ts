/**
 * Environment configuration for order-service (values set in docker-compose.yml).
 */
export const config = {
  /** HTTP port. */
  port: Number(process.env.PORT ?? 3000),

  /** PostgreSQL connection string (role orders_svc, whose search_path is the `orders` schema). */
  databaseUrl: process.env.DATABASE_URL ?? 'postgresql://orders_svc:orders_pass@localhost:5432/shop',

  /** Base URL of the catalog service (stock reservation, backend network). */
  catalogServiceUrl: process.env.CATALOG_SERVICE_URL ?? 'http://catalog-service:3000',

  /** Timeout of the catalog reservation call (ms); no retry. */
  catalogTimeoutMs: Number(process.env.CATALOG_TIMEOUT_MS ?? 2000),

  /** Where couriers pick up the parcels (copied into OrderReady). */
  pickupZone: process.env.PICKUP_ZONE ?? 'Shop back door',

  /** RabbitMQ connection string. */
  amqpUrl: process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672',

  /** Keycloak JWKS endpoint (internal network). */
  jwksUri: process.env.JWKS_URI ?? 'http://localhost:8080/realms/shop/protocol/openid-connect/certs',

  /** Expected token issuer (public hostname). */
  jwtIssuer: process.env.JWT_ISSUER ?? 'https://auth.shop.localhost/realms/shop',

  /** Expected token audience (Keycloak audience mapper). */
  jwtAudience: process.env.JWT_AUDIENCE ?? 'shop-api',
} as const;

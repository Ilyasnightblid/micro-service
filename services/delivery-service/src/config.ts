/**
 * Environment configuration for delivery-service (values set in docker-compose.yml).
 */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  /** Role delivery_svc, whose search_path is the `delivery` schema. */
  databaseUrl: process.env.DATABASE_URL ?? 'postgresql://delivery_svc:delivery_pass@localhost:5432/shop',
  amqpUrl: process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672',
  jwksUri: process.env.JWKS_URI ?? 'http://localhost:8080/realms/shop/protocol/openid-connect/certs',
  jwtIssuer: process.env.JWT_ISSUER ?? 'https://auth.shop.localhost/realms/shop',
  jwtAudience: process.env.JWT_AUDIENCE ?? 'shop-api',
} as const;

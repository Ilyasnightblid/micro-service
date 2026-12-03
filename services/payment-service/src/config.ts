/**
 * Environment configuration for payment-service (values set in docker-compose.yml).
 */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  /** Role payment_svc, whose search_path is the `payment` schema. */
  databaseUrl: process.env.DATABASE_URL ?? 'postgresql://payment_svc:payment_pass@localhost:5432/shop',
  amqpUrl: process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672',
  /** Simulated payment provider (backend network). */
  paymentProviderUrl: process.env.PAYMENT_PROVIDER_URL ?? 'http://payment-simulator:3000',
  jwksUri: process.env.JWKS_URI ?? 'http://localhost:8080/realms/shop/protocol/openid-connect/certs',
  jwtIssuer: process.env.JWT_ISSUER ?? 'https://auth.shop.localhost/realms/shop',
  jwtAudience: process.env.JWT_AUDIENCE ?? 'shop-api',
} as const;

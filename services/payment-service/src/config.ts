/**
 * Environment configuration for payment-service.
 */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl:
    process.env.DATABASE_URL ??
    'postgresql://payment_svc:payment_pass@localhost:5432/shop?search_path=payment',
  amqpUrl: process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672',
  paymentProviderUrl: process.env.PAYMENT_PROVIDER_URL ?? 'http://payment-simulator:3000',
  jwksUri: process.env.JWKS_URI ?? 'http://localhost:8080/realms/shop/protocol/openid-connect/certs',
  jwtIssuer: process.env.JWT_ISSUER ?? 'https://auth.shop.localhost/realms/shop',
} as const;

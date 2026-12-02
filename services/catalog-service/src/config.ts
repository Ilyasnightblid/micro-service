/**
 * Environment configuration for catalog-service.
 */
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl:
    process.env.DATABASE_URL ??
    'postgresql://catalog_svc:catalog_pass@localhost:5432/shop?search_path=catalog',
  amqpUrl: process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672',
} as const;

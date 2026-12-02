/**
 * Environment configuration for order-service.
 * Values come from environment variables set in docker-compose.yml.
 */
export const config = {
  /** HTTP port (Fastify listens on this). */
  port: Number(process.env.PORT ?? 3000),

  /** PostgreSQL connection string (includes search_path=orders). */
  databaseUrl:
    process.env.DATABASE_URL ??
    'postgresql://orders_svc:orders_pass@localhost:5432/shop?search_path=orders',

  /** Base URL of the catalog service (stock reservation). */
  catalogServiceUrl: process.env.CATALOG_SERVICE_URL ?? 'http://catalog-service:3000',

  /** Timeout for the catalog reservation call (ms). */
  catalogTimeoutMs: Number(process.env.CATALOG_TIMEOUT_MS ?? 2000),

  /** AMQP connection string for RabbitMQ. */
  amqpUrl: process.env.AMQP_URL ?? 'amqp://shop:shop_secret@localhost:5672',
} as const;

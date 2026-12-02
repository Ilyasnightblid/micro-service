/**
 * RabbitMQ messaging for payment-service.
 * Exchange: shop.events. Queue: payment.events.
 * Consumes: order.created, order.cancelled.
 * Produces: payment.succeeded, payment.failed, payment.refunded (via outbox relay).
 */

import amqplib from 'amqplib';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';

const EXCHANGE = 'shop.events';
const QUEUE = 'payment.events';
const RETRY_QUEUE = `${QUEUE}.retry`;
const DLQ = `${QUEUE}.dlq`;
const RETRY_EXCHANGE = 'shop.retry';
const PREFETCH = 10;
const RELAY_INTERVAL_MS = 1000;
const RELAY_BATCH = 50;
const MAX_RETRIES = 3;

export interface EventEnvelope {
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  correlationId: string;
  orderId: string;
  payload: Record<string, unknown>;
}

export type EventHandler = (
  event: EventEnvelope,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
) => Promise<void>;

export async function setupMessaging(
  amqpUrl: string,
  logger: FastifyBaseLogger,
): Promise<{ connection: amqplib.Connection; channel: amqplib.ConfirmChannel }> {
  const connection = await amqplib.connect(amqpUrl);
  connection.on('error', (err) => logger.error(err, 'AMQP connection error'));
  const channel = await connection.createConfirmChannel();

  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(RETRY_EXCHANGE, 'topic', { durable: true });

  await channel.assertQueue(QUEUE, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': RETRY_EXCHANGE,
      'x-dead-letter-routing-key': QUEUE,
    },
  });
  await channel.assertQueue(RETRY_QUEUE, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': QUEUE,
      'x-message-ttl': 5000,
    },
  });
  await channel.assertQueue(DLQ, { durable: true });
  await channel.bindQueue(RETRY_QUEUE, RETRY_EXCHANGE, QUEUE);

  // Bind to the routing keys this service consumes.
  await channel.bindQueue(QUEUE, EXCHANGE, 'order.created');
  await channel.bindQueue(QUEUE, EXCHANGE, 'order.cancelled');

  await channel.prefetch(PREFETCH);
  logger.info('AMQP topology ready (exchange=%s, queue=%s)', EXCHANGE, QUEUE);
  return { connection, channel };
}

export function startOutboxRelay(
  channel: amqplib.ConfirmChannel,
  pool: pg.Pool,
  logger: FastifyBaseLogger,
): NodeJS.Timeout {
  const relay = async () => {
    try {
      const client = await pool.connect();
      try {
        const { rows } = await client.query<{
          event_id: string;
          routing_key: string;
          payload: string;
        }>(
          `SELECT event_id, routing_key, payload
             FROM outbox WHERE sent_at IS NULL
             ORDER BY created_at LIMIT $1
             FOR UPDATE SKIP LOCKED`,
          [RELAY_BATCH],
        );
        for (const row of rows) {
          const content = Buffer.from(
            typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload),
          );
          await new Promise<void>((resolve, reject) => {
            channel.publish(
              EXCHANGE, row.routing_key, content,
              { persistent: true, messageId: row.event_id, contentType: 'application/json' },
              (err) => (err ? reject(err) : resolve()),
            );
          });
          await client.query('UPDATE outbox SET sent_at = now() WHERE event_id = $1', [row.event_id]);
        }
      } finally {
        client.release();
      }
    } catch (err) {
      logger.error(err, 'Outbox relay error');
    }
  };
  return setInterval(relay, RELAY_INTERVAL_MS);
}

export function startConsumer(
  channel: amqplib.ConfirmChannel,
  pool: pg.Pool,
  handler: EventHandler,
  logger: FastifyBaseLogger,
): void {
  channel.consume(QUEUE, async (msg) => {
    if (!msg) return;

    let event: EventEnvelope;
    try {
      event = JSON.parse(msg.content.toString()) as EventEnvelope;
    } catch {
      logger.error('Unparseable message, sending to DLQ');
      channel.publish('', DLQ, msg.content, { persistent: true });
      channel.ack(msg);
      return;
    }

    try {
      const xDeath = msg.properties.headers?.['x-death'] as Array<{ count: number }> | undefined;
      const retryCount = xDeath?.[0]?.count ?? 0;
      if (retryCount >= MAX_RETRIES) {
        logger.warn({ eventId: event.eventId, type: event.type, retryCount }, 'Max retries, sending to DLQ');
        channel.publish('', DLQ, msg.content, { persistent: true });
        channel.ack(msg);
        return;
      }

      const { rows: [dup] } = await pool.query(
        'SELECT 1 FROM processed_events WHERE event_id = $1',
        [event.eventId],
      );
      if (dup) {
        channel.ack(msg);
        return;
      }

      await handler(event, pool, logger);
      channel.ack(msg);
    } catch (err) {
      logger.error({ err, eventId: event.eventId, type: event.type }, 'Handler error, rejecting');
      channel.nack(msg, false, false);
    }
  });
  logger.info('Consumer started on queue %s', QUEUE);
}

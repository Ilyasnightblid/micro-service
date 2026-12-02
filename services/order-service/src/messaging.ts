/**
 * RabbitMQ messaging: outbox relay and event consumer.
 * Exchange: shop.events (topic, durable). Queue: order.events.
 * Retry: reject → <queue>.retry (5 s TTL) → back; after 3 attempts → <queue>.dlq + ack.
 */

import amqplib from 'amqplib';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';

const EXCHANGE = 'shop.events';
const QUEUE = 'order.events';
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

/**
 * Connect to RabbitMQ and set up the topology (exchange, queues, bindings).
 * Returns the connection and a channel with publisher confirms enabled.
 */
export async function setupMessaging(
  amqpUrl: string,
  logger: FastifyBaseLogger,
): Promise<{ connection: amqplib.Connection; channel: amqplib.ConfirmChannel }> {
  const connection = await amqplib.connect(amqpUrl);
  connection.on('error', (err) => logger.error(err, 'AMQP connection error'));
  const channel = await connection.createConfirmChannel();

  // Main exchange.
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
  // Retry exchange (routes back to the original queue after TTL).
  await channel.assertExchange(RETRY_EXCHANGE, 'topic', { durable: true });

  // Main queue with dead-letter to retry exchange.
  await channel.assertQueue(QUEUE, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': RETRY_EXCHANGE,
      'x-dead-letter-routing-key': QUEUE,
    },
  });

  // Retry queue: messages wait here for 5 s, then dead-letter back to the main queue.
  await channel.assertQueue(RETRY_QUEUE, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': QUEUE,
      'x-message-ttl': 5000,
    },
  });

  // Dead-letter queue (admin replays).
  await channel.assertQueue(DLQ, { durable: true });

  // Bind the retry exchange → retry queue.
  await channel.bindQueue(RETRY_QUEUE, RETRY_EXCHANGE, QUEUE);

  // Bind the main queue to the routing keys this service consumes.
  const bindings = [
    'payment.succeeded',
    'payment.failed',
    'courier.assigned',
    'delivery.started',
    'delivery.completed',
    'delivery.failed',
    'payment.refunded',
  ];
  for (const key of bindings) {
    await channel.bindQueue(QUEUE, EXCHANGE, key);
  }

  await channel.prefetch(PREFETCH);
  logger.info('AMQP topology ready (exchange=%s, queue=%s)', EXCHANGE, QUEUE);
  return { connection, channel };
}

/**
 * Start the outbox relay: polls the outbox table for unsent events,
 * publishes them with publisher confirms, and marks them as sent.
 */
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
             FROM outbox
            WHERE sent_at IS NULL
            ORDER BY created_at
            LIMIT $1
            FOR UPDATE SKIP LOCKED`,
          [RELAY_BATCH],
        );

        for (const row of rows) {
          const content = Buffer.from(
            typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload),
          );
          await new Promise<void>((resolve, reject) => {
            channel.publish(
              EXCHANGE,
              row.routing_key,
              content,
              { persistent: true, messageId: row.event_id, contentType: 'application/json' },
              (err) => (err ? reject(err) : resolve()),
            );
          });
          await client.query(
            'UPDATE outbox SET sent_at = now() WHERE event_id = $1',
            [row.event_id],
          );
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

/**
 * Start the event consumer: listens on order.events, dispatches to the handler,
 * deduplicates by eventId, and handles the retry/DLQ logic.
 */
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
      // Check retry count from x-death header.
      const xDeath = msg.properties.headers?.['x-death'] as
        | Array<{ count: number }> | undefined;
      const retryCount = xDeath?.[0]?.count ?? 0;
      if (retryCount >= MAX_RETRIES) {
        logger.warn({ eventId: event.eventId, type: event.type, retryCount }, 'Max retries reached, sending to DLQ');
        channel.publish('', DLQ, msg.content, { persistent: true });
        channel.ack(msg);
        return;
      }

      // Dedup by eventId.
      const { rows: [dup] } = await pool.query(
        'SELECT 1 FROM processed_events WHERE event_id = $1',
        [event.eventId],
      );
      if (dup) {
        logger.info({ eventId: event.eventId, type: event.type }, 'Duplicate event, acking');
        channel.ack(msg);
        return;
      }

      await handler(event, pool, logger);
      channel.ack(msg);
    } catch (err) {
      logger.error({ err, eventId: event.eventId, type: event.type }, 'Event handler error, rejecting for retry');
      channel.nack(msg, false, false);
    }
  });
  logger.info('Consumer started on queue %s', QUEUE);
}

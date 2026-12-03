/**
 * RabbitMQ messaging shared by every service (ADR-04, api/asyncapi.yaml).
 *
 * Topology (declared idempotently by each consumer at startup):
 *   shop.events (topic) --routing key--> <queue>              consumer queue, prefetch 10, manual ack
 *   <queue> --reject--> shop.retry --> <queue>.retry (TTL 5 s) --expire--> <queue>   retry loop
 *   after 3 failed attempts the consumer publishes the message to <queue>.dlq and acks it
 *
 * Producers never publish directly: they write the event to their `outbox` table in the same transaction
 * as the state change (writeOutbox) and the relay publishes it with publisher confirms (at least once).
 * Consumers store processed eventIds, so a repeated message has no effect.
 */

import amqplib from 'amqplib';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { Counter } from 'prom-client';

export const EXCHANGE = 'shop.events';
const RETRY_EXCHANGE = 'shop.retry';
const PREFETCH = 10;
const RETRY_TTL_MS = 5000;
const MAX_ATTEMPTS = 3;
const RELAY_INTERVAL_MS = 500;
const RELAY_BATCH = 100;

/** Message envelope of every event (api/asyncapi.yaml). */
export interface EventEnvelope {
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  correlationId: string;
  orderId: string;
  payload: Record<string, unknown>;
}

export type EventHandler = (event: EventEnvelope) => Promise<void>;

/** Anything that runs SQL: a pg PoolClient inside a transaction. */
export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

const published = new Counter({
  name: 'events_published_total',
  help: 'Events published to RabbitMQ by the outbox relay',
  labelNames: ['type'],
});

const consumed = new Counter({
  name: 'events_consumed_total',
  help: 'Messages consumed, by outcome (processed, duplicate, retried, dead_lettered, invalid)',
  labelNames: ['queue', 'type', 'outcome'],
});

/** Routing key of an event type: OrderCreated -> order.created, CourierAssigned -> courier.assigned. */
export function routingKeyOf(type: string): string {
  return type.replace(/([a-z])([A-Z])/g, '$1.$2').toLowerCase();
}

/** Build a new event envelope (version 1, new eventId, occurredAt = now). */
export function buildEvent(
  type: string,
  orderId: string,
  correlationId: string,
  payload: Record<string, unknown>,
): EventEnvelope {
  return { eventId: randomUUID(), type, version: 1, occurredAt: new Date().toISOString(), correlationId, orderId, payload };
}

/** Store an event in the outbox, inside the caller's transaction (published later by the relay). */
export async function writeOutbox(client: SqlClient, event: EventEnvelope): Promise<void> {
  await client.query(
    'INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)',
    [event.eventId, event.type, routingKeyOf(event.type), JSON.stringify(event)],
  );
}

/** Duplicate check for services that store processed eventIds in a `processed_events` table. */
export function processedEventsDedup(pool: Pool): (event: EventEnvelope) => Promise<boolean> {
  return async (event) => {
    const { rowCount } = await pool.query('SELECT 1 FROM processed_events WHERE event_id = $1', [event.eventId]);
    return (rowCount ?? 0) > 0;
  };
}

/** Number of times this message was already rejected by `queue` (x-death header set by RabbitMQ). */
function previousFailures(msg: amqplib.ConsumeMessage, queue: string): number {
  const deaths = msg.properties.headers?.['x-death'] as { queue?: string; reason?: string; count?: number }[] | undefined;
  const entry = deaths?.find((d) => d.queue === queue && d.reason === 'rejected');
  return Number(entry?.count ?? 0);
}

export interface MessagingOptions {
  url: string;
  logger: FastifyBaseLogger;
  /** Consumer queue name (e.g. order.events). Omit for a producer-only service. */
  queue?: string;
  /** Routing keys bound to the consumer queue. */
  bindings?: string[];
}

export interface Messaging {
  /** False once the broker connection is lost (the process then exits and Docker restarts it). */
  isConnected(): boolean;
  /** Publish the outbox rows of `pool` every 500 ms (several replicas share the work with SKIP LOCKED). */
  startOutboxRelay(pool: Pool): void;
  /** Consume the queue: dedup, handler, ack after commit, bounded retries, DLQ. */
  consume(handler: EventHandler, isDuplicate: (event: EventEnvelope) => Promise<boolean>): Promise<void>;
  close(): Promise<void>;
}

/**
 * Connect to RabbitMQ, declare the exchanges and the consumer queue with its retry queue and DLQ.
 * A lost connection or channel is not recovered in-process: the service exits with code 1 and Docker
 * restarts it (restart: unless-stopped), which reconnects, redeclares the topology and resumes consuming.
 */
export async function connectMessaging(opts: MessagingOptions): Promise<Messaging> {
  const { logger, queue } = opts;
  const connection = await amqplib.connect(opts.url);
  const channel = await connection.createConfirmChannel();
  let connected = true;
  let closing = false;
  let relayTimer: NodeJS.Timeout | undefined;

  const onLost = (what: string) => (err?: Error) => {
    if (closing) return;
    connected = false;
    logger.fatal({ err }, `AMQP ${what} lost, exiting so that Docker restarts the service`);
    process.exit(1);
  };
  connection.on('error', (err: Error) => logger.error({ err }, 'AMQP connection error'));
  connection.on('close', onLost('connection'));
  channel.on('error', (err: Error) => logger.error({ err }, 'AMQP channel error'));
  channel.on('close', onLost('channel'));

  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(RETRY_EXCHANGE, 'topic', { durable: true });

  if (queue) {
    await channel.assertQueue(queue, {
      durable: true,
      arguments: { 'x-dead-letter-exchange': RETRY_EXCHANGE, 'x-dead-letter-routing-key': queue },
    });
    await channel.assertQueue(`${queue}.retry`, {
      durable: true,
      arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue, 'x-message-ttl': RETRY_TTL_MS },
    });
    await channel.assertQueue(`${queue}.dlq`, { durable: true });
    await channel.bindQueue(`${queue}.retry`, RETRY_EXCHANGE, queue);
    for (const key of opts.bindings ?? []) await channel.bindQueue(queue, EXCHANGE, key);
    await channel.prefetch(PREFETCH);
  }
  logger.info({ exchange: EXCHANGE, queue, bindings: opts.bindings }, 'AMQP topology ready');

  /** Publish one message and wait for the broker confirm. */
  const publishConfirmed = (exchange: string, routingKey: string, content: Buffer, options: amqplib.Options.Publish) =>
    new Promise<void>((resolve, reject) => {
      channel.publish(exchange, routingKey, content, options, (err) => (err ? reject(err) : resolve()));
    });

  return {
    isConnected: () => connected,

    startOutboxRelay(pool: Pool) {
      let running = false;
      const relay = async () => {
        if (running || closing) return;
        running = true;
        const client = await pool.connect().catch((err: Error) => {
          logger.error({ err }, 'Outbox relay: database unavailable');
          return undefined;
        });
        if (!client) { running = false; return; }
        try {
          await client.query('BEGIN');
          // Rows stay locked until COMMIT, so another replica's relay skips them instead of publishing them twice.
          const { rows } = await client.query<{ event_id: string; type: string; routing_key: string; payload: unknown }>(
            `SELECT event_id, type, routing_key, payload FROM outbox
              WHERE sent_at IS NULL ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
            [RELAY_BATCH],
          );
          await Promise.all(rows.map((row) => publishConfirmed(
            EXCHANGE,
            row.routing_key,
            Buffer.from(typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload)),
            { persistent: true, messageId: row.event_id, type: row.type, contentType: 'application/json' },
          )));
          if (rows.length > 0) {
            await client.query('UPDATE outbox SET sent_at = now() WHERE event_id = ANY($1::uuid[])', [rows.map((r) => r.event_id)]);
          }
          await client.query('COMMIT');
          for (const row of rows) published.inc({ type: row.type });
        } catch (err) {
          // Nothing marked as sent: the batch is published again next round (consumers drop duplicates).
          await client.query('ROLLBACK').catch(() => {});
          logger.error({ err }, 'Outbox relay error');
        } finally {
          client.release();
          running = false;
        }
      };
      relayTimer = setInterval(() => void relay(), RELAY_INTERVAL_MS);
    },

    async consume(handler, isDuplicate) {
      if (!queue) throw new Error('consume() needs a queue');
      const dlq = `${queue}.dlq`;

      const handle = async (msg: amqplib.ConsumeMessage) => {
        let event: EventEnvelope;
        try {
          event = JSON.parse(msg.content.toString()) as EventEnvelope;
          if (!event.eventId || !event.type) throw new Error('not an event envelope');
        } catch (err) {
          logger.error({ err }, 'Invalid message, moved to the DLQ');
          await publishConfirmed('', dlq, msg.content, { persistent: true, headers: msg.properties.headers });
          channel.ack(msg);
          consumed.inc({ queue, type: 'unknown', outcome: 'invalid' });
          return;
        }
        const log = logger.child({ correlationId: event.correlationId, eventId: event.eventId, type: event.type, orderId: event.orderId });

        try {
          if (await isDuplicate(event)) {
            log.info('Duplicate event ignored');
            channel.ack(msg);
            consumed.inc({ queue, type: event.type, outcome: 'duplicate' });
            return;
          }
          await handler(event);
          channel.ack(msg);
          consumed.inc({ queue, type: event.type, outcome: 'processed' });
        } catch (err) {
          const attempts = previousFailures(msg, queue) + 1;
          if (attempts >= MAX_ATTEMPTS) {
            log.error({ err, attempts }, 'Event failed 3 times, moved to the DLQ');
            await publishConfirmed('', dlq, msg.content, { persistent: true, messageId: event.eventId, headers: msg.properties.headers });
            channel.ack(msg);
            consumed.inc({ queue, type: event.type, outcome: 'dead_lettered' });
          } else {
            log.warn({ err, attempts }, 'Event failed, retried in 5 s');
            channel.nack(msg, false, false);
            consumed.inc({ queue, type: event.type, outcome: 'retried' });
          }
        }
      };

      await channel.consume(queue, (msg) => {
        if (msg) handle(msg).catch((err) => logger.error({ err }, 'Consumer error'));
      });
      logger.info({ queue }, 'Consumer started');
    },

    async close() {
      closing = true;
      if (relayTimer) clearInterval(relayTimer);
      await channel.close().catch(() => {});
      await connection.close().catch(() => {});
    },
  };
}

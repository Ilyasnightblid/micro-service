/**
 * RabbitMQ messaging for notification-service.
 * Stateless consumer: subscribes to all business events, logs each one.
 * No outbox, no database — dedup is in-memory (bounded LRU set).
 */

import amqplib from 'amqplib';
import type { FastifyBaseLogger } from 'fastify';

const EXCHANGE = 'shop.events';
const QUEUE = 'notification.events';
const RETRY_QUEUE = `${QUEUE}.retry`;
const DLQ = `${QUEUE}.dlq`;
const RETRY_EXCHANGE = 'shop.retry';
const PREFETCH = 10;
const MAX_RETRIES = 3;

// In-memory dedup: bounded set, evicts oldest entries past capacity.
const DEDUP_CAPACITY = 10_000;
const processedEvents = new Set<string>();
const insertionOrder: string[] = [];

function isDuplicate(eventId: string): boolean {
  if (processedEvents.has(eventId)) return true;
  processedEvents.add(eventId);
  insertionOrder.push(eventId);
  if (insertionOrder.length > DEDUP_CAPACITY) {
    const oldest = insertionOrder.shift()!;
    processedEvents.delete(oldest);
  }
  return false;
}

// Routing keys the notification-service subscribes to.
const BINDINGS = [
  'order.created',
  'order.cancelled',
  'payment.succeeded',
  'payment.failed',
  'payment.refunded',
  'order.accepted',
  'order.ready',
  'courier.assigned',
  'delivery.started',
  'delivery.completed',
  'delivery.failed',
];

// Map event type → notification channel and recipient role (for the structured log line).
const NOTIFICATION_MAP: Record<string, { channel: string; recipientRole: string }> = {
  OrderCreated:       { channel: 'email', recipientRole: 'customer' },
  OrderCancelled:     { channel: 'email', recipientRole: 'customer' },
  PaymentSucceeded:   { channel: 'email', recipientRole: 'customer' },
  PaymentFailed:      { channel: 'email', recipientRole: 'customer' },
  PaymentRefunded:    { channel: 'email', recipientRole: 'customer' },
  OrderAccepted:      { channel: 'push',  recipientRole: 'customer' },
  OrderReady:         { channel: 'push',  recipientRole: 'staff' },
  CourierAssigned:     { channel: 'push',  recipientRole: 'courier' },
  DeliveryStarted:    { channel: 'push',  recipientRole: 'customer' },
  DeliveryCompleted:  { channel: 'push',  recipientRole: 'customer' },
  DeliveryFailed:     { channel: 'push',  recipientRole: 'staff' },
};

export interface EventEnvelope {
  eventId: string;
  type: string;
  version: number;
  occurredAt: string;
  correlationId: string;
  orderId: string;
  payload: Record<string, unknown>;
}

export async function setupMessaging(
  amqpUrl: string,
  logger: FastifyBaseLogger,
): Promise<{ connection: amqplib.ChannelModel; channel: amqplib.Channel }> {
  const connection = await amqplib.connect(amqpUrl);
  connection.on('error', (err: Error) => logger.error(err, 'AMQP connection error'));
  const channel = await connection.createChannel();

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

  for (const key of BINDINGS) {
    await channel.bindQueue(QUEUE, EXCHANGE, key);
  }

  await channel.prefetch(PREFETCH);
  logger.info('AMQP topology ready (exchange=%s, queue=%s)', EXCHANGE, QUEUE);
  return { connection, channel };
}

export function startConsumer(
  channel: amqplib.Channel,
  logger: FastifyBaseLogger,
): void {
  channel.consume(QUEUE, (msg) => {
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

      if (isDuplicate(event.eventId)) {
        channel.ack(msg);
        return;
      }

      // Resolve notification metadata.
      const meta = NOTIFICATION_MAP[event.type] ?? { channel: 'log', recipientRole: 'unknown' };

      // The notification itself: one structured JSON log line per event.
      logger.info({
        notification: true,
        channel: meta.channel,
        recipientRole: meta.recipientRole,
        orderId: event.orderId,
        eventType: event.type,
        correlationId: event.correlationId,
      }, 'Notification dispatched');

      channel.ack(msg);
    } catch (err) {
      logger.error({ err, eventId: event.eventId, type: event.type }, 'Handler error, rejecting');
      channel.nack(msg, false, false);
    }
  });
  logger.info('Consumer started on queue %s', QUEUE);
}

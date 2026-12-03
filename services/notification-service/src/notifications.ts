/**
 * Notification rules (api/openapi/notification.yaml): which alert each customer-facing event sends.
 * Sending is simulated: the alert is one structured JSON log line. A repeated event may produce a repeated
 * alert (accepted); recent eventIds are remembered in memory to avoid most of them.
 */

import type { FastifyBaseLogger } from 'fastify';
import { Counter, type EventEnvelope } from '@shop/common';

/** Event type -> channel and recipient role. */
export const NOTIFICATIONS: Record<string, { channel: 'email' | 'sms'; recipientRole: 'customer' | 'staff' | 'courier' }> = {
  OrderCreated: { channel: 'email', recipientRole: 'customer' },
  PaymentSucceeded: { channel: 'email', recipientRole: 'customer' },
  PaymentFailed: { channel: 'email', recipientRole: 'customer' },
  OrderAccepted: { channel: 'email', recipientRole: 'customer' },
  OrderReady: { channel: 'sms', recipientRole: 'staff' },
  CourierAssigned: { channel: 'sms', recipientRole: 'courier' },
  DeliveryStarted: { channel: 'sms', recipientRole: 'customer' },
  DeliveryCompleted: { channel: 'email', recipientRole: 'customer' },
  DeliveryFailed: { channel: 'email', recipientRole: 'staff' },
  OrderCancelled: { channel: 'email', recipientRole: 'customer' },
  PaymentRefunded: { channel: 'email', recipientRole: 'customer' },
};

/** Routing keys bound to notification.events: every event of the table above. */
export const NOTIFICATION_BINDINGS = [
  'order.created', 'payment.succeeded', 'payment.failed', 'order.accepted', 'order.ready', 'courier.assigned',
  'delivery.started', 'delivery.completed', 'delivery.failed', 'order.cancelled', 'payment.refunded',
];

const sent = new Counter({
  name: 'notifications_sent_total',
  help: 'Notifications sent (simulated), by event type and channel',
  labelNames: ['type', 'channel'],
});

/** Bounded set of recently seen eventIds (insertion order, oldest evicted first). */
export class RecentIds {
  private readonly ids = new Set<string>();
  constructor(private readonly capacity: number) {}

  /** True if the id was already seen; otherwise remembers it. */
  seen(id: string): boolean {
    if (this.ids.has(id)) return true;
    this.ids.add(id);
    if (this.ids.size > this.capacity) this.ids.delete(this.ids.values().next().value as string);
    return false;
  }
}

/** Send (log) the alert of an event. Unknown types are acknowledged without alert. */
export function notify(event: EventEnvelope, logger: FastifyBaseLogger): void {
  const rule = NOTIFICATIONS[event.type];
  if (!rule) {
    logger.warn({ type: event.type }, 'No notification for this event type');
    return;
  }
  logger.info({
    notification: true,
    channel: rule.channel,
    recipientRole: rule.recipientRole,
    orderId: event.orderId,
    eventType: event.type,
    correlationId: event.correlationId,
  }, 'Notification sent');
  sent.inc({ type: event.type, channel: rule.channel });
}

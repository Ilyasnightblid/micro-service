// Stateless consumer of every customer-facing event. "Sends" an e-mail/SMS by writing one JSON log line.
// No database, no public route (services/notification-service/CLAUDE.md).
import { connectBroker, declareQueue } from '@shop/common/broker';
import { consume } from '@shop/common/consumer';
import { createApp, onShutdown } from '@shop/common/http';

const QUEUE = 'notification.events';
const PORT = Number(process.env.PORT ?? 3000);

type Notice = { channel: 'email' | 'sms'; recipientRole: 'customer' | 'staff'; text: string };

// Event type -> messages to send. Unknown types are acknowledged and ignored.
const MESSAGES: Record<string, Notice[]> = {
  OrderCreated: [{ channel: 'email', recipientRole: 'customer', text: 'We received your order.' }],
  PaymentSucceeded: [{ channel: 'email', recipientRole: 'customer', text: 'Your payment was accepted.' }],
  PaymentFailed: [{ channel: 'email', recipientRole: 'customer', text: 'Your payment failed; the order is cancelled.' }],
  OrderAccepted: [{ channel: 'email', recipientRole: 'customer', text: 'Your order is being prepared.' }],
  OrderReady: [{ channel: 'email', recipientRole: 'customer', text: 'Your order is ready; a courier is being assigned.' }],
  CourierAssigned: [{ channel: 'sms', recipientRole: 'customer', text: 'A courier has been assigned to your order.' }],
  DeliveryStarted: [{ channel: 'sms', recipientRole: 'customer', text: 'Your parcel is on its way.' }],
  DeliveryCompleted: [{ channel: 'email', recipientRole: 'customer', text: 'Your parcel was delivered.' }],
  DeliveryFailed: [
    { channel: 'sms', recipientRole: 'customer', text: 'We could not deliver your parcel; the shop will contact you.' },
    { channel: 'email', recipientRole: 'staff', text: 'A delivery failed: the parcel comes back to the shop.' },
  ],
  OrderCancelled: [{ channel: 'email', recipientRole: 'customer', text: 'Your order was cancelled.' }],
  PaymentRefunded: [{ channel: 'email', recipientRole: 'customer', text: 'Your refund was issued.' }],
};
const ROUTING_KEYS = [
  'order.created', 'payment.succeeded', 'payment.failed', 'order.accepted', 'order.ready', 'courier.assigned',
  'delivery.started', 'delivery.completed', 'delivery.failed', 'order.cancelled', 'payment.refunded',
];

// Duplicates: bounded in-memory set of recent eventIds. After a restart a duplicate may be logged twice (accepted).
const RECENT_MAX = 10_000;
const recent = new Set<string>();

/** notifications_sent_total{event_type} (Prometheus in iteration 5). */
export const sent: Record<string, number> = {};

let brokerReady = () => false;
const app = createApp('notification-service', { broker: async () => brokerReady() });

const broker = await connectBroker(app.log);
brokerReady = broker.isConnected;
const channel = await broker.connection.createConfirmChannel();
await declareQueue(channel, QUEUE, ROUTING_KEYS);
await consume(
  channel,
  QUEUE,
  async (event) => {
    // Never fail a message for a formatting problem: a notification is never worth a DLQ entry.
    try {
      if (recent.has(event.eventId)) return;
      recent.add(event.eventId);
      if (recent.size > RECENT_MAX) recent.delete(recent.values().next().value!);
      for (const notice of MESSAGES[event.type] ?? []) {
        app.log.info(
          { notification: true, ...notice, orderId: event.orderId, eventType: event.type, correlationId: event.correlationId },
          'notification sent',
        );
        sent[event.type] = (sent[event.type] ?? 0) + 1;
      }
    } catch (err) {
      app.log.warn({ err, eventId: event.eventId }, 'notification skipped');
    }
  },
  app.log,
);

onShutdown(app, () => broker.close());
await app.listen({ host: '0.0.0.0', port: PORT });

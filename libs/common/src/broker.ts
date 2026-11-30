import amqp, { type Channel, type ChannelModel, type ConfirmChannel } from 'amqplib';

export type { Channel, ConfirmChannel };

/** Topic exchange of all business events (api/asyncapi.yaml). */
export const EVENTS_EXCHANGE = 'shop.events';
/** Dead-letter exchange: routes a rejected message to `<queue>.retry` (routing key = queue name). */
export const RETRY_EXCHANGE = 'shop.retry';
/** Time a rejected message waits in `<queue>.retry` before going back to `<queue>`. */
export const RETRY_DELAY_MS = 5000;

type Log = { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };

export type Broker = {
  connection: ChannelModel;
  isConnected: () => boolean;
  close: () => Promise<void>;
};

/**
 * Connect to RabbitMQ (AMQP_URL), retrying for about one minute at startup.
 * If the connection is lost later, the process exits: Docker restarts it (restart: unless-stopped), it reconnects
 * and unacknowledged messages are delivered again. Simpler and safer than reconnecting in place.
 */
export async function connectBroker(log: Log): Promise<Broker> {
  const url = process.env.AMQP_URL ?? 'amqp://guest:guest@rabbitmq:5672';
  let connection: ChannelModel | undefined;
  for (let attempt = 1; !connection; attempt++) {
    try {
      connection = await amqp.connect(url); // heartbeat negotiated with the server (add ?heartbeat=N to AMQP_URL to change it)
    } catch (err) {
      if (attempt >= 30) throw err;
      log.info({ attempt }, 'broker not reachable yet, retrying in 2 s');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  let connected = true;
  let closing = false;
  connection.on('error', (err: Error) => log.error({ err }, 'broker connection error'));
  connection.on('close', () => {
    connected = false;
    if (!closing) {
      log.error({}, 'broker connection lost: exiting so that Docker restarts the service');
      process.exit(1);
    }
  });
  log.info({}, 'connected to broker');
  return {
    connection,
    isConnected: () => connected,
    close: async () => {
      closing = true;
      await connection.close();
    },
  };
}

/** Declare the shared exchanges. Idempotent: every service does it at startup. */
export async function declareExchanges(ch: Channel): Promise<void> {
  await ch.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
  await ch.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
}

/**
 * Declare a consumer queue with its retry queue and dead-letter queue (api/asyncapi.yaml, "Retries"):
 * `<queue>` --reject--> shop.retry --> `<queue>.retry` (TTL 5 s) --expire--> `<queue>`; `<queue>.dlq` is filled
 * by the consumer after the last attempt.
 */
export async function declareQueue(ch: Channel, queue: string, routingKeys: readonly string[]): Promise<void> {
  await declareExchanges(ch);
  await ch.assertQueue(queue, {
    durable: true,
    arguments: { 'x-dead-letter-exchange': RETRY_EXCHANGE, 'x-dead-letter-routing-key': queue },
  });
  await ch.assertQueue(`${queue}.retry`, {
    durable: true,
    arguments: { 'x-message-ttl': RETRY_DELAY_MS, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue },
  });
  await ch.bindQueue(`${queue}.retry`, RETRY_EXCHANGE, queue);
  await ch.assertQueue(`${queue}.dlq`, { durable: true });
  for (const key of routingKeys) await ch.bindQueue(queue, EVENTS_EXCHANGE, key);
}

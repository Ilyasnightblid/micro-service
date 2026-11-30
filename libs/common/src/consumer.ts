import type { ConsumeMessage } from 'amqplib';
import type { ConfirmChannel } from './broker.ts';
import { parseEnvelope, type Envelope } from './events.ts';

type Log = {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
};

/** Attempts per message before it goes to `<queue>.dlq` (api/asyncapi.yaml, "Retries"). */
export const MAX_ATTEMPTS = 3;
/** Prefetch per consumer (root CLAUDE.md, "Messaging rules"). */
export const PREFETCH = 10;

/**
 * Throw this from a handler when the message cannot be processed *yet* for a normal business reason
 * (for example no free courier): the message goes through the retry queue again, without attempt limit.
 */
export class RetryLaterError extends Error {}

export type Handler = (event: Envelope, context: { attempt: number }) => Promise<void>;

/**
 * Number of the current attempt, from the `x-death` header added by RabbitMQ each time the message was
 * rejected from `queue`. First delivery: 1.
 */
export function attemptNumber(headers: Record<string, unknown> | undefined, queue: string): number {
  const deaths = headers?.['x-death'];
  if (!Array.isArray(deaths)) return 1;
  let rejected = 0;
  for (const d of deaths as Array<Record<string, unknown>>) {
    if (d.queue === queue && d.reason === 'rejected') {
      const count = d.count as number | { value?: number } | undefined;
      rejected += typeof count === 'number' ? count : Number(count?.value ?? 0);
    }
  }
  return rejected + 1;
}

/**
 * Consume `queue` with manual acknowledgement after the handler (which commits its own transaction).
 * - handler OK: ack.
 * - handler throws, attempt < 3: reject without requeue -> `<queue>.retry` (5 s) -> back to `<queue>`.
 * - handler throws on attempt 3: publish to `<queue>.dlq` (with the error), then ack.
 * - RetryLaterError: reject -> retry queue, whatever the attempt.
 * - message that is not a valid envelope: straight to the DLQ (retrying cannot fix it).
 * Duplicates and stale events are the handler's business (processed_events, state checks): it just returns.
 */
export async function consume(channel: ConfirmChannel, queue: string, handler: Handler, log: Log): Promise<void> {
  await channel.prefetch(PREFETCH);

  const toDeadLetterQueue = async (msg: ConsumeMessage, reason: string) => {
    channel.sendToQueue(`${queue}.dlq`, msg.content, {
      persistent: true,
      contentType: 'application/json',
      messageId: msg.properties.messageId,
      headers: { ...msg.properties.headers, 'x-failure-reason': reason.slice(0, 500), 'x-original-routing-key': msg.fields.routingKey },
    });
    await channel.waitForConfirms();
    channel.ack(msg);
  };

  await channel.consume(queue, async (msg) => {
    if (!msg) return; // consumer cancelled by the broker (queue deleted): the connection loss handler restarts us
    const event = parseEnvelope(msg.content);
    if (!event) {
      log.error({ queue, routingKey: msg.fields.routingKey }, 'invalid message, moved to the DLQ');
      await toDeadLetterQueue(msg, 'invalid envelope').catch((err) => log.error({ err }, 'DLQ publish failed'));
      return;
    }
    const attempt = attemptNumber(msg.properties.headers, queue);
    const context = { queue, eventId: event.eventId, type: event.type, orderId: event.orderId, correlationId: event.correlationId, attempt };
    try {
      await handler(event, { attempt });
      channel.ack(msg);
    } catch (err) {
      if (err instanceof RetryLaterError) {
        log.warn({ ...context, reason: err.message }, 'event postponed, retry in 5 s');
        channel.nack(msg, false, false);
      } else if (attempt < MAX_ATTEMPTS) {
        log.warn({ ...context, err }, 'event processing failed, retry in 5 s');
        channel.nack(msg, false, false);
      } else {
        log.error({ ...context, err }, 'event processing failed 3 times, moved to the DLQ');
        await toDeadLetterQueue(msg, err instanceof Error ? err.message : String(err)).catch((e) => {
          log.error({ err: e }, 'DLQ publish failed, message rejected to the retry queue');
          channel.nack(msg, false, false);
        });
      }
    }
  });
  log.info({ queue }, 'consuming');
}

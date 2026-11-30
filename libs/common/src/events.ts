import { randomUUID } from 'node:crypto';
import type pg from 'pg';

/** Envelope of every event (api/asyncapi.yaml, components.schemas.Envelope). */
export type Envelope<P = Record<string, unknown>> = {
  eventId: string;
  type: string;
  version: 1;
  occurredAt: string;
  correlationId: string;
  orderId: string;
  payload: P;
};

/** Event type to routing key: OrderCreated -> order.created, CourierAssigned -> courier.assigned. */
export function routingKey(type: string): string {
  return type.replace(/([a-z0-9])([A-Z])/g, '$1.$2').toLowerCase();
}

/** Minimal shape check of a received message; consumers ignore unknown fields. */
export function parseEnvelope(content: Buffer): Envelope | undefined {
  try {
    const e = JSON.parse(content.toString('utf8')) as Partial<Envelope>;
    const ok =
      typeof e.eventId === 'string' &&
      /^[0-9a-f-]{36}$/i.test(e.eventId) &&
      typeof e.type === 'string' &&
      typeof e.orderId === 'string' &&
      typeof e.payload === 'object' &&
      e.payload !== null;
    return ok ? ({ correlationId: '', ...e } as Envelope) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Transactional outbox: write the event in the caller's transaction, next to the state change it describes.
 * The relay publishes it later (at least once). Table: outbox(event_id, type, routing_key, payload, created_at, sent_at).
 */
export async function addToOutbox(
  client: pg.PoolClient,
  type: string,
  orderId: string,
  correlationId: string,
  payload: Record<string, unknown>,
): Promise<Envelope> {
  const event: Envelope = { eventId: randomUUID(), type, version: 1, occurredAt: new Date().toISOString(), correlationId, orderId, payload };
  await client.query('INSERT INTO outbox (event_id, type, routing_key, payload) VALUES ($1, $2, $3, $4)', [
    event.eventId,
    type,
    routingKey(type),
    event,
  ]);
  return event;
}

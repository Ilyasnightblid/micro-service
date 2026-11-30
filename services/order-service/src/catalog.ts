import { AppError } from '@shop/common/errors';

export type ReservedLine = { variantId: string; quantity: number; unitPriceCents: number };
export type Reservation = { reservationId: string; lines: ReservedLine[]; totalCents: number };

const CATALOG_URL = process.env.CATALOG_URL ?? 'http://catalog-service:3000';
const TIMEOUT_MS = 2000;

/**
 * POST /internal/v1/stock/reservations (api/openapi/catalog.yaml): all lines or nothing, idempotent by orderId.
 * 2 s timeout and no retry: on timeout or network error -> 503 CATALOG_UNAVAILABLE, nothing stored.
 */
export async function reserveStock(
  orderId: string,
  lines: { variantId: string; quantity: number }[],
  correlationId: string,
): Promise<Reservation> {
  let res: Response;
  try {
    res = await fetch(`${CATALOG_URL}/internal/v1/stock/reservations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-correlation-id': correlationId },
      body: JSON.stringify({ orderId, lines }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new AppError(503, 'CATALOG_UNAVAILABLE', 'The catalog did not answer in time; nothing was created');
  }

  if (res.status === 200 || res.status === 201) return (await res.json()) as Reservation;
  if (res.status === 409) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new AppError(409, 'OUT_OF_STOCK', body?.error?.message ?? 'Not enough stock');
  }
  if (res.status === 400) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new AppError(400, 'VALIDATION_ERROR', body?.error?.message ?? 'Invalid order lines');
  }
  throw new AppError(503, 'CATALOG_UNAVAILABLE', `Catalog answered ${res.status}; nothing was created`);
}

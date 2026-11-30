// Client of the payment provider (the payment-simulator container, api/openapi/payment-simulator.yaml).

const PROVIDER_URL = process.env.PROVIDER_URL ?? 'http://payment-simulator:3000';
const TIMEOUT_MS = 5000;
const BACKOFF_MS = [1000, 2000]; // waits before attempt 2 and attempt 3
export const MAX_PROVIDER_ATTEMPTS = 3;

export type ProviderOutcome =
  | { outcome: 'SUCCEEDED'; providerRef: string; attempts: number }
  | { outcome: 'DECLINED'; providerRef: string; attempts: number } // 402, final
  | { outcome: 'UNAVAILABLE'; attempts: number }; // 503 or timeout on every attempt

/**
 * POST /charges or /refunds with Idempotency-Key = orderId, so a retry never charges or refunds twice.
 * Timeout 5 s, 3 attempts (retry after 1 s then 2 s) on 503, timeout or network error only; 402 is final.
 */
export async function callProvider(
  operation: 'charges' | 'refunds',
  orderId: string,
  amountCents: number,
  correlationId: string,
): Promise<ProviderOutcome> {
  for (let attempt = 1; ; attempt++) {
    let res: Response | undefined;
    try {
      res = await fetch(`${PROVIDER_URL}/${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': orderId, 'x-correlation-id': correlationId },
        body: JSON.stringify({ orderId, amountCents, currency: 'EUR' }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      res = undefined; // timeout or network error: retried
    }
    if (res && (res.status === 200 || res.status === 402)) {
      const body = (await res.json()) as { providerRef: string };
      return { outcome: res.status === 200 ? 'SUCCEEDED' : 'DECLINED', providerRef: body.providerRef, attempts: attempt };
    }
    if (res && res.status !== 503) {
      throw new Error(`provider answered ${res.status} to ${operation} for order ${orderId}`); // a bug: not retried here
    }
    if (attempt >= MAX_PROVIDER_ATTEMPTS) return { outcome: 'UNAVAILABLE', attempts: attempt };
    await new Promise((r) => setTimeout(r, BACKOFF_MS[attempt - 1]));
  }
}

/**
 * HTTP client of the payment provider (simulated, api/openapi/payment-simulator.yaml).
 * Charge: POST /charges, refund: POST /refunds, both with Idempotency-Key = orderId, so a retried call
 * never charges or refunds twice. Timeout 5 s, 3 attempts in total (retries after 1 s and 2 s) on
 * 503 / timeout / network error. 402 DECLINED is final.
 */

import { config } from './config.js';

const TIMEOUT_MS = 5000;
const RETRY_DELAYS_MS = [1000, 2000];

export type ProviderResult =
  | { ok: true; providerRef: string; attempts: number }
  | { ok: false; reason: 'DECLINED' | 'PROVIDER_UNAVAILABLE'; attempts: number };

async function callProvider(path: '/charges' | '/refunds', orderId: string, amountCents: number, currency: string): Promise<ProviderResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${config.paymentProviderUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': orderId },
        body: JSON.stringify({ orderId, amountCents, currency }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 200) {
        const data = (await res.json()) as { providerRef: string };
        return { ok: true, providerRef: data.providerRef, attempts: attempt };
      }
      if (res.status === 402) return { ok: false, reason: 'DECLINED', attempts: attempt };
      await res.body?.cancel();
    } catch {
      // Timeout or network error: retried like a 503.
    }
    if (attempt > RETRY_DELAYS_MS.length) return { ok: false, reason: 'PROVIDER_UNAVAILABLE', attempts: attempt };
    await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt - 1]));
  }
}

export function charge(orderId: string, amountCents: number, currency: string): Promise<ProviderResult> {
  return callProvider('/charges', orderId, amountCents, currency);
}

/** A refund is never declined by the provider; any failure means it is unavailable. */
export function refund(orderId: string, amountCents: number, currency: string): Promise<ProviderResult> {
  return callProvider('/refunds', orderId, amountCents, currency);
}

/**
 * HTTP client for the payment provider (simulator).
 * Charge: POST /charges, Refund: POST /refunds.
 * Idempotency-Key = orderId. Timeout 5 s, 3 attempts (retry on 503/timeout after 1 s, 2 s).
 */

import { config } from './config.js';

export interface ProviderResult {
  providerRef: string;
  status: 'SUCCEEDED' | 'DECLINED';
}

const TIMEOUT_MS = 5000;
const RETRY_DELAYS = [1000, 2000];

async function callProvider(
  path: string,
  body: { orderId: string; amountCents: number; currency: string },
  idempotencyKey: string,
): Promise<{ ok: true; result: ProviderResult } | { ok: false; reason: 'DECLINED' | 'PROVIDER_UNAVAILABLE' }> {
  const url = `${config.paymentProviderUrl}${path}`;
  let lastError: unknown;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (res.status === 200) {
        const data = (await res.json()) as ProviderResult;
        return { ok: true, result: data };
      }
      if (res.status === 402) {
        return { ok: false, reason: 'DECLINED' };
      }
      // 503 or other server error: retry.
      lastError = new Error(`Provider returned ${res.status}`);
    } catch (err) {
      lastError = err;
    }

    // Wait before retrying (except after the last attempt).
    if (attempt < RETRY_DELAYS.length) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
    }
  }

  return { ok: false, reason: 'PROVIDER_UNAVAILABLE' };
}

export async function charge(
  orderId: string,
  amountCents: number,
  currency: string,
): Promise<{ ok: true; result: ProviderResult } | { ok: false; reason: 'DECLINED' | 'PROVIDER_UNAVAILABLE' }> {
  return callProvider('/charges', { orderId, amountCents, currency }, orderId);
}

export async function refund(
  orderId: string,
  amountCents: number,
  currency: string,
): Promise<{ ok: true; result: ProviderResult } | { ok: false; reason: 'PROVIDER_UNAVAILABLE' }> {
  const result = await callProvider('/refunds', { orderId, amountCents, currency }, orderId);
  if (!result.ok && result.reason === 'DECLINED') {
    // Refunds should not be declined; treat as unavailable.
    return { ok: false, reason: 'PROVIDER_UNAVAILABLE' };
  }
  return result as { ok: true; result: ProviderResult } | { ok: false; reason: 'PROVIDER_UNAVAILABLE' };
}

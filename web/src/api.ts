/**
 * Calls to the shop API (same origin, routed by Traefik). Errors carry the contract's error code and the
 * correlation id, shown to the user so that a failed action can be found in the logs.
 */

import { accessToken } from './auth';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly correlationId: string | null,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const token = await accessToken();
  const res = await fetch(path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null; // e.g. "Too Many Requests" from the Traefik rate limiter
  }
  if (!res.ok) {
    const error = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(res.status, error?.code ?? `HTTP_${res.status}`, error?.message ?? (text || res.statusText),
      res.headers.get('x-correlation-id'));
  }
  return data as T;
}

/* Contract shapes used by the SPA (api/openapi/*.yaml). */

export interface Variant { variantId: string; size: string; colour: string; stock: number }
export interface Item { itemId: string; name: string; category: string; priceCents: number; currency: string; variants: Variant[] }
export interface Page<T> { items: T[]; page: number; size: number; totalItems: number }
export interface OrderSummary { orderId: string; state: string; totalCents: number; currency: string; version: number; createdAt: string }
export interface Order extends OrderSummary {
  customerId: string;
  lines: { variantId: string; quantity: number; unitPriceCents: number }[];
  deliveryAddress: { street: string; postalCode: string; city: string };
  cancellationReason: string | null;
  history: { state: string; at: string; by?: string; reason?: string }[];
  updatedAt: string;
}
export interface Transaction { transactionId: string; type: string; status: string; amountCents: number; attempts: number; createdAt: string }
export interface Delivery {
  deliveryId: string; orderId: string; courierId: string; state: string; pickupZone: string;
  deliveryAddress: { street: string; postalCode: string; city: string };
  assignedAt: string; startedAt: string | null; endedAt: string | null; failureReason: string | null;
}
export interface Courier { courierId: string; name: string; phone?: string; status: string }

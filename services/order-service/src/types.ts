/**
 * TypeScript types matching the OpenAPI contract (api/openapi/order.yaml).
 * Keep in sync with the contract; if they diverge, fix the code.
 */

/** All possible order states. Final: DELIVERED, CANCELLED, DELIVERY_FAILED. */
export const ORDER_STATES = [
  'PENDING_PAYMENT',
  'PAID',
  'ACCEPTED',
  'READY_FOR_PICKUP',
  'ASSIGNED',
  'IN_DELIVERY',
  'DELIVERED',
  'CANCELLED',
  'DELIVERY_FAILED',
] as const;

export type OrderState = (typeof ORDER_STATES)[number];

/** Reason stored when an order is cancelled. */
export type CancellationReason =
  | 'CUSTOMER_REQUEST'
  | 'STAFF_REJECTED'
  | 'ADMIN_REQUEST'
  | 'PAYMENT_FAILED';

/** Keycloak realm roles (step 4 adds JWT extraction). */
export type Role = 'customer' | 'staff' | 'courier' | 'admin';

/** Delivery address (validated against the OpenAPI schema). */
export interface Address {
  street: string;
  postalCode: string;
  city: string;
}

/** A line in the create-order request body. */
export interface OrderLineRequest {
  variantId: string;
  quantity: number;
}

/** Request body for POST /api/v1/orders. */
export interface CreateOrderRequest {
  lines: OrderLineRequest[];
  deliveryAddress: Address;
}

/** An order line with the price set by the catalog. */
export interface OrderLine {
  variantId: string;
  quantity: number;
  unitPriceCents: number;
}

/** One entry in the order's state-transition history. */
export interface HistoryEntry {
  state: OrderState;
  at: string;
  by?: string;
  reason?: string;
}

/** Summary returned in list responses. */
export interface OrderSummary {
  orderId: string;
  state: OrderState;
  totalCents: number;
  currency: string;
  version: number;
  createdAt: string;
}

/** Full order returned by GET /api/v1/orders/:orderId. */
export interface Order extends OrderSummary {
  customerId: string;
  lines: OrderLine[];
  deliveryAddress: Address;
  cancellationReason: CancellationReason | null;
  history: HistoryEntry[];
  updatedAt: string;
}

/** Paginated list response. */
export interface OrderPage {
  items: OrderSummary[];
  page: number;
  size: number;
  totalItems: number;
}

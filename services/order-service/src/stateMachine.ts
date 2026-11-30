// Order state machine: the only place where transitions are coded (root CLAUDE.md, Google Doc 1.3).
// Pure functions, no I/O: the SQL layer applies the result with a conditional update on state + version.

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

export const FINAL_STATES: ReadonlySet<OrderState> = new Set(['DELIVERED', 'CANCELLED', 'DELIVERY_FAILED']);

export type Role = 'customer' | 'staff' | 'courier' | 'admin';

// HTTP actions (staff, customer, admin) and incoming events (applied by the service itself, iteration 3).
export type Action =
  | 'accept'
  | 'reject'
  | 'ready'
  | 'cancel'
  | 'paymentSucceeded'
  | 'paymentFailed'
  | 'courierAssigned'
  | 'deliveryStarted'
  | 'deliveryCompleted'
  | 'deliveryFailed';

// Actor of a transition: a user role for HTTP actions, 'system' for events.
export type Actor = Role | 'system';

export type CancellationReason = 'CUSTOMER_REQUEST' | 'STAFF_REJECTED' | 'ADMIN_REQUEST' | 'PAYMENT_FAILED';

export type TransitionErrorCode = 'INVALID_TRANSITION' | 'ORDER_ALREADY_ASSIGNED' | 'ORDER_IN_DELIVERY';

export type TransitionResult =
  | { kind: 'apply'; to: OrderState; cancellationReason?: CancellationReason }
  | { kind: 'alreadyApplied' } // idempotent by state: the order is already in the target state
  | { kind: 'refused'; code: TransitionErrorCode };

// Allowed source states and target state of each action (cancel is special-cased below).
const TABLE: Record<Exclude<Action, 'cancel'>, { from: readonly OrderState[]; to: OrderState; reason?: CancellationReason }> = {
  paymentSucceeded: { from: ['PENDING_PAYMENT'], to: 'PAID' },
  paymentFailed: { from: ['PENDING_PAYMENT'], to: 'CANCELLED', reason: 'PAYMENT_FAILED' },
  accept: { from: ['PAID'], to: 'ACCEPTED' },
  reject: { from: ['PAID'], to: 'CANCELLED', reason: 'STAFF_REJECTED' },
  ready: { from: ['ACCEPTED'], to: 'READY_FOR_PICKUP' },
  courierAssigned: { from: ['READY_FOR_PICKUP'], to: 'ASSIGNED' },
  deliveryStarted: { from: ['ASSIGNED'], to: 'IN_DELIVERY' },
  deliveryCompleted: { from: ['IN_DELIVERY'], to: 'DELIVERED' },
  deliveryFailed: { from: ['IN_DELIVERY'], to: 'DELIVERY_FAILED' },
};

const CUSTOMER_CANCELLABLE: readonly OrderState[] = ['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'READY_FOR_PICKUP'];
const ADMIN_CANCELLABLE: readonly OrderState[] = [...CUSTOMER_CANCELLABLE, 'ASSIGNED'];

/**
 * Decide the effect of `action` on an order in state `current`.
 * Role checks (403) are done by the HTTP layer; here only the rules that depend on the state.
 */
export function nextState(current: OrderState, action: Action, actor: Actor): TransitionResult {
  if (action === 'cancel') return nextStateOnCancel(current, actor);

  const rule = TABLE[action];
  if (rule.from.includes(current)) {
    return rule.reason ? { kind: 'apply', to: rule.to, cancellationReason: rule.reason } : { kind: 'apply', to: rule.to };
  }
  if (current === rule.to) return { kind: 'alreadyApplied' };
  return { kind: 'refused', code: 'INVALID_TRANSITION' };
}

function nextStateOnCancel(current: OrderState, actor: Actor): TransitionResult {
  if (current === 'CANCELLED') return { kind: 'alreadyApplied' };
  const allowed = actor === 'admin' ? ADMIN_CANCELLABLE : CUSTOMER_CANCELLABLE;
  if (allowed.includes(current)) {
    return { kind: 'apply', to: 'CANCELLED', cancellationReason: actor === 'admin' ? 'ADMIN_REQUEST' : 'CUSTOMER_REQUEST' };
  }
  if (current === 'ASSIGNED') return { kind: 'refused', code: 'ORDER_ALREADY_ASSIGNED' };
  if (current === 'IN_DELIVERY') return { kind: 'refused', code: 'ORDER_IN_DELIVERY' };
  return { kind: 'refused', code: 'INVALID_TRANSITION' };
}

/**
 * Pure state-transition function for the order state machine.
 * Table-driven: the transition map is the single source of truth.
 * See api/openapi/order.yaml and docs/architecture-v2.md section 1.3.
 */

import type { OrderState, Role } from './types.js';

/** Actions that trigger a state transition. */
export type TransitionAction =
  | 'accept'
  | 'reject'
  | 'ready'
  | 'cancel'
  // Event-driven actions (consumers apply these in iteration 3).
  | 'payment_succeeded'
  | 'payment_failed'
  | 'courier_assigned'
  | 'delivery_started'
  | 'delivery_completed'
  | 'delivery_failed';

/** Successful transition. */
export interface TransitionOk {
  allowed: true;
  nextState: OrderState;
  eventType: string;
  routingKey: string;
}

/** Rejected transition with an error code for the HTTP response. */
export interface TransitionError {
  allowed: false;
  errorCode: string;
  message: string;
}

export type TransitionResult = TransitionOk | TransitionError;

/** States from which no further transition is possible. */
const FINAL_STATES: ReadonlySet<OrderState> = new Set([
  'DELIVERED',
  'CANCELLED',
  'DELIVERY_FAILED',
]);

/** States a customer can cancel from. */
const CUSTOMER_CANCEL_STATES: ReadonlySet<OrderState> = new Set([
  'PENDING_PAYMENT',
  'PAID',
  'ACCEPTED',
  'READY_FOR_PICKUP',
]);

/** Admin superset: also includes ASSIGNED. */
const ADMIN_CANCEL_STATES: ReadonlySet<OrderState> = new Set([
  'PENDING_PAYMENT',
  'PAID',
  'ACCEPTED',
  'READY_FOR_PICKUP',
  'ASSIGNED',
]);

/** Transition table: key = "STATE|action", value = target state + event to publish. */
const TRANSITIONS = new Map<
  string,
  { nextState: OrderState; eventType: string; routingKey: string }
>([
  // --- HTTP transitions (staff) ---
  ['PAID|accept',    { nextState: 'ACCEPTED',         eventType: 'OrderAccepted',  routingKey: 'order.accepted' }],
  ['PAID|reject',    { nextState: 'CANCELLED',        eventType: 'OrderCancelled', routingKey: 'order.cancelled' }],
  ['ACCEPTED|ready', { nextState: 'READY_FOR_PICKUP', eventType: 'OrderReady',     routingKey: 'order.ready' }],

  // --- Event transitions (consumers, iteration 3) ---
  ['PENDING_PAYMENT|payment_succeeded',  { nextState: 'PAID',            eventType: '',               routingKey: '' }],
  ['PENDING_PAYMENT|payment_failed',     { nextState: 'CANCELLED',       eventType: 'OrderCancelled', routingKey: 'order.cancelled' }],
  ['READY_FOR_PICKUP|courier_assigned',  { nextState: 'ASSIGNED',        eventType: '',               routingKey: '' }],
  ['ASSIGNED|delivery_started',          { nextState: 'IN_DELIVERY',     eventType: '',               routingKey: '' }],
  ['IN_DELIVERY|delivery_completed',     { nextState: 'DELIVERED',       eventType: '',               routingKey: '' }],
  ['IN_DELIVERY|delivery_failed',        { nextState: 'DELIVERY_FAILED', eventType: '',               routingKey: '' }],
]);

/**
 * Determine the next state for a given action from the current state and role.
 * Pure function: no side effects, no database access.
 */
export function nextState(
  current: OrderState,
  action: TransitionAction,
  role: Role,
): TransitionResult {
  if (action === 'cancel') return handleCancel(current, role);

  const key = `${current}|${action}`;
  const transition = TRANSITIONS.get(key);

  if (!transition) {
    if (FINAL_STATES.has(current)) {
      return { allowed: false, errorCode: 'INVALID_TRANSITION', message: `Order is in final state ${current}` };
    }
    return { allowed: false, errorCode: 'INVALID_TRANSITION', message: `Cannot ${action} from state ${current}` };
  }

  return { allowed: true, ...transition };
}

/** Cancel depends on the caller's role: admin can cancel ASSIGNED, customer cannot. */
function handleCancel(current: OrderState, role: Role): TransitionResult {
  if (FINAL_STATES.has(current)) {
    return { allowed: false, errorCode: 'INVALID_TRANSITION', message: `Order is in final state ${current}` };
  }
  if (current === 'IN_DELIVERY') {
    return { allowed: false, errorCode: 'ORDER_IN_DELIVERY', message: 'Cannot cancel an order in delivery' };
  }
  if (current === 'ASSIGNED' && role !== 'admin') {
    return { allowed: false, errorCode: 'ORDER_ALREADY_ASSIGNED', message: 'A courier is already assigned; contact the shop.' };
  }

  const allowedStates = role === 'admin' ? ADMIN_CANCEL_STATES : CUSTOMER_CANCEL_STATES;
  if (!allowedStates.has(current)) {
    return { allowed: false, errorCode: 'INVALID_TRANSITION', message: `Cannot cancel from state ${current}` };
  }

  return {
    allowed: true,
    nextState: 'CANCELLED',
    eventType: 'OrderCancelled',
    routingKey: 'order.cancelled',
  };
}

// Courier actions on a delivery (api/openapi/delivery.yaml). Pure function, tested in transitions.test.ts.

export type DeliveryState = 'ASSIGNED' | 'IN_DELIVERY' | 'DELIVERED' | 'FAILED' | 'CANCELLED';
export const DELIVERY_STATES: readonly DeliveryState[] = ['ASSIGNED', 'IN_DELIVERY', 'DELIVERED', 'FAILED', 'CANCELLED'];
export type CourierAction = 'start' | 'end' | 'problem';

const RULES: Record<CourierAction, { from: DeliveryState; to: DeliveryState; event: string }> = {
  start: { from: 'ASSIGNED', to: 'IN_DELIVERY', event: 'DeliveryStarted' },
  end: { from: 'IN_DELIVERY', to: 'DELIVERED', event: 'DeliveryCompleted' },
  problem: { from: 'IN_DELIVERY', to: 'FAILED', event: 'DeliveryFailed' },
};

export type CourierDecision =
  | { kind: 'apply'; from: DeliveryState; to: DeliveryState; event: string; freesCourier: boolean }
  | { kind: 'alreadyApplied' }
  | { kind: 'refused' };

export function decide(current: DeliveryState, action: CourierAction): CourierDecision {
  const rule = RULES[action];
  if (current === rule.from) return { kind: 'apply', ...rule, freesCourier: rule.to === 'DELIVERED' || rule.to === 'FAILED' };
  if (current === rule.to) return { kind: 'alreadyApplied' };
  return { kind: 'refused' };
}

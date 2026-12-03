// k6 load profile shared by experiments 2, 3 and 5 (docs/architecture-v2.md §1.4 and §6).
// Scenarios (each enabled when its rate is above 0):
//   create      CREATE_RATE orders/s (customer1..10, 1 line on a demo variant, new Idempotency-Key each)
//   read        READ_RATE status queries/s (GET /api/v1/orders/{id} on orders created during setup)
//   transition  TRANSITION_RATE staff acceptances/s (oldest PAID order of the last page, then accept)
// Environment: BASE (https://shop.localhost), TARGET_IP (resolve the shop and auth hosts to it), DURATION (3m).
// Thresholds are the demo targets: errors < 1 %, p95 create < 500 ms, read < 200 ms, transition < 300 ms.
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE || 'https://shop.localhost';
const HOST = BASE.replace(/^https?:\/\//, '').replace(/[:/].*$/, '');
const AUTH = `https://auth.${HOST}`;
const DURATION = __ENV.DURATION || '3m';
const CREATE_RATE = Number(__ENV.CREATE_RATE || 5);
const READ_RATE = Number(__ENV.READ_RATE || 25);
const TRANSITION_RATE = Number(__ENV.TRANSITION_RATE || 0);

function scenario(rate, exec) {
  return { executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration: DURATION,
    preAllocatedVUs: Math.max(5, rate * 2), maxVUs: Math.max(20, rate * 10), exec };
}

const scenarios = {};
if (CREATE_RATE > 0) scenarios.create = scenario(CREATE_RATE, 'createOrder');
if (READ_RATE > 0) scenarios.read = scenario(READ_RATE, 'readOrder');
if (TRANSITION_RATE > 0) scenarios.transition = scenario(TRANSITION_RATE, 'acceptOrder');

export const options = {
  insecureSkipTLSVerify: true,
  hosts: __ENV.TARGET_IP ? { [HOST]: __ENV.TARGET_IP, [`auth.${HOST}`]: __ENV.TARGET_IP } : {},
  scenarios,
  thresholds: {
    'http_req_failed{kind:create}': ['rate<0.01'],
    'http_req_failed{kind:read}': ['rate<0.01'],
    'http_req_duration{kind:create}': ['p(95)<500'],
    'http_req_duration{kind:read}': ['p(95)<200'],
    'http_req_duration{kind:transition}': ['p(95)<300'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function token(username) {
  const res = http.post(`${AUTH}/realms/shop/protocol/openid-connect/token`,
    { grant_type: 'password', client_id: 'shop-cli', username, password: username }, { tags: { kind: 'login' } });
  if (res.status !== 200) throw new Error(`login ${username}: ${res.status}`);
  return res.json('access_token');
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

const auth = (t) => ({ authorization: `Bearer ${t}` });

function order(tok, variantId, tags) {
  return http.post(`${BASE}/api/v1/orders`, JSON.stringify({
    lines: [{ variantId, quantity: 1 }],
    deliveryAddress: { street: '12 rue des Lilas', postalCode: '69003', city: 'Lyon' },
  }), { headers: { ...auth(tok), 'content-type': 'application/json', 'idempotency-key': uuid() }, tags });
}

// Tokens live 5 minutes: setup runs right before the scenarios (runs of up to 4 minutes).
export function setup() {
  const customers = [];
  for (let i = 1; i <= 10; i++) customers.push(token(`customer${i}`));
  const staff = token('staff1');
  const variants = [];
  for (let page = 0; page < 4; page++) {
    const res = http.get(`${BASE}/api/v1/items?size=100&page=${page}`, { tags: { kind: 'setup' } });
    for (const item of res.json('items')) for (const v of item.variants) if (v.variantId.startsWith('DEMO-')) variants.push(v.variantId);
  }
  const tracked = [];
  for (let i = 0; i < 30; i++) {
    const c = i % customers.length;
    const res = order(customers[c], variants[i % variants.length], { kind: 'setup' });
    if (res.status === 201) tracked.push({ orderId: res.json('orderId'), customer: c });
  }
  return { customers, staff, variants, tracked };
}

export function createOrder(data) {
  const c = Math.floor(Math.random() * data.customers.length);
  const res = order(data.customers[c], data.variants[Math.floor(Math.random() * data.variants.length)], { kind: 'create' });
  check(res, { 'order created (201)': (r) => r.status === 201 });
}

export function readOrder(data) {
  const o = data.tracked[Math.floor(Math.random() * data.tracked.length)];
  const res = http.get(`${BASE}/api/v1/orders/${o.orderId}`, { headers: auth(data.customers[o.customer]), tags: { kind: 'read' } });
  check(res, { 'status read (200)': (r) => r.status === 200 });
}

export function acceptOrder(data) {
  const list = http.get(`${BASE}/api/v1/orders?status=PAID&size=20`, { headers: auth(data.staff), tags: { kind: 'list' } });
  const items = list.json('items') || [];
  if (items.length === 0) return;
  const target = items[Math.floor(Math.random() * items.length)];
  const res = http.post(`${BASE}/api/v1/orders/${target.orderId}/accept`, null, { headers: auth(data.staff), tags: { kind: 'transition' } });
  // 409: another iteration accepted it first (expected under load).
  check(res, { 'accepted (200) or already taken (409)': (r) => r.status === 200 || r.status === 409 });
}

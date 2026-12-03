/**
 * Demo client (brief: "a simple interface or demonstration client is sufficient").
 * One page, one view per role, refreshed every 3 s while an order list or a delivery list is shown:
 *   anonymous: browse the catalog; customer: order, track, cancel; staff: accept, reject, mark ready;
 *   courier: start, end, report a problem; admin: all orders, cancel, couriers, links to the admin tools.
 * The UI only hides buttons that cannot work: every rule is enforced by the services.
 * Everything is rendered with textContent (never innerHTML), so API data cannot inject markup.
 */

import './style.css';
import { initSession, login, logout, register, type Session } from './auth';
import {
  api, ApiError,
  type Courier, type Delivery, type Item, type Order, type OrderSummary, type Page, type Transaction, type Variant,
} from './api';

/* ------------------------------------------------------------------ DOM helper */

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, string | number | boolean | ((event: Event) => void) | undefined>;

function h(tag: string, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = String(value);
    else if (key === 'value' || key === 'disabled') (el as unknown as Record<string, unknown>)[key] = value;
    else el.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const money = (cents: number) => `${(cents / 100).toFixed(2)} €`;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
const shortId = (id: string) => id.slice(0, 8).toUpperCase();

/* ------------------------------------------------------------------ domain constants */

type View = 'catalog' | 'orders' | 'deliveries' | 'couriers';

const ORDER_STATES = ['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'READY_FOR_PICKUP', 'ASSIGNED', 'IN_DELIVERY',
  'DELIVERED', 'CANCELLED', 'DELIVERY_FAILED'];
const DELIVERY_STATES = ['ASSIGNED', 'IN_DELIVERY', 'DELIVERED', 'FAILED', 'CANCELLED'];
const CATEGORIES = ['TSHIRT', 'SHIRT', 'TROUSERS', 'DRESS', 'JACKET', 'SHOES', 'ACCESSORY'];
const CUSTOMER_CANCELLABLE = ['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'READY_FOR_PICKUP'];

/** Human labels of the states. */
const LABEL: Record<string, string> = {
  PENDING_PAYMENT: 'Payment pending', PAID: 'Paid', ACCEPTED: 'Accepted', READY_FOR_PICKUP: 'Ready for pickup',
  ASSIGNED: 'Courier assigned', IN_DELIVERY: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
  DELIVERY_FAILED: 'Delivery failed', FAILED: 'Failed', FREE: 'Free', BUSY: 'Busy', OFF: 'Off',
};

/** Steps of the order progress bar (the final failure states are shown as a banner instead). */
const PROGRESS = ['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'READY_FOR_PICKUP', 'ASSIGNED', 'IN_DELIVERY', 'DELIVERED'];
const PROGRESS_LABEL = ['Placed', 'Paid', 'Accepted', 'Ready', 'Assigned', 'On the way', 'Delivered'];

const CATEGORY_LOOK: Record<string, { icon: string; label: string; tone: string }> = {
  TSHIRT: { icon: '👕', label: 'T-shirts', tone: 'tone-1' },
  SHIRT: { icon: '👔', label: 'Shirts', tone: 'tone-2' },
  TROUSERS: { icon: '👖', label: 'Trousers', tone: 'tone-3' },
  DRESS: { icon: '👗', label: 'Dresses', tone: 'tone-4' },
  JACKET: { icon: '🧥', label: 'Jackets', tone: 'tone-5' },
  SHOES: { icon: '👟', label: 'Shoes', tone: 'tone-6' },
  ACCESSORY: { icon: '👜', label: 'Accessories', tone: 'tone-7' },
};

const TABS: Record<string, [View, string][]> = {
  anonymous: [['catalog', 'Shop']],
  customer: [['catalog', 'Shop'], ['orders', 'My orders']],
  staff: [['orders', 'Orders'], ['catalog', 'Catalog']],
  courier: [['deliveries', 'My deliveries']],
  admin: [['orders', 'Orders'], ['couriers', 'Couriers'], ['catalog', 'Catalog']],
};

/* ------------------------------------------------------------------ state */

interface CartLine { variantId: string; label: string; quantity: number; unitPriceCents: number }

const state = {
  session: null as Session | null,
  view: 'catalog' as View,
  toast: null as { kind: 'error' | 'info'; text: string } | null,
  busy: false,
  catalog: { page: 0, category: '', data: null as Page<Item> | null },
  /** Selected variant and quantity per item card. */
  picks: new Map<string, { variantId: string; quantity: number }>(),
  cart: [] as CartLine[],
  address: { street: '', postalCode: '', city: '' },
  /** Kept until the order is created, so retrying the same cart after a network error is idempotent. */
  idempotencyKey: null as string | null,
  orders: { page: 0, status: '', data: null as Page<OrderSummary> | null },
  selected: null as { order: Order; payments: Transaction[] | null } | null,
  deliveries: { state: '', data: null as Page<Delivery> | null },
  couriers: null as Page<Courier> | null,
};

const role = () => state.session?.role ?? 'anonymous';
let toastTimer: number | undefined;

/* ------------------------------------------------------------------ data loading and actions */

function notify(kind: 'error' | 'info', text: string) {
  state.toast = { kind, text };
  window.clearTimeout(toastTimer);
  if (kind === 'info') toastTimer = window.setTimeout(() => { state.toast = null; render(); }, 5000);
}

function showError(err: unknown) {
  if (err instanceof ApiError) {
    const ref = err.correlationId ? ` · correlation id ${err.correlationId}` : '';
    notify('error', `${err.message} (${err.status} ${err.code}${ref})`);
  } else {
    notify('error', err instanceof Error ? err.message : String(err));
  }
}

/** Run a user action: busy flag, error display, then reload the current view. */
async function run(action: () => Promise<string | void>) {
  state.busy = true;
  render();
  try {
    const info = await action();
    if (info) notify('info', info);
  } catch (err) {
    showError(err);
  } finally {
    state.busy = false;
  }
  await refresh();
}

async function loadCatalog() {
  const q = new URLSearchParams({ page: String(state.catalog.page), size: '12' });
  if (state.catalog.category) q.set('category', state.catalog.category);
  state.catalog.data = await api<Page<Item>>('GET', `/api/v1/items?${q}`);
}

async function loadOrders() {
  const q = new URLSearchParams({ page: String(state.orders.page), size: '15' });
  if (state.orders.status) q.set('status', state.orders.status);
  state.orders.data = await api<Page<OrderSummary>>('GET', `/api/v1/orders?${q}`);
  if (state.selected) await selectOrder(state.selected.order.orderId);
}

async function selectOrder(orderId: string) {
  const order = await api<Order>('GET', `/api/v1/orders/${orderId}`);
  let payments: Transaction[] | null = null;
  if (role() === 'customer' || role() === 'admin') {
    payments = await api<{ items: Transaction[] }>('GET', `/api/v1/payments?orderId=${orderId}`)
      .then((r) => r.items)
      .catch((err) => (err instanceof ApiError && err.status === 404 ? [] : Promise.reject(err)));
  }
  state.selected = { order, payments };
}

async function loadDeliveries() {
  const q = new URLSearchParams({ size: '20' });
  if (state.deliveries.state) q.set('state', state.deliveries.state);
  state.deliveries.data = await api<Page<Delivery>>('GET', `/api/v1/deliveries/mine?${q}`);
}

async function loadCouriers() {
  state.couriers = await api<Page<Courier>>('GET', '/api/v1/couriers?size=100');
}

/** Reload the data of the current view and render. */
async function refresh() {
  try {
    if (state.view === 'catalog') await loadCatalog();
    else if (state.view === 'orders') await loadOrders();
    else if (state.view === 'deliveries') await loadDeliveries();
    else if (state.view === 'couriers') await loadCouriers();
  } catch (err) {
    showError(err);
  }
  render();
}

function go(view: View) {
  state.view = view;
  state.toast = null;
  state.selected = null;
  void refresh();
}

function cartChanged() {
  state.idempotencyKey = null;
  render();
}

function addToCart(item: Item, variant: Variant, quantity: number) {
  const line = state.cart.find((l) => l.variantId === variant.variantId);
  if (line) line.quantity = Math.min(10, line.quantity + quantity);
  else state.cart.push({ variantId: variant.variantId, label: `${item.name} · ${variant.size} · ${variant.colour}`, quantity, unitPriceCents: item.priceCents });
  notify('info', `${quantity} × ${item.name} (${variant.size}, ${variant.colour}) added to the cart`);
  cartChanged();
}

function placeOrder() {
  void run(async () => {
    if (state.cart.length === 0) throw new Error('The cart is empty');
    state.idempotencyKey ??= crypto.randomUUID();
    const created = await api<OrderSummary>('POST', '/api/v1/orders', {
      lines: state.cart.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
      deliveryAddress: state.address,
    }, { 'idempotency-key': state.idempotencyKey });
    state.cart = [];
    state.idempotencyKey = null;
    state.view = 'orders';
    await selectOrder(created.orderId);
    return `Order #${shortId(created.orderId)} placed (${money(created.totalCents)}). Payment in progress…`;
  });
}

function orderAction(order: Order, action: 'accept' | 'reject' | 'ready' | 'cancel') {
  let body: { reason: string } | undefined;
  if (action === 'reject' || action === 'cancel') {
    const reason = prompt(action === 'reject' ? 'Why is the order rejected? (3 characters minimum)' : 'Reason for the cancellation (optional)');
    if (reason === null) return;
    if (action === 'reject' || reason.trim()) body = { reason: reason.trim() };
  }
  void run(async () => {
    const updated = await api<Order>('POST', `/api/v1/orders/${order.orderId}/${action}`, body);
    return `Order #${shortId(order.orderId)}: ${LABEL[updated.state] ?? updated.state}`;
  });
}

function deliveryAction(delivery: Delivery, action: 'start' | 'end' | 'problem') {
  let body: { reason: string } | undefined;
  if (action === 'problem') {
    const reason = prompt('What happened? (3 characters minimum)');
    if (reason === null) return;
    body = { reason: reason.trim() };
  }
  void run(async () => {
    const updated = await api<Delivery>('POST', `/api/v1/deliveries/${delivery.deliveryId}/${action}`, body);
    return `Delivery #${shortId(delivery.deliveryId)}: ${LABEL[updated.state] ?? updated.state}`;
  });
}

/** Login, registration and logout redirect to Keycloak; a failure is shown instead of being lost. */
function authAction(action: () => Promise<void>) {
  action().catch((err) => {
    notify('error', `Keycloak could not be reached (${err instanceof Error ? err.message : String(err)}). `
      + `Open https://auth.${location.host}/ once and accept its certificate, then try again.`);
    render();
  });
}

/* ------------------------------------------------------------------ small components */

const pill = (s: string) => h('span', { class: `pill pill-${s}` }, LABEL[s] ?? s);

function button(label: string, onclick: () => void, kind: 'primary' | 'secondary' | 'danger' | 'ghost' = 'secondary', disabled = false) {
  return h('button', { class: `btn btn-${kind}`, disabled: disabled || state.busy, onclick }, label);
}

function select(options: [string, string][], value: string, onchange: (v: string) => void) {
  return h('select', { class: 'select', onchange: (e) => onchange((e.target as HTMLSelectElement).value) },
    ...options.map(([v, label]) => h('option', { value: v, ...(v === value ? { selected: true } : {}) }, label)));
}

function pager(page: number, data: Page<unknown> | null, set: (page: number) => void): HTMLElement | null {
  if (!data || data.totalItems <= data.size) return null;
  const pages = Math.ceil(data.totalItems / data.size);
  return h('div', { class: 'pager' },
    h('button', { class: 'btn btn-ghost', disabled: page === 0, onclick: () => set(page - 1) }, '‹ Previous'),
    h('span', { class: 'muted' }, `Page ${page + 1} of ${pages}`),
    h('button', { class: 'btn btn-ghost', disabled: page + 1 >= pages, onclick: () => set(page + 1) }, 'Next ›'));
}

function empty(icon: string, title: string, text: string) {
  return h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, icon), h('h3', {}, title), h('p', { class: 'muted' }, text));
}

/* ------------------------------------------------------------------ views */

function header(): HTMLElement {
  const s = state.session;
  const cartCount = state.cart.reduce((n, l) => n + l.quantity, 0);
  return h('header', { class: 'topbar' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, 'U'),
      h('div', {}, h('div', { class: 'brand-name' }, 'Urban Clothing'), h('div', { class: 'brand-sub' }, 'Order & delivery'))),
    h('nav', { class: 'tabs' }, ...TABS[role()].map(([view, label]) =>
      h('button', { class: state.view === view ? 'tab active' : 'tab', onclick: () => go(view) },
        label, view === 'catalog' && role() === 'customer' && cartCount > 0 ? h('span', { class: 'badge' }, cartCount) : null))),
    h('div', { class: 'account' },
      s ? h('div', { class: 'user' },
        h('span', { class: 'avatar' }, s.username.slice(0, 2).toUpperCase()),
        h('div', {}, h('div', { class: 'user-name' }, s.username), h('div', { class: `role role-${s.role}` }, s.role ?? 'no role')))
        : null,
      s ? button('Log out', () => authAction(logout), 'ghost')
        : h('div', { class: 'row' }, button('Log in', () => authAction(login), 'primary'), button('Create account', () => authAction(register), 'ghost'))));
}

function toast(): HTMLElement | null {
  if (!state.toast) return null;
  return h('div', { class: `toast toast-${state.toast.kind}`, role: 'status' },
    h('span', {}, state.toast.text),
    h('button', { class: 'toast-close', onclick: () => { state.toast = null; render(); } }, '×'));
}

function hero(): HTMLElement | null {
  if (role() !== 'anonymous') return null;
  return h('section', { class: 'hero' },
    h('div', {},
      h('h1', {}, 'New season, delivered to your door'),
      h('p', {}, 'Order online, pay securely and follow your parcel until our courier rings the bell. Delivery within the city.'),
      h('div', { class: 'row' }, button('Log in to order', () => authAction(login), 'primary'), button('Create an account', () => authAction(register), 'ghost'))),
    h('div', { class: 'hero-art' }, '🛍️'));
}

function catalogView(): HTMLElement {
  const data = state.catalog.data;
  const canOrder = role() === 'customer';
  const setPage = (page: number) => { state.catalog.page = page; void refresh(); };

  const chips = h('div', { class: 'chips' },
    h('button', { class: state.catalog.category === '' ? 'chip active' : 'chip', onclick: () => { state.catalog.category = ''; state.catalog.page = 0; void refresh(); } }, 'All'),
    ...CATEGORIES.map((c) => h('button', {
      class: state.catalog.category === c ? 'chip active' : 'chip',
      onclick: () => { state.catalog.category = c; state.catalog.page = 0; void refresh(); },
    }, `${CATEGORY_LOOK[c].icon} ${CATEGORY_LOOK[c].label}`)));

  const cards = (data?.items ?? []).map((item) => productCard(item, canOrder));
  return h('main', { class: canOrder ? 'layout with-side' : 'layout' },
    h('section', {},
      hero(),
      h('div', { class: 'section-head' }, h('h2', {}, 'Catalog'), h('span', { class: 'muted' }, data ? `${data.totalItems} items` : '')),
      chips,
      cards.length ? h('div', { class: 'grid' }, ...cards) : empty('🧺', 'Nothing here', 'No item in this category.'),
      pager(state.catalog.page, data, setPage)),
    canOrder ? cartView() : null);
}

function productCard(item: Item, canOrder: boolean): HTMLElement {
  const look = CATEGORY_LOOK[item.category] ?? { icon: '🏷️', label: item.category, tone: 'tone-1' };
  const available = item.variants.filter((v) => v.stock > 0);
  const pick = state.picks.get(item.itemId) ?? { variantId: available[0]?.variantId ?? '', quantity: 1 };
  const variant = item.variants.find((v) => v.variantId === pick.variantId);
  const setPick = (p: Partial<typeof pick>) => { state.picks.set(item.itemId, { ...pick, ...p }); render(); };
  const totalStock = item.variants.reduce((n, v) => n + v.stock, 0);

  return h('article', { class: 'card product' },
    h('div', { class: `product-art ${look.tone}` }, h('span', {}, look.icon),
      totalStock === 0 ? h('span', { class: 'stock-tag out' }, 'Sold out') : totalStock < 10 ? h('span', { class: 'stock-tag low' }, 'Few left') : null),
    h('div', { class: 'product-body' },
      h('div', { class: 'product-cat' }, look.label),
      h('h3', { class: 'product-name' }, item.name),
      h('div', { class: 'product-price' }, money(item.priceCents)),
      h('div', { class: 'variants' }, ...item.variants.map((v) => h('button', {
        class: v.variantId === pick.variantId ? 'variant active' : 'variant',
        disabled: v.stock === 0,
        title: `${v.stock} in stock`,
        onclick: () => setPick({ variantId: v.variantId }),
      }, `${v.size === 'ONE_SIZE' ? 'One size' : v.size} · ${v.colour}`))),
      h('div', { class: 'muted small' }, variant ? `${variant.stock} in stock` : 'Out of stock'),
      canOrder ? h('div', { class: 'buy' },
        h('div', { class: 'stepper' },
          h('button', { disabled: pick.quantity <= 1, onclick: () => setPick({ quantity: pick.quantity - 1 }) }, '−'),
          h('span', {}, pick.quantity),
          h('button', { disabled: pick.quantity >= 10 || !variant || pick.quantity >= variant.stock, onclick: () => setPick({ quantity: pick.quantity + 1 }) }, '+')),
        button('Add to cart', () => { if (variant) addToCart(item, variant, pick.quantity); }, 'primary', !variant || variant.stock === 0))
        : null));
}

function cartView(): HTMLElement {
  const total = state.cart.reduce((sum, l) => sum + l.quantity * l.unitPriceCents, 0);
  const field = (key: keyof typeof state.address, label: string, placeholder: string, extra: Attrs = {}) => h('label', { class: 'field' },
    h('span', {}, label),
    h('input', {
      value: state.address[key], placeholder, ...extra,
      oninput: (e) => { state.address[key] = (e.target as HTMLInputElement).value; state.idempotencyKey = null; },
    }));
  return h('aside', { class: 'card side' },
    h('h2', {}, '🛒 Your cart'),
    state.cart.length === 0
      ? h('p', { class: 'muted' }, 'Your cart is empty. Pick a size and add items from the catalog.')
      : h('ul', { class: 'cart-lines' }, ...state.cart.map((l, i) => h('li', {},
        h('div', {}, h('div', {}, l.label), h('div', { class: 'muted small' }, `${l.quantity} × ${money(l.unitPriceCents)}`)),
        h('div', { class: 'cart-right' }, h('strong', {}, money(l.quantity * l.unitPriceCents)),
          h('button', { class: 'link', onclick: () => { state.cart.splice(i, 1); cartChanged(); } }, 'Remove'))))),
    h('div', { class: 'total' }, h('span', {}, 'Total'), h('strong', {}, money(total))),
    h('p', { class: 'muted small' }, 'The final price is confirmed by the shop when the order is placed.'),
    h('h3', {}, 'Delivery address'),
    field('street', 'Street', '12 rue des Lilas'),
    h('div', { class: 'row' }, field('postalCode', 'Postal code', '69003', { inputmode: 'numeric', maxlength: 5 }), field('city', 'City', 'Lyon')),
    button(state.busy ? 'Placing order…' : 'Place order', placeOrder, 'primary', state.cart.length === 0));
}

function ordersView(): HTMLElement {
  const data = state.orders.data;
  const setPage = (page: number) => { state.orders.page = page; void refresh(); };
  const title = role() === 'customer' ? 'My orders' : 'Orders';
  const filter = select([['', 'All states'], ...ORDER_STATES.map((s): [string, string] => [s, LABEL[s]])], state.orders.status,
    (v) => { state.orders.status = v; state.orders.page = 0; void refresh(); });

  const rows = (data?.items ?? []).map((o) => h('tr', {
    class: state.selected?.order.orderId === o.orderId ? 'selected clickable' : 'clickable',
    onclick: () => void run(() => selectOrder(o.orderId)),
  }, h('td', {}, h('strong', {}, `#${shortId(o.orderId)}`)), h('td', {}, pill(o.state)),
  h('td', { class: 'num' }, money(o.totalCents)), h('td', { class: 'muted' }, when(o.createdAt))));

  return h('main', { class: 'layout with-side wide-side' },
    h('section', {},
      role() === 'admin' ? adminTools() : null,
      h('div', { class: 'section-head' }, h('h2', {}, title), h('div', { class: 'row' }, filter)),
      rows.length
        ? h('div', { class: 'card flush' }, h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Order'), h('th', {}, 'State'), h('th', { class: 'num' }, 'Total'), h('th', {}, 'Created'))),
          h('tbody', {}, ...rows)))
        : empty('📦', 'No order yet', role() === 'customer' ? 'Your orders will appear here.' : 'No order in this state.'),
      pager(state.orders.page, data, setPage)),
    state.selected ? orderDetail(state.selected.order, state.selected.payments)
      : h('aside', { class: 'card side placeholder' }, empty('👈', 'Select an order', 'Its progress, lines, history and payments appear here.')));
}

function progress(order: Order): HTMLElement {
  if (order.state === 'CANCELLED' || order.state === 'DELIVERY_FAILED') {
    return h('div', { class: 'banner banner-danger' },
      h('strong', {}, order.state === 'CANCELLED' ? 'This order was cancelled' : 'The delivery failed'),
      order.cancellationReason ? h('span', {}, ` — ${order.cancellationReason.replace(/_/g, ' ').toLowerCase()}`) : null);
  }
  const current = PROGRESS.indexOf(order.state);
  return h('ol', { class: 'progress' }, ...PROGRESS.map((s, i) => h('li', {
    class: i < current ? 'done' : i === current ? 'current' : '',
  }, h('span', { class: 'dot' }, i < current ? '✓' : String(i + 1)), h('span', { class: 'step' }, PROGRESS_LABEL[i]))));
}

function orderDetail(order: Order, payments: Transaction[] | null): HTMLElement {
  const r = role();
  const actions: HTMLElement[] = [];
  if (r === 'staff' && order.state === 'PAID') actions.push(button('Accept order', () => orderAction(order, 'accept'), 'primary'), button('Reject', () => orderAction(order, 'reject'), 'danger'));
  if (r === 'staff' && order.state === 'ACCEPTED') actions.push(button('Mark ready for pickup', () => orderAction(order, 'ready'), 'primary'));
  if (r === 'customer' && CUSTOMER_CANCELLABLE.includes(order.state)) actions.push(button('Cancel order', () => orderAction(order, 'cancel'), 'danger'));
  if (r === 'admin' && [...CUSTOMER_CANCELLABLE, 'ASSIGNED'].includes(order.state)) actions.push(button('Cancel order', () => orderAction(order, 'cancel'), 'danger'));

  return h('aside', { class: 'card side' },
    h('div', { class: 'detail-head' }, h('div', {}, h('div', { class: 'muted small' }, 'Order'), h('h2', {}, `#${shortId(order.orderId)}`)), pill(order.state)),
    progress(order),
    actions.length ? h('div', { class: 'actions' }, ...actions) : null,
    h('h3', {}, 'Items'),
    h('ul', { class: 'cart-lines' }, ...order.lines.map((l) => h('li', {},
      h('div', {}, h('div', {}, l.variantId), h('div', { class: 'muted small' }, `${l.quantity} × ${money(l.unitPriceCents)}`)),
      h('strong', {}, money(l.quantity * l.unitPriceCents))))),
    h('div', { class: 'total' }, h('span', {}, 'Total'), h('strong', {}, money(order.totalCents))),
    h('h3', {}, 'Delivery'),
    h('p', { class: 'address' }, `📍 ${order.deliveryAddress.street}, ${order.deliveryAddress.postalCode} ${order.deliveryAddress.city}`),
    payments ? h('h3', {}, 'Payments') : null,
    payments ? (payments.length === 0 ? h('p', { class: 'muted small' }, 'Payment in progress…')
      : h('ul', { class: 'payments' }, ...payments.map((t) => h('li', {},
        h('span', {}, t.type === 'CHARGE' ? '💳 Charge' : '↩️ Refund'),
        h('span', { class: `pay-status pay-${t.status}` }, t.status.toLowerCase()),
        h('strong', {}, money(t.amountCents)),
        h('span', { class: 'muted small' }, `${t.attempts} attempt${t.attempts > 1 ? 's' : ''}`))))) : null,
    h('h3', {}, 'History'),
    h('ol', { class: 'timeline' }, ...order.history.map((e) => h('li', {},
      h('div', {}, pill(e.state), e.reason ? h('span', { class: 'muted small' }, ` ${e.reason}`) : null),
      h('div', { class: 'muted small' }, when(e.at))))));
}

function deliveriesView(): HTMLElement {
  const filter = select([['', 'All deliveries'], ...DELIVERY_STATES.map((s): [string, string] => [s, LABEL[s]])], state.deliveries.state,
    (v) => { state.deliveries.state = v; void refresh(); });
  const cards = (state.deliveries.data?.items ?? []).map((d) => h('article', { class: 'card delivery' },
    h('div', { class: 'detail-head' }, h('div', {}, h('div', { class: 'muted small' }, `Order #${shortId(d.orderId)}`), h('h3', {}, `Delivery #${shortId(d.deliveryId)}`)), pill(d.state)),
    h('div', { class: 'route' },
      h('div', {}, h('div', { class: 'muted small' }, 'Pick up'), h('div', {}, `🏬 ${d.pickupZone}`)),
      h('div', { class: 'route-arrow' }, '→'),
      h('div', {}, h('div', { class: 'muted small' }, 'Deliver to'), h('div', {}, `📍 ${d.deliveryAddress.street}, ${d.deliveryAddress.postalCode} ${d.deliveryAddress.city}`))),
    h('div', { class: 'muted small' }, `Assigned ${when(d.assignedAt)}${d.startedAt ? ` · started ${when(d.startedAt)}` : ''}${d.endedAt ? ` · ended ${when(d.endedAt)}` : ''}`),
    d.failureReason ? h('div', { class: 'banner banner-danger' }, `Problem: ${d.failureReason}`) : null,
    h('div', { class: 'actions' },
      d.state === 'ASSIGNED' ? button('📦 Parcel picked up — start', () => deliveryAction(d, 'start'), 'primary') : null,
      d.state === 'IN_DELIVERY' ? button('✅ Delivered', () => deliveryAction(d, 'end'), 'primary') : null,
      d.state === 'IN_DELIVERY' ? button('Report a problem', () => deliveryAction(d, 'problem'), 'danger') : null)));
  return h('main', { class: 'layout' }, h('section', {},
    h('div', { class: 'section-head' }, h('h2', {}, 'My deliveries'), filter),
    cards.length ? h('div', { class: 'grid grid-wide' }, ...cards) : empty('🛵', 'No delivery', 'New deliveries are assigned to you automatically.')));
}

function adminTools(): HTMLElement {
  const host = location.host;
  const link = (href: string, icon: string, title: string, text: string) =>
    h('a', { class: 'tool', href, target: '_blank', rel: 'noopener noreferrer' }, h('span', { class: 'tool-icon' }, icon),
      h('div', {}, h('div', { class: 'tool-title' }, title), h('div', { class: 'muted small' }, text)));
  return h('div', { class: 'tools' },
    link(`https://grafana.${host}/`, '📊', 'Grafana', 'Dashboard and alerts'),
    link(`https://auth.${host}/admin/master/console/#/shop`, '🔐', 'Keycloak', 'Users and roles'));
}

function couriersView(): HTMLElement {
  const list = state.couriers?.items ?? [];
  return h('main', { class: 'layout' }, h('section', {},
    adminTools(),
    h('div', { class: 'section-head' }, h('h2', {}, 'Couriers'),
      h('span', { class: 'muted' }, `${list.filter((c) => c.status === 'FREE').length} free of ${list.length}`)),
    h('div', { class: 'grid' }, ...list.map((c) => h('article', { class: 'card courier' },
      h('span', { class: 'avatar large' }, c.name.split(' ').map((p) => p[0]).join('').slice(0, 2)),
      h('div', {}, h('h3', {}, c.name), h('div', { class: 'muted small' }, c.phone ?? '—')),
      pill(c.status))))));
}

const root = document.getElementById('app')!;

function render() {
  const view = state.view === 'catalog' ? catalogView()
    : state.view === 'orders' ? ordersView()
    : state.view === 'deliveries' ? deliveriesView()
    : couriersView();
  root.replaceChildren(header(), view, ...[toast()].filter((x): x is HTMLElement => !!x));
}

/* ------------------------------------------------------------------ start */

try {
  state.session = await initSession();
} catch (err) {
  showError(err);
}
state.view = TABS[role()][0][0];
await refresh();

// Tracking: order and delivery lists follow the workflow without reloading the page (freshness target 2 s).
setInterval(() => {
  if (document.visibilityState === 'visible' && !state.busy && (state.view === 'orders' || state.view === 'deliveries')) {
    void refresh();
  }
}, 3000);

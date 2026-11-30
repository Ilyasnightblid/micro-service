import { randomUUID } from 'node:crypto';
import { inTransaction, markProcessed, type Pool, type PoolClient } from '@shop/common/db';
import { AppError, isUniqueViolation } from '@shop/common/errors';
import type { Envelope } from '@shop/common/events';

export type VariantInput = { variantId: string; size: string; colour: string; stock: number };
export type ItemInput = { name: string; description?: string; category: string; priceCents: number; variants: VariantInput[] };
export type ItemPatch = { name?: string; priceCents?: number; stock?: { variantId: string; stock: number }[] };
export type ReservationLine = { variantId: string; quantity: number };

type ItemRow = { id: string; name: string; description: string | null; category: string; price_cents: number; currency: string };
type VariantRow = { variant_id: string; item_id: string; size: string; colour: string; stock: number };

/** Counter for the experiments (Prometheus in iteration 5): stock releases actually applied. */
export const counters = { releases: 0 };

type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

export function createCatalog(pool: Pool) {
  async function withVariants(items: ItemRow[], db: Pool | PoolClient = pool) {
    if (items.length === 0) return [];
    const { rows } = await db.query<VariantRow>(
      'SELECT variant_id, item_id, size, colour, stock FROM variants WHERE item_id = ANY($1::uuid[]) ORDER BY position',
      [items.map((i) => i.id)],
    );
    return items.map((i) => ({
      itemId: i.id,
      name: i.name,
      ...(i.description ? { description: i.description } : {}),
      category: i.category,
      priceCents: i.price_cents,
      currency: i.currency,
      variants: rows
        .filter((v) => v.item_id === i.id)
        .map((v) => ({ variantId: v.variant_id, size: v.size, colour: v.colour, stock: v.stock })),
    }));
  }

  async function getItem(itemId: string, db: Pool | PoolClient = pool) {
    const { rows } = await db.query<ItemRow>('SELECT * FROM items WHERE id = $1', [itemId]);
    if (!rows[0]) throw new AppError(404, 'NOT_FOUND', 'Item not found');
    return (await withVariants(rows, db))[0]!;
  }

  async function listItems(query: { category?: string; page: number; size: number }) {
    const params: unknown[] = [];
    let where = '';
    if (query.category) {
      params.push(query.category);
      where = 'WHERE category = $1';
    }
    const [items, count] = await Promise.all([
      pool.query<ItemRow>(
        `SELECT * FROM items ${where} ORDER BY created_at, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, query.size, query.page * query.size],
      ),
      pool.query<{ total: string }>(`SELECT count(*) AS total FROM items ${where}`, params),
    ]);
    return { items: await withVariants(items.rows), page: query.page, size: query.size, totalItems: Number(count.rows[0]!.total) };
  }

  async function createItem(input: ItemInput) {
    const ids = input.variants.map((v) => v.variantId);
    if (new Set(ids).size !== ids.length) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Duplicate variantId in the request', [{ field: 'variants', message: 'variantId must be unique' }]);
    }
    const itemId = randomUUID();
    try {
      return await inTransaction(pool, async (client) => {
        await client.query('INSERT INTO items (id, name, description, category, price_cents) VALUES ($1, $2, $3, $4, $5)', [
          itemId,
          input.name,
          input.description ?? null,
          input.category,
          input.priceCents,
        ]);
        for (const [i, v] of input.variants.entries()) {
          await client.query('INSERT INTO variants (variant_id, item_id, position, size, colour, stock) VALUES ($1, $2, $3, $4, $5, $6)', [
            v.variantId,
            itemId,
            i + 1,
            v.size,
            v.colour,
            v.stock,
          ]);
        }
        return getItem(itemId, client);
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError(409, 'SKU_EXISTS', 'A variantId already exists');
      throw err;
    }
  }

  async function updateItem(itemId: string, patch: ItemPatch) {
    return inTransaction(pool, async (client) => {
      const { rowCount } = await client.query(
        'UPDATE items SET name = COALESCE($2, name), price_cents = COALESCE($3, price_cents) WHERE id = $1',
        [itemId, patch.name ?? null, patch.priceCents ?? null],
      );
      if (rowCount === 0) throw new AppError(404, 'NOT_FOUND', 'Item not found');
      for (const [i, s] of (patch.stock ?? []).entries()) {
        const res = await client.query('UPDATE variants SET stock = $3 WHERE variant_id = $1 AND item_id = $2', [s.variantId, itemId, s.stock]);
        if (res.rowCount === 0) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Unknown variant for this item', [{ field: `stock[${i}].variantId`, message: 'not a variant of this item' }]);
        }
      }
      return getItem(itemId, client);
    });
  }

  async function reservationOf(orderId: string, db: Pool | PoolClient = pool) {
    const { rows } = await db.query<{ id: string; order_id: string; status: string; total_cents: number }>(
      'SELECT id, order_id, status, total_cents FROM reservations WHERE order_id = $1',
      [orderId],
    );
    const r = rows[0];
    if (!r) return undefined;
    const lines = await db.query<{ variantId: string; quantity: number; unitPriceCents: number }>(
      `SELECT variant_id AS "variantId", quantity, unit_price_cents AS "unitPriceCents"
         FROM reservation_lines WHERE reservation_id = $1 ORDER BY line_no`,
      [r.id],
    );
    return { reservationId: r.id, orderId: r.order_id, lines: lines.rows, totalCents: r.total_cents, status: r.status };
  }

  /**
   * Reserve every line or nothing (one transaction). Each line is a conditional decrement
   * `stock = stock - q WHERE stock >= q`, so the stock never becomes negative (I4) even with concurrent orders.
   * Idempotent by orderId: returns { created: false } with the existing reservation.
   */
  async function reserve(orderId: string, lines: ReservationLine[]) {
    const existing = await reservationOf(orderId);
    if (existing) return { created: false, reservation: existing };
    try {
      const reservation = await inTransaction(pool, async (client) => {
        // Same lock order in every transaction (sorted variants) to avoid deadlocks between concurrent reservations.
        const totals = new Map<string, number>();
        for (const l of lines) totals.set(l.variantId, (totals.get(l.variantId) ?? 0) + l.quantity);
        const prices = new Map<string, number>();
        for (const variantId of [...totals.keys()].sort()) {
          const q = totals.get(variantId)!;
          const { rows } = await client.query<{ price_cents: number }>(
            `UPDATE variants v SET stock = v.stock - $2 FROM items i
              WHERE v.variant_id = $1 AND v.item_id = i.id AND v.stock >= $2
              RETURNING i.price_cents`,
            [variantId, q],
          );
          if (!rows[0]) {
            const { rows: found } = await client.query<{ stock: number }>('SELECT stock FROM variants WHERE variant_id = $1', [variantId]);
            if (!found[0]) {
              throw new AppError(400, 'VALIDATION_ERROR', `Unknown variant ${variantId}`, [{ field: 'lines', message: `unknown variantId ${variantId}` }]);
            }
            throw new AppError(409, 'OUT_OF_STOCK', `${variantId}: ${found[0].stock} left`);
          }
          prices.set(variantId, rows[0].price_cents);
        }
        const total = lines.reduce((s, l) => s + l.quantity * prices.get(l.variantId)!, 0);
        const id = randomUUID();
        await client.query("INSERT INTO reservations (id, order_id, status, total_cents) VALUES ($1, $2, 'RESERVED', $3)", [id, orderId, total]);
        for (const [i, l] of lines.entries()) {
          await client.query(
            'INSERT INTO reservation_lines (reservation_id, line_no, variant_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4, $5)',
            [id, i + 1, l.variantId, l.quantity, prices.get(l.variantId)],
          );
        }
        return reservationOf(orderId, client);
      });
      return { created: true, reservation: reservation! };
    } catch (err) {
      // A concurrent call for the same orderId won: everything above was rolled back, return its reservation.
      if (isUniqueViolation(err)) {
        const winner = await reservationOf(orderId);
        if (winner) return { created: false, reservation: winner };
      }
      throw err;
    }
  }

  /**
   * OrderCancelled: release the reserved stock exactly once. The conditional status update is the guard: only the
   * transaction that switches RESERVED -> RELEASED adds the quantities back (I4).
   */
  async function onOrderCancelled(event: Envelope, log: Log) {
    await inTransaction(pool, async (client) => {
      if (!(await markProcessed(client, event.eventId))) {
        log.info({ eventId: event.eventId }, 'duplicate event ignored');
        return;
      }
      const { rows } = await client.query<{ id: string }>(
        "UPDATE reservations SET status = 'RELEASED', released_at = now() WHERE order_id = $1 AND status = 'RESERVED' RETURNING id",
        [event.orderId],
      );
      if (!rows[0]) {
        log.info({ orderId: event.orderId, correlationId: event.correlationId }, 'nothing to release (unknown order or already released)');
        return;
      }
      await client.query(
        `UPDATE variants v SET stock = v.stock + l.quantity
           FROM (SELECT variant_id, sum(quantity) AS quantity FROM reservation_lines WHERE reservation_id = $1 GROUP BY variant_id) l
          WHERE v.variant_id = l.variant_id`,
        [rows[0].id],
      );
      counters.releases++;
      log.info({ orderId: event.orderId, correlationId: event.correlationId }, 'stock released');
    });
  }

  return { listItems, getItem, createItem, updateItem, reserve, onOrderCancelled };
}

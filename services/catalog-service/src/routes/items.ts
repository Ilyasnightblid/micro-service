/**
 * Catalog routes (api/openapi/catalog.yaml).
 * GET /api/v1/items and GET /api/v1/items/:itemId are public (no token needed).
 * POST /api/v1/items and PATCH /api/v1/items/:itemId are for the admin (store manager).
 */

import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { allowRoles, callerOf, errorBody } from '@shop/common';

const CATEGORIES = ['TSHIRT', 'SHIRT', 'TROUSERS', 'DRESS', 'JACKET', 'SHOES', 'ACCESSORY'] as const;
const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', 'ONE_SIZE'] as const;

const itemIdParams = {
  type: 'object',
  required: ['itemId'],
  properties: { itemId: { type: 'string', format: 'uuid' } },
} as const;

const listQuery = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: CATEGORIES },
    page: { type: 'integer', minimum: 0, default: 0 },
    size: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  },
} as const;

const variantSchema = {
  type: 'object',
  required: ['variantId', 'size', 'colour', 'stock'],
  additionalProperties: false,
  properties: {
    variantId: { type: 'string', pattern: '^[A-Z0-9-]{3,40}$' },
    size: { type: 'string', enum: SIZES },
    colour: { type: 'string', minLength: 2, maxLength: 30 },
    stock: { type: 'integer', minimum: 0 },
  },
} as const;

const itemInput = {
  type: 'object',
  required: ['name', 'category', 'priceCents', 'variants'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 2, maxLength: 120 },
    description: { type: 'string', maxLength: 1000 },
    category: { type: 'string', enum: CATEGORIES },
    priceCents: { type: 'integer', minimum: 0 },
    variants: { type: 'array', minItems: 1, maxItems: 50, items: variantSchema },
  },
} as const;

const itemPatch = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: { type: 'string', minLength: 2, maxLength: 120 },
    priceCents: { type: 'integer', minimum: 0 },
    stock: {
      type: 'array',
      items: {
        type: 'object',
        required: ['variantId', 'stock'],
        additionalProperties: false,
        properties: { variantId: { type: 'string' }, stock: { type: 'integer', minimum: 0 } },
      },
    },
  },
} as const;

interface ItemRow {
  id: string;
  name: string;
  description: string | null;
  category: string;
  price_cents: number;
  currency: string;
}

interface VariantRow {
  item_id: string;
  variant_id: string;
  size: string;
  colour: string;
  stock: number;
}

interface VariantInput {
  variantId: string;
  size: string;
  colour: string;
  stock: number;
}

/** Load items with their variants, in the order of `rows`. */
async function withVariants(db: pg.Pool | pg.PoolClient, rows: ItemRow[]) {
  const ids = rows.map((r) => r.id);
  const { rows: variants } = ids.length === 0 ? { rows: [] as VariantRow[] } : await db.query<VariantRow>(
    'SELECT item_id, variant_id, size, colour, stock FROM variants WHERE item_id = ANY($1::uuid[]) ORDER BY variant_id',
    [ids],
  );
  return rows.map((i) => ({
    itemId: i.id,
    name: i.name,
    ...(i.description ? { description: i.description } : {}),
    category: i.category,
    priceCents: i.price_cents,
    currency: i.currency,
    variants: variants
      .filter((v) => v.item_id === i.id)
      .map((v) => ({ variantId: v.variant_id, size: v.size, colour: v.colour, stock: v.stock })),
  }));
}

async function loadItem(db: pg.Pool | pg.PoolClient, itemId: string) {
  const { rows } = await db.query<ItemRow>(
    'SELECT id, name, description, category, price_cents, currency FROM items WHERE id = $1',
    [itemId],
  );
  return (await withVariants(db, rows))[0] ?? null;
}

export async function itemRoutes(app: FastifyInstance, opts: { pool: pg.Pool }): Promise<void> {
  const { pool } = opts;

  /* GET /api/v1/items — public */
  app.get<{ Querystring: { category?: string; page: number; size: number } }>(
    '/api/v1/items',
    { schema: { querystring: listQuery } },
    async (req) => {
      const { page, size } = req.query;
      const category = req.query.category ?? null;
      const { rows } = await pool.query<ItemRow>(
        `SELECT id, name, description, category, price_cents, currency FROM items
          WHERE ($1::text IS NULL OR category = $1)
          ORDER BY name, id LIMIT $2 OFFSET $3`,
        [category, size, page * size],
      );
      const { rows: [{ count }] } = await pool.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM items WHERE ($1::text IS NULL OR category = $1)',
        [category],
      );
      return { items: await withVariants(pool, rows), page, size, totalItems: Number(count) };
    },
  );

  /* GET /api/v1/items/:itemId — public */
  app.get<{ Params: { itemId: string } }>(
    '/api/v1/items/:itemId',
    { schema: { params: itemIdParams } },
    async (req, reply) => {
      const item = await loadItem(pool, req.params.itemId);
      if (!item) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Item not found', req.id));
        return;
      }
      return item;
    },
  );

  /* POST /api/v1/items — admin: create an item with its variants */
  app.post<{ Body: { name: string; description?: string; category: string; priceCents: number; variants: VariantInput[] } }>(
    '/api/v1/items',
    { preValidation: allowRoles(['admin']), schema: { body: itemInput } },
    async (req, reply) => {
      const { name, description, category, priceCents, variants } = req.body;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: [{ id }] } = await client.query<{ id: string }>(
          'INSERT INTO items (name, description, category, price_cents) VALUES ($1, $2, $3, $4) RETURNING id',
          [name, description ?? null, category, priceCents],
        );
        for (const v of variants) {
          await client.query(
            'INSERT INTO variants (variant_id, item_id, size, colour, stock) VALUES ($1, $2, $3, $4, $5)',
            [v.variantId, id, v.size, v.colour, v.stock],
          );
        }
        const item = await loadItem(client, id);
        await client.query('COMMIT');
        reply.code(201).header('location', `/api/v1/items/${id}`);
        return item;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        if ((err as { code?: string }).code === '23505') {
          reply.code(409).send(errorBody('SKU_EXISTS', 'A variantId is already used', req.id));
          return;
        }
        throw err;
      } finally {
        client.release();
      }
    },
  );

  /* PATCH /api/v1/items/:itemId — admin: name, price, stock of existing variants (only the fields sent) */
  app.patch<{ Params: { itemId: string }; Body: { name?: string; priceCents?: number; stock?: { variantId: string; stock: number }[] } }>(
    '/api/v1/items/:itemId',
    { preValidation: allowRoles(['admin']), schema: { params: itemIdParams, body: itemPatch } },
    async (req, reply) => {
      const { itemId } = req.params;
      const { name, priceCents, stock } = req.body;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rowCount } = await client.query(
          `UPDATE items SET name = COALESCE($2, name), price_cents = COALESCE($3, price_cents) WHERE id = $1`,
          [itemId, name ?? null, priceCents ?? null],
        );
        if (rowCount === 0) {
          await client.query('ROLLBACK');
          reply.code(404).send(errorBody('NOT_FOUND', 'Item not found', req.id));
          return;
        }
        for (const [index, s] of (stock ?? []).entries()) {
          const { rowCount: updated } = await client.query(
            'UPDATE variants SET stock = $3 WHERE variant_id = $1 AND item_id = $2',
            [s.variantId, itemId, s.stock],
          );
          if (updated === 0) {
            await client.query('ROLLBACK');
            reply.code(400).send(errorBody('VALIDATION_ERROR', 'Invalid request', req.id,
              [{ field: `stock.${index}.variantId`, message: 'not a variant of this item' }]));
            return;
          }
        }
        const item = await loadItem(client, itemId);
        await client.query('COMMIT');
        return item;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  );
}

/**
 * Public catalog routes: browse items and variants.
 * No authentication required (public reads per openapi/catalog.yaml).
 */

import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { errorBody } from '../errors.js';

interface ItemRow {
  id: string;
  name: string;
  description: string | null;
  category: string;
  price_cents: number;
  currency: string;
}

interface VariantRow {
  variant_id: string;
  size: string;
  colour: string;
  stock: number;
}

export async function itemRoutes(
  app: FastifyInstance,
  opts: { pool: pg.Pool },
): Promise<void> {
  const { pool } = opts;

  // GET /api/v1/items
  app.get<{ Querystring: { category?: string; page?: string; size?: string } }>(
    '/api/v1/items',
    async (req) => {
      const page = Math.max(0, Number(req.query.page ?? 0));
      const size = Math.min(100, Math.max(1, Number(req.query.size ?? 20)));
      const category = req.query.category ?? null;
      const offset = page * size;

      const { rows: items } = await pool.query<ItemRow>(
        `SELECT id, name, description, category, price_cents, currency
           FROM items
          WHERE ($1::text IS NULL OR category = $1)
          ORDER BY name
          LIMIT $2 OFFSET $3`,
        [category, size, offset],
      );

      const { rows: [{ count }] } = await pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM items WHERE ($1::text IS NULL OR category = $1)`,
        [category],
      );

      // Load variants for each item.
      const itemIds = items.map((i) => i.id);
      let variantsByItem = new Map<string, VariantRow[]>();
      if (itemIds.length > 0) {
        const { rows: variants } = await pool.query<VariantRow & { item_id: string }>(
          `SELECT variant_id, item_id, size, colour, stock
             FROM variants WHERE item_id = ANY($1)`,
          [itemIds],
        );
        for (const v of variants) {
          const list = variantsByItem.get(v.item_id) ?? [];
          list.push(v);
          variantsByItem.set(v.item_id, list);
        }
      }

      return {
        items: items.map((i) => ({
          itemId: i.id,
          name: i.name,
          description: i.description,
          category: i.category,
          priceCents: i.price_cents,
          currency: i.currency,
          variants: (variantsByItem.get(i.id) ?? []).map((v) => ({
            variantId: v.variant_id,
            size: v.size,
            colour: v.colour,
            stock: v.stock,
          })),
        })),
        page,
        size,
        totalItems: Number(count),
      };
    },
  );

  // GET /api/v1/items/:itemId
  app.get<{ Params: { itemId: string } }>(
    '/api/v1/items/:itemId',
    async (req, reply) => {
      const { rows: [item] } = await pool.query<ItemRow>(
        'SELECT id, name, description, category, price_cents, currency FROM items WHERE id = $1',
        [req.params.itemId],
      );
      if (!item) {
        reply.code(404).send(errorBody('NOT_FOUND', 'Item not found', req.id));
        return;
      }

      const { rows: variants } = await pool.query<VariantRow>(
        'SELECT variant_id, size, colour, stock FROM variants WHERE item_id = $1',
        [item.id],
      );

      return {
        itemId: item.id,
        name: item.name,
        description: item.description,
        category: item.category,
        priceCents: item.price_cents,
        currency: item.currency,
        variants: variants.map((v) => ({
          variantId: v.variant_id,
          size: v.size,
          colour: v.colour,
          stock: v.stock,
        })),
      };
    },
  );
}

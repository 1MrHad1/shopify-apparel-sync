/** All SQL lives here. Everything is an upsert, so replays and re-syncs are harmless. */
import type { Queryable } from './db/index.js';

export interface VariantRow {
  id: string;
  productId: string;
  sku: string | null;
  title: string;
  size: string | null;
  colour: string | null;
  price: string;
  inventoryItemId: string | null;
}

const optionValue = (options: { name: string; value: string }[], names: string[]) =>
  options.find((o) => names.includes(o.name.toLowerCase()))?.value ?? null;

/** Apparel options are usually "Size" and "Color"/"Colour". */
export const sizeOf = (o: { name: string; value: string }[]) => optionValue(o, ['size']);
export const colourOf = (o: { name: string; value: string }[]) => optionValue(o, ['color', 'colour']);

export function repo(q: Queryable) {
  return {
    async upsertProduct(p: { id: string; handle: string; title: string; productType: string | null; status: string; updatedAt: string }) {
      await q.query(
        `INSERT INTO products (id, handle, title, product_type, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET handle = EXCLUDED.handle, title = EXCLUDED.title,
           product_type = EXCLUDED.product_type, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at
         WHERE products.updated_at <= EXCLUDED.updated_at`,
        [p.id, p.handle, p.title, p.productType, p.status.toLowerCase(), p.updatedAt],
      );
    },

    async upsertVariant(v: VariantRow) {
      await q.query(
        `INSERT INTO variants (id, product_id, sku, title, size, colour, price, inventory_item_id, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
         ON CONFLICT (id) DO UPDATE SET sku = EXCLUDED.sku, title = EXCLUDED.title, size = EXCLUDED.size,
           colour = EXCLUDED.colour, price = EXCLUDED.price, inventory_item_id = EXCLUDED.inventory_item_id, updated_at = now()`,
        [v.id, v.productId, v.sku || null, v.title, v.size, v.colour, v.price, v.inventoryItemId],
      );
    },

    /** Removes variants that no longer exist on the product (e.g. a deleted size). */
    async pruneVariants(productId: string, keepIds: string[]) {
      await q.query(`DELETE FROM variants WHERE product_id = $1 AND NOT (id = ANY($2::text[]))`, [productId, keepIds]);
    },

    /** Only moves forward in time, so an out-of-order webhook can't overwrite newer stock. */
    async upsertLevel(l: { inventoryItemId: string; locationId: string; available: number; onHand?: number | null; updatedAt: string }) {
      const rows = await q.query<{ changed: boolean }>(
        `INSERT INTO inventory_levels (inventory_item_id, location_id, available, on_hand, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (inventory_item_id, location_id) DO UPDATE SET available = EXCLUDED.available,
           on_hand = COALESCE(EXCLUDED.on_hand, inventory_levels.on_hand), updated_at = EXCLUDED.updated_at
         WHERE inventory_levels.updated_at <= EXCLUDED.updated_at
         RETURNING true AS changed`,
        [l.inventoryItemId, l.locationId, l.available, l.onHand ?? null, l.updatedAt],
      );
      return rows.length > 0;
    },

    async recordOrder(o: { id: string; name: string; createdAt: string; financialStatus: string | null; currency: string; total: string; raw: unknown; lines: { lineId: string; variantId: string | null; sku: string | null; quantity: number; price: string }[] }) {
      await q.query(
        `INSERT INTO orders (id, name, created_at, financial_status, currency, total, raw)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET financial_status = EXCLUDED.financial_status, total = EXCLUDED.total, raw = EXCLUDED.raw`,
        [o.id, o.name, o.createdAt, o.financialStatus, o.currency, o.total, JSON.stringify(o.raw)],
      );
      for (const l of o.lines) {
        await q.query(
          `INSERT INTO order_lines (order_id, line_id, variant_id, sku, quantity, price) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (order_id, line_id) DO UPDATE SET quantity = EXCLUDED.quantity, price = EXCLUDED.price`,
          [o.id, l.lineId, l.variantId, l.sku, l.quantity, l.price],
        );
      }
    },

    /** Returns false if this delivery id was already processed (a duplicate). */
    async claimDelivery(webhookId: string, topic: string) {
      const rows = await q.query(
        `INSERT INTO webhook_deliveries (webhook_id, topic) VALUES ($1, $2)
         ON CONFLICT (webhook_id) DO UPDATE SET error = NULL
         WHERE webhook_deliveries.processed_at IS NULL
         RETURNING webhook_id`,
        [webhookId, topic],
      );
      return rows.length > 0;
    },

    async finishDelivery(webhookId: string, error?: string) {
      await q.query(`UPDATE webhook_deliveries SET processed_at = CASE WHEN $2::text IS NULL THEN now() END, error = $2 WHERE webhook_id = $1`, [webhookId, error ?? null]);
    },

    /**
     * A delivery nobody could apply. Written after the queue has exhausted every attempt.
     * Since this service now acknowledges Shopify immediately, Shopify will not redeliver,
     * so this table is the only remaining record that the event existed.
     */
    async deadLetter(d: { webhookId: string; topic: string; payload: unknown; eventAt: string | null; error: string; attempts: number }) {
      await q.query(
        `INSERT INTO webhook_dead_letters (webhook_id, topic, payload, event_at, error, attempts)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
        [d.webhookId, d.topic, JSON.stringify(d.payload ?? null), d.eventAt, d.error.slice(0, 2000), d.attempts],
      );
    },

    async deadLetters(limit = 50, includeReplayed = false) {
      return q.query<{ id: string; webhook_id: string; topic: string; payload: unknown; event_at: string | null; error: string; attempts: number; created_at: string; replayed_at: string | null }>(
        `SELECT id, webhook_id, topic, payload, event_at, error, attempts, created_at, replayed_at
           FROM webhook_dead_letters
          WHERE ($2::boolean OR replayed_at IS NULL)
          ORDER BY created_at DESC
          LIMIT $1`,
        [limit, includeReplayed],
      );
    },

    /** Claims one dead letter for replay. Returns undefined if it is gone or already replayed. */
    async claimDeadLetter(id: string) {
      const rows = await q.query<{ webhook_id: string; topic: string; payload: unknown; event_at: string | null }>(
        `UPDATE webhook_dead_letters SET replayed_at = now()
          WHERE id = $1 AND replayed_at IS NULL
      RETURNING webhook_id, topic, payload, event_at`,
        [id],
      );
      return rows[0];
    },

    /** Lets a replayed delivery be processed again by clearing the dedupe row's terminal state. */
    async reopenDelivery(webhookId: string) {
      await q.query(`UPDATE webhook_deliveries SET processed_at = NULL, error = NULL WHERE webhook_id = $1`, [webhookId]);
    },

    async ledger(e: { sku: string; locationId: string; before: number | null; after: number; source: 'warehouse' | 'webhook' | 'manual'; status: 'applied' | 'held' | 'failed' | 'observed'; reference?: string }) {
      await q.query(
        `INSERT INTO inventory_ledger (sku, location_id, before_qty, after_qty, source, status, reference) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [e.sku, e.locationId, e.before, e.after, e.source, e.status, e.reference ?? null],
      );
    },

    async skuForInventoryItem(inventoryItemId: string) {
      const rows = await q.query<{ sku: string | null }>(`SELECT sku FROM variants WHERE inventory_item_id = $1`, [inventoryItemId]);
      return rows[0]?.sku ?? null;
    },

    /** Current Shopify stock per SKU at one location, as last synced. */
    async stockBySku(locationId: string) {
      const rows = await q.query<{ sku: string; inventory_item_id: string; available: number }>(
        `SELECT v.sku, v.inventory_item_id, l.available
           FROM variants v JOIN inventory_levels l ON l.inventory_item_id = v.inventory_item_id
          WHERE l.location_id = $1 AND v.sku IS NOT NULL`,
        [locationId],
      );
      return new Map(rows.map((r) => [r.sku, { inventoryItemId: r.inventory_item_id, available: Number(r.available) }]));
    },

    async lowStock(threshold: number, locationId?: string) {
      return q.query<{ sku: string; product: string; size: string | null; colour: string | null; available: number; location_id: string; sold_30d: number }>(
        `SELECT v.sku, p.title AS product, v.size, v.colour, l.available, l.location_id,
                COALESCE((SELECT sum(ol.quantity) FROM order_lines ol JOIN orders o ON o.id = ol.order_id
                           WHERE ol.sku = v.sku AND o.created_at > now() - interval '30 days'), 0)::int AS sold_30d
           FROM variants v
           JOIN products p ON p.id = v.product_id
           JOIN inventory_levels l ON l.inventory_item_id = v.inventory_item_id
          WHERE l.available <= $1 AND ($2::text IS NULL OR l.location_id = $2) AND p.status = 'active'
          ORDER BY l.available ASC, sold_30d DESC, v.sku`,
        [threshold, locationId ?? null],
      );
    },

    async recentOrders(limit: number) {
      return q.query(
        `SELECT o.id, o.name, o.created_at, o.financial_status, o.currency, o.total,
                COALESCE(json_agg(json_build_object('sku', ol.sku, 'quantity', ol.quantity, 'price', ol.price) ORDER BY ol.line_id)
                         FILTER (WHERE ol.line_id IS NOT NULL), '[]') AS lines
           FROM orders o LEFT JOIN order_lines ol ON ol.order_id = o.id
          GROUP BY o.id ORDER BY o.created_at DESC LIMIT $1`,
        [limit],
      );
    },

    async startRun(kind: string) {
      const [row] = await q.query<{ id: string }>(`INSERT INTO sync_runs (kind) VALUES ($1) RETURNING id`, [kind]);
      return row!.id;
    },

    async finishRun(id: string, status: 'ok' | 'failed', stats: unknown) {
      await q.query(`UPDATE sync_runs SET finished_at = now(), status = $2, stats = $3 WHERE id = $1`, [id, status, JSON.stringify(stats)]);
    },
  };
}

export type Repo = ReturnType<typeof repo>;

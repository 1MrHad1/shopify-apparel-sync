/**
 * Topic handlers. Each one is an idempotent upsert, so a duplicate or replayed delivery
 * converges to the same state.
 */
import type { Queryable } from '../db/index.js';
import { gid } from '../shopify/admin.js';
import type { InventoryLevelWebhook, OrderWebhook, ProductWebhook } from '../shopify/webhooks.js';
import { repo } from '../repo.js';

type Handler = (q: Queryable, payload: unknown) => Promise<void>;

async function onOrder(q: Queryable, payload: unknown) {
  const o = payload as OrderWebhook;
  await repo(q).recordOrder({
    id: gid('Order', o.id),
    name: o.name,
    createdAt: o.created_at,
    financialStatus: o.financial_status,
    currency: o.currency,
    total: o.total_price,
    raw: o,
    lines: o.line_items.map((l) => ({
      lineId: String(l.id),
      variantId: l.variant_id ? gid('ProductVariant', l.variant_id) : null,
      sku: l.sku || null,
      quantity: l.quantity,
      price: l.price,
    })),
  });
}

async function onInventoryLevel(q: Queryable, payload: unknown) {
  const l = payload as InventoryLevelWebhook;
  if (l.available === null) return; // untracked item
  const r = repo(q);
  const inventoryItemId = gid('InventoryItem', l.inventory_item_id);
  const locationId = gid('Location', l.location_id);
  const changed = await r.upsertLevel({ inventoryItemId, locationId, available: l.available, updatedAt: l.updated_at });
  const sku = await r.skuForInventoryItem(inventoryItemId);
  if (changed && sku) await r.ledger({ sku, locationId, before: null, after: l.available, source: 'webhook', status: 'observed' });
}

async function onProduct(q: Queryable, payload: unknown) {
  const p = payload as ProductWebhook;
  const r = repo(q);
  const productId = gid('Product', p.id);
  await r.upsertProduct({ id: productId, handle: p.handle, title: p.title, productType: p.product_type, status: p.status, updatedAt: p.updated_at });
  // REST payloads carry option values positionally (option1..3); map them by option name
  const optionAt = (v: ProductWebhook['variants'][number], pos: number) => [v.option1, v.option2, v.option3][pos - 1] ?? null;
  const pos = (names: string[]) => p.options.find((o) => names.includes(o.name.toLowerCase()))?.position;
  const sizePos = pos(['size']);
  const colourPos = pos(['color', 'colour']);
  for (const v of p.variants) {
    await r.upsertVariant({
      id: gid('ProductVariant', v.id),
      productId,
      sku: v.sku,
      title: v.title,
      size: sizePos ? optionAt(v, sizePos) : null,
      colour: colourPos ? optionAt(v, colourPos) : null,
      price: v.price,
      inventoryItemId: gid('InventoryItem', v.inventory_item_id),
    });
  }
  await r.pruneVariants(productId, p.variants.map((v) => gid('ProductVariant', v.id)));
}

async function onProductDelete(q: Queryable, payload: unknown) {
  await q.query('DELETE FROM products WHERE id = $1', [gid('Product', (payload as { id: number }).id)]);
}

export const HANDLERS: Record<string, Handler> = {
  'orders/create': onOrder,
  'orders/updated': onOrder,
  'inventory_levels/update': onInventoryLevel,
  'products/create': onProduct,
  'products/update': onProduct,
  'products/delete': onProductDelete,
};

export const TOPICS = Object.keys(HANDLERS);

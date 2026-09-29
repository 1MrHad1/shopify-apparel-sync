/**
 * Warehouse → Shopify stock reconciliation.
 *
 * The warehouse is the source of truth for physical stock. For each SKU we compare its
 * sellable quantity with Shopify's `available` and push the difference with
 * inventorySetQuantities, using:
 *   - compare-and-swap (`changeFromQuantity`): if a sale changed stock since we read it,
 *     Shopify rejects the write instead of overwriting the sale. We re-read and retry once.
 *   - an idempotency key per (run, sku, from→to), so a retried request is never applied twice
 *   - a safety cap: a jump larger than RECONCILE_MAX_DELTA is held for a human to review
 *     (usually a mis-keyed stock count), not pushed live
 * Every decision goes to inventory_ledger.
 */
import { createHash } from 'node:crypto';
import type { AdminClient } from '../shopify/admin.js';
import { ShopifyUserErrors } from '../shopify/admin.js';
import { ITEM_AVAILABLE, SET_AVAILABLE } from '../shopify/queries.js';
import type { WarehouseClient } from '../warehouse/client.js';
import type { Db } from '../db/index.js';
import { repo } from '../repo.js';

export interface PlanItem {
  sku: string;
  inventoryItemId: string;
  from: number;
  to: number;
}

export interface Plan {
  apply: PlanItem[];
  held: PlanItem[];
  inSync: number;
  /** In Shopify but the warehouse doesn't know it: left untouched and reported */
  missingInWarehouse: string[];
}

/** Pure decision logic; unit-tested without Shopify or a database. */
export function planAdjustments(
  shopify: Map<string, { inventoryItemId: string; available: number }>,
  warehouse: Map<string, number>,
  maxDelta: number,
): Plan {
  const plan: Plan = { apply: [], held: [], inSync: 0, missingInWarehouse: [] };
  for (const [sku, s] of [...shopify].sort(([a], [b]) => a.localeCompare(b))) {
    const target = warehouse.get(sku);
    if (target === undefined) {
      plan.missingInWarehouse.push(sku);
      continue;
    }
    if (target === s.available) {
      plan.inSync++;
      continue;
    }
    const item = { sku, inventoryItemId: s.inventoryItemId, from: s.available, to: target };
    (Math.abs(target - s.available) > maxDelta ? plan.held : plan.apply).push(item);
  }
  return plan;
}

const idempotencyKey = (runId: string, i: PlanItem) =>
  createHash('sha256').update(`${runId}:${i.sku}:${i.from}:${i.to}`).digest('hex').slice(0, 32);

interface Deps {
  admin: AdminClient;
  warehouse: WarehouseClient;
  db: Db;
  locationId: string;
  maxDelta: number;
  dryRun?: boolean;
}

export async function reconcile({ admin, warehouse, db, locationId, maxDelta, dryRun = false }: Deps) {
  const r = repo(db);
  const runId = await r.startRun(dryRun ? 'reconcile:dry-run' : 'reconcile');
  try {
    const shopify = await r.stockBySku(locationId);
    const lines = await warehouse.getStock([...shopify.keys()]);
    const plan = planAdjustments(shopify, new Map(lines.map((l) => [l.sku, l.sellable])), maxDelta);

    const result = { applied: 0, retried: 0, failed: [] as { sku: string; error: string }[] };
    for (const item of plan.held) {
      await r.ledger({ sku: item.sku, locationId, before: item.from, after: item.to, source: 'warehouse', status: 'held', reference: `run:${runId} delta>${maxDelta}` });
    }
    if (!dryRun) {
      for (const item of plan.apply) {
        try {
          const retried = await pushOne(admin, locationId, runId, item);
          result.applied++;
          if (retried) result.retried++;
          await r.upsertLevel({ inventoryItemId: item.inventoryItemId, locationId, available: item.to, updatedAt: new Date().toISOString() });
          await r.ledger({ sku: item.sku, locationId, before: item.from, after: item.to, source: 'warehouse', status: 'applied', reference: `run:${runId}` });
        } catch (err) {
          const error = (err as Error).message;
          result.failed.push({ sku: item.sku, error });
          await r.ledger({ sku: item.sku, locationId, before: item.from, after: item.to, source: 'warehouse', status: 'failed', reference: `run:${runId} ${error}`.slice(0, 500) });
        }
      }
    }

    const stats = {
      protocol: warehouse.protocol,
      dryRun,
      checked: shopify.size,
      inSync: plan.inSync,
      toApply: plan.apply.length,
      held: plan.held.map((h) => ({ sku: h.sku, from: h.from, to: h.to })),
      missingInWarehouse: plan.missingInWarehouse,
      ...result,
    };
    await r.finishRun(runId, result.failed.length ? 'failed' : 'ok', stats);
    return { runId, ...stats, plan: dryRun ? plan.apply : undefined };
  } catch (err) {
    await r.finishRun(runId, 'failed', { error: (err as Error).message });
    throw err;
  }
}

/** Returns true if it had to retry after a stale compare-and-swap. */
async function pushOne(admin: AdminClient, locationId: string, runId: string, item: PlanItem): Promise<boolean> {
  const send = (from: number, key: string) =>
    admin.mutate<{ inventorySetQuantities: { userErrors: { code: string; message: string }[] } }>(
      SET_AVAILABLE,
      {
        idempotencyKey: key,
        input: {
          name: 'available',
          reason: 'correction',
          referenceDocumentUri: `threadline://warehouse/reconcile/${runId}`,
          quantities: [{ inventoryItemId: item.inventoryItemId, locationId, quantity: item.to, changeFromQuantity: from }],
        },
      },
      'inventorySetQuantities',
    );

  try {
    await send(item.from, idempotencyKey(runId, item));
    return false;
  } catch (err) {
    if (!(err instanceof ShopifyUserErrors) || !err.userErrors.some((e) => e.code === 'CHANGE_FROM_QUANTITY_STALE')) throw err;
    // Stock moved (a sale or a manual edit) since our last sync: read it and try once more
    const data = await admin.request<{ inventoryItem: { inventoryLevel: { quantities: { name: string; quantity: number }[] } | null } | null }>(
      ITEM_AVAILABLE,
      { inventoryItemId: item.inventoryItemId, locationId },
    );
    const fresh = data.inventoryItem?.inventoryLevel?.quantities.find((q) => q.name === 'available')?.quantity;
    if (fresh === undefined) throw new Error(`${item.sku} is not stocked at ${locationId}`);
    if (fresh === item.to) return true;
    await send(fresh, idempotencyKey(runId, { ...item, from: fresh }));
    return true;
  }
}

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb, type Db } from '../src/db/index.js';
import { adminClient } from '../src/shopify/admin.js';
import { pullCatalogue, pullInventory } from '../src/sync/catalogue.js';
import { planAdjustments, reconcile } from '../src/sync/reconcile.js';
import { buildMockWarehouse, type StockTable } from '../src/mock/warehouse-server.js';
import { soapWarehouse } from '../src/warehouse/client.js';
import { buildServer } from '../src/server.js';
import { memoryQueue } from '../src/queue/memory.js';
import { fakeShopify, LOCATION } from './fake-shopify.js';

describe('planAdjustments', () => {
  const shopify = new Map([
    ['A', { inventoryItemId: 'i/A', available: 5 }],
    ['B', { inventoryItemId: 'i/B', available: 5 }],
    ['C', { inventoryItemId: 'i/C', available: 5 }],
    ['D', { inventoryItemId: 'i/D', available: 5 }],
  ]);
  const plan = planAdjustments(shopify, new Map([['A', 5], ['B', 8], ['C', 500]]), 50);

  it('leaves matching SKUs alone', () => expect(plan.inSync).toBe(1));
  it('applies ordinary differences', () => expect(plan.apply).toEqual([{ sku: 'B', inventoryItemId: 'i/B', from: 5, to: 8 }]));
  it('holds suspicious jumps for review', () => expect(plan.held.map((h) => h.sku)).toEqual(['C']));
  it('reports SKUs the warehouse does not know', () => expect(plan.missingInWarehouse).toEqual(['D']));
});

describe('catalogue sync + reconciliation (fake Shopify, mock SOAP warehouse, Postgres)', () => {
  let db: Db;
  let shop: ReturnType<typeof fakeShopify>;
  let admin: ReturnType<typeof adminClient>;
  const stock: StockTable = new Map();
  const wh = buildMockWarehouse(stock, 'wh-key');
  let whUrl = '';

  beforeAll(async () => {
    whUrl = await wh.listen({ port: 0, host: '127.0.0.1' });
  });
  afterAll(() => wh.close());

  beforeEach(async () => {
    db = await memoryDb();
    shop = fakeShopify({ initialStock: () => 10 });
    admin = adminClient({ shop: 'threadline-dev', apiVersion: '2026-07', tokens: { getToken: async () => 't', invalidate() {} }, fetch: shop.fetch, sleep: async () => {} });
    stock.clear();
  });

  const warehouse = () => soapWarehouse({ baseUrl: whUrl, apiKey: 'wh-key' });

  it('pulls every product, variant (with size and colour) and stock level', async () => {
    expect(await pullCatalogue(admin, db)).toEqual({ products: 3, variants: 30 });
    expect(await pullInventory(admin, db, LOCATION)).toEqual({ levels: 30 });
    const [v] = await db.query(`SELECT size, colour, price::text AS price FROM variants WHERE sku = 'TL-CHN-NVY-32'`);
    expect(v).toEqual({ size: '32', colour: 'Navy', price: '1899.00' });
    // Re-running is a no-op, not a duplicate
    await pullCatalogue(admin, db);
    expect((await db.query('SELECT count(*)::int AS n FROM variants'))[0]).toEqual({ n: 30 });
  });

  it('pushes warehouse stock to Shopify, holds big jumps, and ledgers every decision', async () => {
    await pullCatalogue(admin, db);
    await pullInventory(admin, db, LOCATION);
    stock.set('TL-TEE-BLK-M', { onHand: 4, allocated: 0 }); // 10 → 4
    stock.set('TL-TEE-WHT-S', { onHand: 13, allocated: 1 }); // 10 → 12
    stock.set('TL-HOOD-CHR-L', { onHand: 400, allocated: 0 }); // 10 → 400: held
    stock.set('TL-CHN-KHK-30', { onHand: 10, allocated: 0 }); // in sync

    const r = await reconcile({ admin, warehouse: warehouse(), db, locationId: LOCATION, maxDelta: 50 });
    expect(r).toMatchObject({ checked: 30, inSync: 1, applied: 2, held: [{ sku: 'TL-HOOD-CHR-L', from: 10, to: 400 }], failed: [] });
    expect(r.missingInWarehouse).toHaveLength(26);
    expect(shop.state.stock.get(shop.skuToItem('TL-TEE-BLK-M'))).toBe(4);
    expect(shop.state.stock.get(shop.skuToItem('TL-HOOD-CHR-L'))).toBe(10); // untouched

    const ledger = await db.query<{ sku: string; status: string }>(`SELECT sku, status FROM inventory_ledger ORDER BY sku`);
    expect(ledger).toEqual([
      { sku: 'TL-HOOD-CHR-L', status: 'held' },
      { sku: 'TL-TEE-BLK-M', status: 'applied' },
      { sku: 'TL-TEE-WHT-S', status: 'applied' },
    ]);
  });

  it('never overwrites a sale that lands mid-sync (compare-and-swap retry)', async () => {
    await pullCatalogue(admin, db);
    await pullInventory(admin, db, LOCATION);
    stock.set('TL-TEE-OLV-L', { onHand: 7, allocated: 0 });
    const item = shop.skuToItem('TL-TEE-OLV-L');
    let sold = false;
    shop.state.beforeSet = (id) => {
      if (id === item && !sold) {
        sold = true;
        shop.state.stock.set(item, 9); // a customer bought one: 10 → 9
      }
    };
    const r = await reconcile({ admin, warehouse: warehouse(), db, locationId: LOCATION, maxDelta: 50 });
    expect(r).toMatchObject({ applied: 1, retried: 1, failed: [] });
    expect(shop.state.mutations).toEqual([{ key: expect.any(String), itemId: item, from: 9, to: 7 }]);
  });

  it('dry run plans without writing', async () => {
    await pullCatalogue(admin, db);
    await pullInventory(admin, db, LOCATION);
    stock.set('TL-TEE-BLK-S', { onHand: 2, allocated: 0 });
    const r = await reconcile({ admin, warehouse: warehouse(), db, locationId: LOCATION, maxDelta: 50, dryRun: true });
    expect(r.plan).toEqual([{ sku: 'TL-TEE-BLK-S', inventoryItemId: shop.skuToItem('TL-TEE-BLK-S'), from: 10, to: 2 }]);
    expect(shop.state.mutations).toHaveLength(0);
  });

  it('exposes it through the authenticated API, with a low-stock report', async () => {
    const app = buildServer({
      config: { API_KEY: 'k'.repeat(32), SHOPIFY_CLIENT_SECRET: 's', SHOPIFY_LOCATION_ID: LOCATION, LOW_STOCK_THRESHOLD: 5, RECONCILE_MAX_DELTA: 50 },
      db,
      admin,
      warehouse: warehouse(),
      queue: memoryQueue(),
    });
    const auth = { authorization: `Bearer ${'k'.repeat(32)}` };
    expect((await app.inject({ method: 'GET', url: '/api/stock/low' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/sync/catalogue', headers: auth })).json()).toEqual({ products: 3, variants: 30, levels: 30 });

    stock.set('TL-HOOD-SND-M', { onHand: 1, allocated: 0 });
    const rec = await app.inject({ method: 'POST', url: '/api/reconcile', headers: auth });
    expect(rec.json()).toMatchObject({ applied: 1, protocol: 'soap' });

    const low = (await app.inject({ method: 'GET', url: '/api/stock/low?threshold=3', headers: auth })).json();
    expect(low.items).toEqual([expect.objectContaining({ sku: 'TL-HOOD-SND-M', available: 1, product: 'Heavyweight Hoodie', size: 'M', colour: 'Sand' })]);
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toMatchObject({ ok: true, db: db.driver });
    await app.close();
  });
});

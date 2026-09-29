import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb, type Db } from '../src/db/index.js';
import { buildServer } from '../src/server.js';
import { signBody, verifyHmac } from '../src/shopify/webhooks.js';
import { restWarehouse } from '../src/warehouse/client.js';

const SECRET = 'shpss_test_secret';
const config = { API_KEY: 'k'.repeat(32), SHOPIFY_CLIENT_SECRET: SECRET, SHOPIFY_LOCATION_ID: 'gid://shopify/Location/1', LOW_STOCK_THRESHOLD: 5, RECONCILE_MAX_DELTA: 50 };

const order = {
  id: 5911028711482,
  name: '#1001',
  created_at: '2026-09-28T10:00:00+05:30',
  financial_status: 'paid',
  currency: 'INR',
  total_price: '3398.00',
  line_items: [
    { id: 1, variant_id: 1002, sku: 'TL-TEE-BLK-M', quantity: 2, price: '899.00' },
    { id: 2, variant_id: 1010, sku: 'TL-HOOD-SND-L', quantity: 1, price: '1600.00' },
  ],
};

let db: Db;
let app: ReturnType<typeof buildServer>;

beforeEach(async () => {
  db = await memoryDb();
  app = buildServer({ config, db, warehouse: restWarehouse({ baseUrl: 'http://unused', apiKey: 'x' }) });
});
afterEach(async () => {
  await app.close();
  await db.close();
});

function deliver(topic: string, payload: unknown, { id = 'wh-1', secret = SECRET, tamper = false } = {}) {
  const body = JSON.stringify(payload);
  const sent = tamper ? body.replace('"quantity":2', '"quantity":20') : body;
  return app.inject({
    method: 'POST',
    url: '/webhooks/shopify',
    headers: { 'content-type': 'application/json', 'x-shopify-topic': topic, 'x-shopify-webhook-id': id, 'x-shopify-hmac-sha256': signBody(body, secret), 'x-shopify-shop-domain': 'threadline-dev.myshopify.com' },
    payload: sent,
  });
}

describe('HMAC', () => {
  it('accepts the exact signature and rejects anything else', () => {
    const body = Buffer.from('{"a":1}');
    expect(verifyHmac(body, signBody(body, SECRET), SECRET)).toBe(true);
    expect(verifyHmac(body, signBody(body, 'other'), SECRET)).toBe(false);
    expect(verifyHmac(Buffer.from('{"a":2}'), signBody(body, SECRET), SECRET)).toBe(false);
    expect(verifyHmac(body, undefined, SECRET)).toBe(false);
    expect(verifyHmac(body, 'not-base64!!', SECRET)).toBe(false);
  });
});

describe('POST /webhooks/shopify', () => {
  it('stores an order with its lines', async () => {
    const res = await deliver('orders/create', order);
    expect(res.statusCode).toBe(200);
    const rows = await db.query<{ name: string; total: string; lines: number }>(
      `SELECT o.name, o.total::text AS total, (SELECT count(*)::int FROM order_lines WHERE order_id = o.id) AS lines FROM orders o`,
    );
    expect(rows).toEqual([{ name: '#1001', total: '3398.00', lines: 2 }]);
  });

  it('rejects a bad or missing signature with 401 and stores nothing', async () => {
    expect((await deliver('orders/create', order, { secret: 'wrong' })).statusCode).toBe(401);
    expect((await deliver('orders/create', order, { tamper: true })).statusCode).toBe(401);
    expect(await db.query('SELECT 1 FROM orders')).toHaveLength(0);
  });

  it('processes a duplicate delivery only once', async () => {
    await deliver('orders/create', order, { id: 'same' });
    const again = await deliver('orders/create', order, { id: 'same' });
    expect(again.json()).toEqual({ duplicate: true });
    expect(await db.query('SELECT 1 FROM order_lines')).toHaveLength(2);
  });

  it('acknowledges topics it does not handle', async () => {
    const res = await deliver('customers/create', { id: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ignored: 'customers/create' });
  });

  it('returns 500 on a handler failure so Shopify retries, and accepts the retry', async () => {
    const broken = { ...order, line_items: [{ id: 1, variant_id: 1, sku: 'X', quantity: 0, price: '1.00' }] }; // violates quantity > 0
    expect((await deliver('orders/create', broken, { id: 'retry-me' })).statusCode).toBe(500);
    expect(await db.query('SELECT 1 FROM orders')).toHaveLength(0); // rolled back
    const [row] = await db.query<{ processed_at: string | null; error: string | null }>(`SELECT processed_at, error FROM webhook_deliveries WHERE webhook_id = 'retry-me'`);
    expect(row?.processed_at).toBeNull();
    expect(row?.error).toBeTruthy();
    expect((await deliver('orders/create', order, { id: 'retry-me' })).statusCode).toBe(200);
  });

  it('ignores an inventory update that is older than what it already has', async () => {
    const level = (available: number, updated_at: string, id: string) => deliver('inventory_levels/update', { inventory_item_id: 5001, location_id: 1, available, updated_at }, { id });
    await level(7, '2026-09-28T10:05:00Z', 'a');
    await level(3, '2026-09-28T10:01:00Z', 'b'); // arrives late
    const [row] = await db.query<{ available: number }>('SELECT available FROM inventory_levels');
    expect(row?.available).toBe(7);
  });

  it('maps products/update option values to size and colour', async () => {
    const res = await deliver('products/update', {
      id: 100,
      title: 'Classic Organic Tee',
      handle: 'classic-organic-tee',
      status: 'active',
      product_type: 'T-Shirts',
      updated_at: '2026-09-28T09:00:00Z',
      options: [{ name: 'Size', position: 1 }, { name: 'Color', position: 2 }],
      variants: [{ id: 1001, sku: 'TL-TEE-BLK-S', title: 'S / Black', price: '899.00', inventory_item_id: 5001, option1: 'S', option2: 'Black', option3: null }],
    });
    expect(res.statusCode).toBe(200);
    expect(await db.query('SELECT sku, size, colour FROM variants')).toEqual([{ sku: 'TL-TEE-BLK-S', size: 'S', colour: 'Black' }]);
  });
});

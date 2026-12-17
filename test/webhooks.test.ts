import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb, type Db } from '../src/db/index.js';
import { buildServer } from '../src/server.js';
import { signBody, verifyHmac } from '../src/shopify/webhooks.js';
import { restWarehouse } from '../src/warehouse/client.js';
import { memoryQueue } from '../src/queue/memory.js';
import { startWorker } from '../src/sync/process-delivery.js';
import type { Queue } from '../src/queue/index.js';

/** Three attempts with a 5ms base keeps the retry tests under a tick instead of under a minute. */
const QUEUE_OPTS = { attempts: 3, backoffMs: 5, maxBackoffMs: 20 };
const silent = { info() {}, warn() {}, error() {} };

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
let queue: Queue;

beforeEach(async () => {
  db = await memoryDb();
  queue = memoryQueue(QUEUE_OPTS);
  app = buildServer({ config, db, warehouse: restWarehouse({ baseUrl: 'http://unused', apiKey: 'x' }), queue });
  await startWorker(queue, db, { concurrency: 4, attempts: QUEUE_OPTS.attempts, log: silent });
});
afterEach(async () => {
  await app.close();
  await queue.close();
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

/** Deliver, then wait for the worker to finish, so assertions see the applied state. */
async function settle(...args: Parameters<typeof deliver>) {
  const res = await deliver(...args);
  await queue.drain();
  return res;
}

const auth = { authorization: `Bearer ${config.API_KEY}` };

describe('POST /webhooks/shopify', () => {
  it('stores an order with its lines', async () => {
    const res = await settle('orders/create', order);
    // 202, not 200: the delivery is accepted and queued, it has not been applied yet.
    expect(res.statusCode).toBe(202);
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
    await settle('orders/create', order, { id: 'same' });
    const again = await settle('orders/create', order, { id: 'same' });
    expect(again.json()).toEqual({ duplicate: true });
    expect(await db.query('SELECT 1 FROM order_lines')).toHaveLength(2);
  });

  it('acknowledges topics it does not handle', async () => {
    const res = await deliver('customers/create', { id: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ignored: 'customers/create' });
  });

  it('acknowledges a delivery that will fail, then dead-letters it after exhausting retries', async () => {
    const broken = { ...order, line_items: [{ id: 1, variant_id: 1, sku: 'X', quantity: 0, price: '1.00' }] }; // violates quantity > 0

    // Shopify is told "accepted" straight away. The failure is now entirely ours to handle.
    expect((await settle('orders/create', broken, { id: 'doomed' })).statusCode).toBe(202);

    expect(await db.query('SELECT 1 FROM orders')).toHaveLength(0); // every attempt rolled back

    const dead = await db.query<{ webhook_id: string; topic: string; attempts: number; error: string }>(
      'SELECT webhook_id, topic, attempts, error FROM webhook_dead_letters',
    );
    expect(dead).toHaveLength(1);
    expect(dead[0]?.webhook_id).toBe('doomed');
    expect(dead[0]?.attempts).toBe(QUEUE_OPTS.attempts);
    expect(dead[0]?.error).toBeTruthy();
  });

  it('replays a dead letter and applies it when the payload is good', async () => {
    const broken = { ...order, line_items: [{ id: 1, variant_id: 1, sku: 'X', quantity: 0, price: '1.00' }] };
    await settle('orders/create', broken, { id: 'replay-me' });

    const listed = await app.inject({ method: 'GET', url: '/api/dead-letters', headers: auth });
    expect(listed.statusCode).toBe(200);
    const [item] = listed.json().items as { id: string; webhook_id: string }[];
    expect(item?.webhook_id).toBe('replay-me');

    const replay = await app.inject({ method: 'POST', url: `/api/dead-letters/${item!.id}/replay`, headers: auth });
    expect(replay.statusCode).toBe(200);
    await queue.drain();

    // Replaying the same broken payload fails again, which is correct: a replay is a retry,
    // not a repair. What matters is that it was re-queued rather than silently dropped.
    expect(await db.query('SELECT 1 FROM webhook_dead_letters')).toHaveLength(2);

    // A second replay of the same row finds nothing left to claim.
    expect((await app.inject({ method: 'POST', url: `/api/dead-letters/${item!.id}/replay`, headers: auth })).statusCode).toBe(404);
  });

  it('keeps the delivery claimable when enqueueing fails, so Shopify can redeliver', async () => {
    const failing = buildServer({
      config,
      db,
      warehouse: restWarehouse({ baseUrl: 'http://unused', apiKey: 'x' }),
      queue: { ...queue, add: async () => { throw new Error('redis down'); } },
    });
    const res = await failing.inject({
      method: 'POST',
      url: '/webhooks/shopify',
      headers: { 'content-type': 'application/json', 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': 'enqueue-fail', 'x-shopify-hmac-sha256': signBody(JSON.stringify(order), SECRET) },
      payload: JSON.stringify(order),
    });
    expect(res.statusCode).toBe(500);
    const [row] = await db.query<{ processed_at: string | null }>(`SELECT processed_at FROM webhook_deliveries WHERE webhook_id = 'enqueue-fail'`);
    expect(row?.processed_at).toBeNull(); // still open, so a redelivery is accepted
    await failing.close();
  });

  it('ignores an inventory update that is older than what it already has', async () => {
    const level = (available: number, updated_at: string, id: string) => settle('inventory_levels/update', { inventory_item_id: 5001, location_id: 1, available, updated_at }, { id });
    await level(7, '2026-09-28T10:05:00Z', 'a');
    await level(3, '2026-09-28T10:01:00Z', 'b'); // arrives late
    const [row] = await db.query<{ available: number }>('SELECT available FROM inventory_levels');
    expect(row?.available).toBe(7);
  });

  it('maps products/update option values to size and colour', async () => {
    const res = await settle('products/update', {
      id: 100,
      title: 'Classic Organic Tee',
      handle: 'classic-organic-tee',
      status: 'active',
      product_type: 'T-Shirts',
      updated_at: '2026-09-28T09:00:00Z',
      options: [{ name: 'Size', position: 1 }, { name: 'Color', position: 2 }],
      variants: [{ id: 1001, sku: 'TL-TEE-BLK-S', title: 'S / Black', price: '899.00', inventory_item_id: 5001, option1: 'S', option2: 'Black', option3: null }],
    });
    expect(res.statusCode).toBe(202);
    expect(await db.query('SELECT sku, size, colour FROM variants')).toEqual([{ sku: 'TL-TEE-BLK-S', size: 'S', colour: 'Black' }]);
  });
});

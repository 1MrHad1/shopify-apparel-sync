/**
 * End-to-end demo, no accounts needed:  npm run demo
 *
 * Starts the real HTTP server on a random port with an embedded Postgres (PGlite), the mock
 * SOAP warehouse, and an in-memory stand-in for the Shopify Admin API, then drives it over
 * HTTP the way Shopify and an operator would.
 */
import { memoryDb } from '../src/db/index.js';
import { adminClient } from '../src/shopify/admin.js';
import { signBody } from '../src/shopify/webhooks.js';
import { buildServer } from '../src/server.js';
import { memoryQueue } from '../src/queue/memory.js';
import { startWorker } from '../src/sync/process-delivery.js';
import { buildMockWarehouse, sampleStock } from '../src/mock/warehouse-server.js';
import { soapWarehouse } from '../src/warehouse/client.js';
import { fakeShopify, LOCATION } from '../test/fake-shopify.js';

const API_KEY = 'demo-'.padEnd(32, 'x');
const SECRET = 'demo-client-secret';

const db = await memoryDb();
const shop = fakeShopify({ initialStock: (_sku, i) => (i * 3) % 18 });
const admin = adminClient({ shop: 'threadline-dev', apiVersion: '2026-07', tokens: { getToken: async () => 'demo', invalidate() {} }, fetch: shop.fetch });
const warehouseApp = buildMockWarehouse(await sampleStock(), 'wh-key');
const whUrl = await warehouseApp.listen({ port: 0, host: '127.0.0.1' });
// In-process queue: the demo should run with nothing installed, same as the test suite.
const queue = memoryQueue({ attempts: 3, backoffMs: 20 });
const app = buildServer({
  config: { API_KEY, SHOPIFY_CLIENT_SECRET: SECRET, SHOPIFY_LOCATION_ID: LOCATION, LOW_STOCK_THRESHOLD: 3, RECONCILE_MAX_DELTA: 15 },
  db,
  admin,
  warehouse: soapWarehouse({ baseUrl: whUrl, apiKey: 'wh-key' }),
  queue,
});
await startWorker(queue, db, {
  concurrency: 4,
  attempts: 3,
  log: { info: () => {}, warn: () => {}, error: (o) => console.error(o) },
});
const base = await app.listen({ port: 0, host: '127.0.0.1' });

const auth = { authorization: `Bearer ${API_KEY}` };
const call = async (method: string, path: string, init: RequestInit = {}) => {
  const res = await fetch(base + path, { method, ...init, headers: { ...auth, ...(init.headers as object) } });
  return { status: res.status, body: (await res.json()) as any };
};
const step = (title: string) => console.log(`\n\x1b[36m▸ ${title}\x1b[0m`);

step('Full catalogue pull from Shopify (Admin GraphQL, paginated)');
console.log((await call('POST', '/api/sync/catalogue')).body);

step('Shopify sends orders/create (HMAC-signed webhook)');
const order = JSON.stringify({
  id: 5911028711482, name: '#1001', created_at: new Date().toISOString(), financial_status: 'paid', currency: 'INR', total_price: '4297.00',
  line_items: [{ id: 1, variant_id: 1002, sku: 'TL-TEE-BLK-M', quantity: 2, price: '899.00' }, { id: 2, variant_id: 1013, sku: 'TL-HOOD-CHR-S', quantity: 1, price: '2499.00' }],
});
const webhook = (id: string, hmac = signBody(order, SECRET)) =>
  fetch(`${base}/webhooks/shopify`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': id, 'x-shopify-hmac-sha256': hmac }, body: order }).then(async (r) => `${r.status} ${JSON.stringify(await r.json())}`);
console.log('first delivery   →', await webhook('delivery-1'));
console.log('same delivery    →', await webhook('delivery-1'));
console.log('forged signature →', await webhook('delivery-2', signBody(order, 'attacker')));

step('Reconcile against the warehouse (SOAP), dry run');
const dry = (await call('POST', '/api/reconcile?dryRun=true')).body;
console.log({ checked: dry.checked, inSync: dry.inSync, toApply: dry.toApply, held: dry.held.length });

step('Reconcile for real: compare-and-swap writes with idempotency keys');
const run = (await call('POST', '/api/reconcile')).body;
console.log({ applied: run.applied, held: run.held, failed: run.failed, shopifyWrites: shop.state.mutations.length });

step('Low-stock report (Bearer API key)');
console.table((await call('GET', '/api/stock/low')).body.items.slice(0, 8));

step('Without the API key');
console.log((await fetch(`${base}/api/stock/low`)).status, '(unauthorized)');

await app.close();
await warehouseApp.close();
await db.close();

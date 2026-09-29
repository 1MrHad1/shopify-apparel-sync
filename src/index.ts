/** Process entry point: config → database → clients → HTTP server → scheduled reconciliation. */
import { loadConfig } from './config.js';
import { connect } from './db/index.js';
import { adminClient } from './shopify/admin.js';
import { tokenProvider } from './shopify/auth.js';
import { warehouseClient } from './warehouse/client.js';
import { buildServer } from './server.js';
import { reconcile } from './sync/reconcile.js';

const config = loadConfig();
const db = await connect(config.DATABASE_URL);

const admin = config.SHOPIFY_SHOP
  ? adminClient({
      shop: config.SHOPIFY_SHOP,
      apiVersion: config.SHOPIFY_API_VERSION,
      tokens: tokenProvider({
        shop: config.SHOPIFY_SHOP,
        clientId: config.SHOPIFY_CLIENT_ID,
        clientSecret: config.SHOPIFY_CLIENT_SECRET,
        staticToken: config.SHOPIFY_ADMIN_TOKEN,
      }),
    })
  : undefined;

const warehouse = warehouseClient(config.WAREHOUSE_PROTOCOL, { baseUrl: config.WAREHOUSE_URL, apiKey: config.WAREHOUSE_API_KEY });

const app = buildServer({
  config,
  db,
  admin,
  warehouse,
  logger: {
    level: config.NODE_ENV === 'production' ? 'info' : 'debug',
    redact: ['req.headers.authorization', 'req.headers["x-shopify-hmac-sha256"]'],
  },
});

await app.listen({ port: config.PORT, host: config.HOST });
app.log.info({ db: db.driver, shopify: !!admin, warehouse: warehouse.protocol }, 'shopify-apparel-sync started');

// Scheduled reconciliation. Single-instance; for several replicas, move this to a queue or cron.
let running = false;
if (admin && config.SHOPIFY_LOCATION_ID && config.RECONCILE_INTERVAL_MINUTES > 0) {
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const r = await reconcile({ admin, warehouse, db, locationId: config.SHOPIFY_LOCATION_ID!, maxDelta: config.RECONCILE_MAX_DELTA });
      app.log.info({ runId: r.runId, applied: r.applied, held: r.held.length, failed: r.failed.length }, 'scheduled reconcile');
    } catch (err) {
      app.log.error({ err }, 'scheduled reconcile failed');
    } finally {
      running = false;
    }
  }, config.RECONCILE_INTERVAL_MINUTES * 60_000);
  timer.unref();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await db.close();
    process.exit(0);
  });
}

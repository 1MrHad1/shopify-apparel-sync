/**
 * HTTP surface:
 *   POST /webhooks/shopify     Shopify deliveries (HMAC-verified, deduplicated)
 *   GET  /health               liveness + database check
 *   GET  /api/stock/low        low-stock report (Bearer API_KEY)
 *   GET  /api/orders           recent orders with lines
 *   POST /api/sync/catalogue   full pull from Shopify
 *   POST /api/reconcile        warehouse → Shopify stock reconciliation (?dryRun=true)
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { AdminClient } from './shopify/admin.js';
import { deliveryHeaders, verifyHmac } from './shopify/webhooks.js';
import { HANDLERS } from './sync/webhook-handlers.js';
import { pullCatalogue, pullInventory } from './sync/catalogue.js';
import { reconcile } from './sync/reconcile.js';
import type { WarehouseClient } from './warehouse/client.js';
import { repo } from './repo.js';

export interface Deps {
  config: Pick<Config, 'API_KEY' | 'SHOPIFY_CLIENT_SECRET' | 'SHOPIFY_LOCATION_ID' | 'LOW_STOCK_THRESHOLD' | 'RECONCILE_MAX_DELTA'>;
  db: Db;
  admin?: AdminClient;
  warehouse: WarehouseClient;
  logger?: boolean | object;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function buildServer({ config, db, admin, warehouse, logger = false }: Deps): FastifyInstance {
  const app = Fastify({ logger, bodyLimit: 5 * 1024 * 1024, trustProxy: true });
  const jobs = new Set<string>();

  // ---------- webhooks: keep the raw bytes, the HMAC is computed over them ----------
  app.register(async (hooks) => {
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      (req as FastifyRequest).rawBody = body as Buffer;
      try {
        done(null, JSON.parse((body as Buffer).toString('utf8')));
      } catch {
        done(null, undefined); // reported below as 400 once the signature is known good
      }
    });

    hooks.post('/webhooks/shopify', async (req, reply) => {
      const { hmac, topic, webhookId } = deliveryHeaders(req.headers);
      if (!config.SHOPIFY_CLIENT_SECRET || !req.rawBody || !verifyHmac(req.rawBody, hmac, config.SHOPIFY_CLIENT_SECRET)) {
        return reply.code(401).send({ error: 'invalid signature' });
      }
      if (!topic || !webhookId || req.body === undefined) return reply.code(400).send({ error: 'malformed delivery' });

      const handler = HANDLERS[topic];
      if (!handler) return reply.code(200).send({ ignored: topic }); // subscribed elsewhere; acknowledge so Shopify stops retrying

      const r = repo(db);
      if (!(await r.claimDelivery(webhookId, topic))) return reply.code(200).send({ duplicate: true });
      try {
        await db.tx((q) => handler(q, req.body));
        await r.finishDelivery(webhookId);
        return reply.code(200).send({ ok: true });
      } catch (err) {
        req.log.error({ err, topic, webhookId }, 'webhook handler failed');
        await r.finishDelivery(webhookId, (err as Error).message.slice(0, 500));
        // Non-2xx makes Shopify retry the delivery with backoff
        return reply.code(500).send({ error: 'processing failed' });
      }
    });
  });

  // ---------- health ----------
  app.get('/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, db: db.driver, shopify: !!admin, warehouse: warehouse.protocol };
  });

  // ---------- own API, Bearer-protected ----------
  app.register(async (api) => {
    const expected = Buffer.from(`Bearer ${config.API_KEY}`);
    api.addHook('onRequest', async (req, reply) => {
      const got = Buffer.from(req.headers.authorization ?? '');
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.code(401).send({ error: 'unauthorized' });
    });

    const needShopify = () => {
      if (!admin || !config.SHOPIFY_LOCATION_ID) throw Object.assign(new Error('Shopify is not configured (SHOPIFY_SHOP, credentials, SHOPIFY_LOCATION_ID)'), { statusCode: 503 });
      return { admin, locationId: config.SHOPIFY_LOCATION_ID };
    };
    const exclusive = async <T>(name: string, fn: () => Promise<T>) => {
      if (jobs.has(name)) throw Object.assign(new Error(`${name} is already running`), { statusCode: 409 });
      jobs.add(name);
      try {
        return await fn();
      } finally {
        jobs.delete(name);
      }
    };

    api.get('/api/stock/low', async (req) => {
      const { threshold } = req.query as { threshold?: string };
      const t = threshold !== undefined ? Math.max(0, Math.min(10_000, Number.parseInt(threshold, 10) || 0)) : config.LOW_STOCK_THRESHOLD;
      return { threshold: t, items: await repo(db).lowStock(t, config.SHOPIFY_LOCATION_ID) };
    });

    api.get('/api/orders', async (req) => {
      const limit = Math.max(1, Math.min(100, Number.parseInt((req.query as { limit?: string }).limit ?? '20', 10) || 20));
      return { items: await repo(db).recentOrders(limit) };
    });

    api.post('/api/sync/catalogue', async () => {
      const { admin, locationId } = needShopify();
      return exclusive('catalogue', async () => ({ ...(await pullCatalogue(admin, db)), ...(await pullInventory(admin, db, locationId)) }));
    });

    api.post('/api/reconcile', async (req) => {
      const { admin, locationId } = needShopify();
      const dryRun = (req.query as { dryRun?: string }).dryRun === 'true';
      return exclusive('reconcile', () => reconcile({ admin, warehouse, db, locationId, maxDelta: config.RECONCILE_MAX_DELTA, dryRun }));
    });
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status === 503) req.log.warn({ msg: err.message }, 'dependency not configured');
    else if (status >= 500) req.log.error({ err }, 'request failed');
    reply.code(status).send({ error: status >= 500 && status !== 503 ? 'internal error' : err.message });
  });

  return app;
}

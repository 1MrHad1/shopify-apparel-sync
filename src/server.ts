/**
 * HTTP surface:
 *   POST /webhooks/shopify     Shopify deliveries (HMAC-verified, deduplicated, queued)
 *   GET  /health               liveness + database check
 *   GET  /metrics              Prometheus exposition (Bearer API_KEY)
 *   GET  /api/dead-letters     deliveries that exhausted every retry
 *   POST /api/dead-letters/:id/replay  put one back on the queue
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
import type { Queue } from './queue/index.js';
import { deliveries, eventTimestamp, httpAccepted, queueDepth, registry } from './metrics.js';
import { pullCatalogue, pullInventory } from './sync/catalogue.js';
import { reconcile } from './sync/reconcile.js';
import type { WarehouseClient } from './warehouse/client.js';
import { repo } from './repo.js';

export interface Deps {
  config: Pick<Config, 'API_KEY' | 'SHOPIFY_CLIENT_SECRET' | 'SHOPIFY_LOCATION_ID' | 'LOW_STOCK_THRESHOLD' | 'RECONCILE_MAX_DELTA'>;
  db: Db;
  admin?: AdminClient;
  warehouse: WarehouseClient;
  queue: Queue;
  logger?: boolean | object;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export function buildServer({ config, db, admin, warehouse, queue, logger = false }: Deps): FastifyInstance {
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

    /**
     * Verify, deduplicate, enqueue, acknowledge. Nothing slow happens on this path.
     *
     * Previously the handler ran inline and a 500 asked Shopify to redeliver. That made
     * Shopify's retry policy our retry policy: 19 attempts over 48 hours and then the event
     * is gone, with no record and no way to replay it. Worse, Shopify gives a delivery about
     * five seconds, so a slow warehouse turned into timeouts and a redelivery storm on a
     * dependency that was already struggling.
     *
     * Acknowledging first moves the delivery guarantee to us. That is the trade: Shopify will
     * never redeliver, so our retries and our dead-letter table are now the only safety net.
     */
    hooks.post('/webhooks/shopify', async (req, reply) => {
      const ack = httpAccepted.startTimer();
      try {
        const { hmac, topic, webhookId } = deliveryHeaders(req.headers);
        if (!config.SHOPIFY_CLIENT_SECRET || !req.rawBody || !verifyHmac(req.rawBody, hmac, config.SHOPIFY_CLIENT_SECRET)) {
          deliveries.labels(topic ?? 'unknown', 'unsigned').inc();
          return reply.code(401).send({ error: 'invalid signature' });
        }
        if (!topic || !webhookId || req.body === undefined) {
          deliveries.labels(topic ?? 'unknown', 'malformed').inc();
          return reply.code(400).send({ error: 'malformed delivery' });
        }
        if (!HANDLERS[topic]) {
          deliveries.labels(topic, 'ignored').inc();
          return reply.code(200).send({ ignored: topic }); // acknowledge so Shopify stops retrying
        }

        // Postgres is the deduplication authority, not the queue: it is the only component
        // that knows whether the work actually landed.
        if (!(await repo(db).claimDelivery(webhookId, topic))) {
          deliveries.labels(topic, 'duplicate').inc();
          return reply.code(200).send({ duplicate: true });
        }

        const eventAt = eventTimestamp(req.headers, req.body);
        // If this throws the claim stays open (processed_at is still null), so a Shopify
        // redelivery can claim it again. That is why the 500 below is the right answer.
        await queue.add({ webhookId, topic, body: req.body, eventAt: eventAt?.toISOString() });
        deliveries.labels(topic, 'accepted').inc();
        return reply.code(202).send({ queued: true });
      } finally {
        ack();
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

    /**
     * Prometheus exposition. Behind the same Bearer key as the rest of the API: queue depth
     * and error counts describe the business, and /metrics is the endpoint people forget to
     * firewall. Prometheus sends the token via `authorization` in its scrape config.
     */
    api.get('/metrics', async (_req, reply) => {
      // Refreshed at scrape time rather than on a timer, so the number is never stale.
      try {
        const c = await queue.counts();
        queueDepth.labels('waiting').set(c.waiting);
        queueDepth.labels('active').set(c.active);
        queueDepth.labels('delayed').set(c.delayed);
        queueDepth.labels('failed').set(c.failed);
      } catch {
        // A queue that cannot be reached should not take the whole scrape down; the rest of
        // the metrics are still worth having, and `up` already covers total unavailability.
      }
      return reply.type(registry.contentType).send(await registry.metrics());
    });

    api.get('/api/dead-letters', async (req) => {
      const { limit, all } = req.query as { limit?: string; all?: string };
      const n = Math.max(1, Math.min(500, Number.parseInt(limit ?? '50', 10) || 50));
      return { items: await repo(db).deadLetters(n, all === 'true') };
    });

    /** Puts one dead letter back on the queue. Idempotent: a second call finds nothing to claim. */
    api.post('/api/dead-letters/:id/replay', async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!/^\d+$/.test(id)) return reply.code(400).send({ error: 'id must be numeric' });
      const r = repo(db);
      const row = await r.claimDeadLetter(id);
      if (!row) return reply.code(404).send({ error: 'not found or already replayed' });
      // The dedupe row is terminal after a dead letter, so clear it or the replay is dropped.
      await r.reopenDelivery(row.webhook_id);
      await queue.add({ webhookId: row.webhook_id, topic: row.topic, body: row.payload, eventAt: row.event_at ?? undefined });
      req.log.info({ deadLetterId: id, webhookId: row.webhook_id, topic: row.topic }, 'dead letter replayed');
      return { replayed: true, webhookId: row.webhook_id, topic: row.topic };
    });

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

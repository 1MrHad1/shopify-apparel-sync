/**
 * A metrics endpoint for processes that have no HTTP surface of their own.
 *
 * prom-client counters live in the memory of the process that increments them. The worker is
 * where jobs actually run, so webhook_jobs_total and webhook_event_lag_seconds only exist
 * there: scraping the API alone reports deliveries received and nothing about whether any of
 * them were applied. Each worker therefore exposes its own endpoint and Prometheus discovers
 * every replica by DNS.
 */
import Fastify from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import type { Queue } from './queue/index.js';
import { queueDepth, registry } from './metrics.js';

export async function startMetricsServer(opts: { port: number; host?: string; apiKey: string; queue: Queue }) {
  const app = Fastify({ logger: false });
  const expected = Buffer.from(`Bearer ${opts.apiKey}`);

  app.get('/health', async () => ({ ok: true }));

  app.get('/metrics', async (req, reply) => {
    const got = Buffer.from(req.headers.authorization ?? '');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return reply.code(401).send({ error: 'unauthorized' });
    try {
      const c = await opts.queue.counts();
      queueDepth.labels('waiting').set(c.waiting);
      queueDepth.labels('active').set(c.active);
      queueDepth.labels('delayed').set(c.delayed);
      queueDepth.labels('failed').set(c.failed);
    } catch {
      // Keep serving the rest; `up` already covers a worker that is entirely gone.
    }
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  await app.listen({ port: opts.port, host: opts.host ?? '0.0.0.0' });
  return app;
}

/**
 * Standalone worker process: no HTTP surface, just the queue.
 *
 * Run several of these behind one Redis and the deliveries spread across them. Scale this on
 * webhook throughput and the API on request volume, which are different numbers.
 */
import { loadConfig } from './config.js';
import { connect } from './db/index.js';
import { createQueue } from './queue/index.js';
import { startWorker } from './sync/process-delivery.js';
import { startMetricsServer } from './metrics-server.js';

const config = loadConfig();
if (!config.REDIS_URL) {
  throw new Error('REDIS_URL is required for a standalone worker: the in-process queue is not shared between processes');
}

const db = await connect(config.DATABASE_URL, { poolMax: config.DATABASE_POOL_MAX });
const queue = await createQueue(config.REDIS_URL, { attempts: config.QUEUE_ATTEMPTS, backoffMs: config.QUEUE_BACKOFF_MS });

const log = {
  info: (obj: object, msg?: string) => console.log(JSON.stringify({ level: 'info', msg, ...obj })),
  warn: (obj: object, msg?: string) => console.warn(JSON.stringify({ level: 'warn', msg, ...obj })),
  error: (obj: object, msg?: string) => console.error(JSON.stringify({ level: 'error', msg, ...obj })),
};

await startWorker(queue, db, { concurrency: config.WORKER_CONCURRENCY, attempts: config.QUEUE_ATTEMPTS, log });
const metrics = await startMetricsServer({ port: config.METRICS_PORT, apiKey: config.API_KEY, queue });
log.info({ db: db.driver, queue: queue.driver, concurrency: config.WORKER_CONCURRENCY, metricsPort: config.METRICS_PORT }, 'worker ready');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    log.info({ signal }, 'shutting down');
    // close() waits for in-flight jobs, so a rolling deploy does not drop work mid-transaction.
    await metrics.close();
    await queue.close();
    await db.close();
    process.exit(0);
  });
}

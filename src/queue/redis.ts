/**
 * BullMQ on Redis. Jobs outlive a restart and several worker processes can share one queue,
 * which is the whole reason this driver exists.
 *
 * Deliberately no `jobId`: BullMQ would then reject a job whose id it has seen, which would
 * silently block replaying a dead-lettered delivery. Deduplication belongs to
 * repo.claimDelivery, which is in Postgres and is the only place that knows whether the work
 * actually landed.
 */
import { Queue as BullQueue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { DEFAULTS, type DeliveryJob, type Queue, type QueueOptions, type WorkOptions } from './index.js';

const QUEUE_NAME = 'shopify-webhooks';

export function redisQueue(url: string, options: QueueOptions = {}): Queue {
  const attempts = options.attempts ?? DEFAULTS.attempts;
  const backoffMs = options.backoffMs ?? DEFAULTS.backoffMs;

  // BullMQ blocks on Redis, so the client must not give up on a command after N retries.
  const connect = () => new Redis(url, { maxRetriesPerRequest: null });
  const producerConnection = connect();
  const queue = new BullQueue(QUEUE_NAME, { connection: producerConnection });
  let worker: Worker | undefined;
  let workerConnection: Redis | undefined;

  return {
    driver: 'redis',

    async add(job) {
      await queue.add('delivery', job, {
        attempts,
        backoff: { type: 'exponential', delay: backoffMs },
        // Keep a window of finished jobs for debugging without letting Redis grow forever.
        removeOnComplete: { count: 1_000 },
        // Failed jobs are kept so a dead letter can be inspected next to its Redis record.
        removeOnFail: { count: 5_000 },
      });
    },

    async work(handler, opts: WorkOptions) {
      workerConnection = connect();
      worker = new Worker<DeliveryJob>(QUEUE_NAME, async (job: Job<DeliveryJob>) => handler(job.data), {
        connection: workerConnection,
        concurrency: opts.concurrency,
      });
      worker.on('failed', (job, err) => {
        if (!job) return;
        // attemptsMade counts the attempt that just failed, so this is the last one.
        if (job.attemptsMade >= (job.opts.attempts ?? attempts)) {
          void opts.onDead(job.data, err).catch(() => {
            // Already dead; losing the audit write must not also kill the worker.
          });
        }
      });
    },

    async counts() {
      const c = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
      return { waiting: c.waiting ?? 0, active: c.active ?? 0, delayed: c.delayed ?? 0, failed: c.failed ?? 0 };
    },

    async drain() {
      // Redis jobs are drained by the worker, not by the caller. Nothing useful to wait on here.
    },

    async close() {
      await worker?.close();
      await queue.close();
      await workerConnection?.quit().catch(() => undefined);
      await producerConnection.quit().catch(() => undefined);
    },
  };
}

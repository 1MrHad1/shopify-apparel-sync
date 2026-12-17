/**
 * What a worker does with one queued delivery.
 *
 * The HTTP layer now acknowledges Shopify as soon as the signature checks out, so Shopify
 * will not redeliver anything. Every retry from here on is ours, and anything we give up on
 * has to be written down, which is what the dead-letter table is for.
 */
import type { Db } from '../db/index.js';
import type { DeliveryJob, Queue } from '../queue/index.js';
import { repo } from '../repo.js';
import { HANDLERS } from './webhook-handlers.js';
import { deadLetters, jobs, observeLag, processing } from '../metrics.js';

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

/**
 * Applies one delivery. Throws on failure, which is the signal the queue uses to retry.
 * Deliberately does not claim the delivery: the HTTP layer already did that, and re-claiming
 * on each internal retry would make a retry look like a fresh delivery.
 */
export async function processDelivery(db: Db, job: DeliveryJob): Promise<void> {
  const handler = HANDLERS[job.topic];
  if (!handler) return; // subscribed elsewhere, or the topic was removed between enqueue and run
  const stop = processing.labels(job.topic).startTimer();
  try {
    await db.tx((q) => handler(q, job.body));
    await repo(db).finishDelivery(job.webhookId);
    observeLag(job.topic, job.eventAt ? new Date(job.eventAt) : undefined);
    jobs.labels(job.topic, 'completed').inc();
  } catch (err) {
    jobs.labels(job.topic, 'retried').inc();
    throw err;
  } finally {
    stop();
  }
}

/** Called once a job has used up every attempt. Must not throw; the job is already lost. */
export function deadLetterHandler(db: Db, attempts: number, log: Logger) {
  return async (job: DeliveryJob, error: Error) => {
    jobs.labels(job.topic, 'dead').inc();
    deadLetters.labels(job.topic).inc();
    try {
      const r = repo(db);
      await r.deadLetter({
        webhookId: job.webhookId,
        topic: job.topic,
        payload: job.body,
        eventAt: job.eventAt ?? null,
        error: error?.message ?? String(error),
        attempts,
      });
      await r.finishDelivery(job.webhookId, (error?.message ?? String(error)).slice(0, 500));
      log.error({ webhookId: job.webhookId, topic: job.topic, attempts, err: error?.message }, 'delivery dead-lettered');
    } catch (writeErr) {
      // Losing the audit write is worse than losing the job, so make it loud.
      log.error({ webhookId: job.webhookId, topic: job.topic, err: String(writeErr) }, 'FAILED to record dead letter');
    }
  };
}

/** Wires a queue up to the processor. Used by both the standalone worker and the dev server. */
export async function startWorker(queue: Queue, db: Db, opts: { concurrency: number; attempts: number; log: Logger }) {
  await queue.work((job) => processDelivery(db, job), {
    concurrency: opts.concurrency,
    onDead: deadLetterHandler(db, opts.attempts, opts.log),
  });
  opts.log.info({ driver: queue.driver, concurrency: opts.concurrency, attempts: opts.attempts }, 'webhook worker started');
}

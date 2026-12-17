/**
 * One small interface over two drivers, the same shape as src/db:
 *   production   BullMQ on Redis, so work survives a restart and several workers can share it
 *   local/test   an in-process queue with identical retry semantics and no infrastructure
 *
 * Both drivers must behave the same way, because the retry and dead-letter behaviour is the
 * thing under test. The only difference is where the jobs live.
 */
export interface DeliveryJob {
  webhookId: string;
  topic: string;
  body: unknown;
  /** When Shopify says the event happened, ISO-8601. Used for the lag metric. */
  eventAt?: string;
}

export interface QueueCounts {
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
}

export interface WorkOptions {
  concurrency: number;
  /** Called once a job has exhausted every attempt. The job is gone from the queue after this. */
  onDead: (job: DeliveryJob, error: Error) => Promise<void>;
}

export interface Queue {
  readonly driver: 'redis' | 'memory';
  add(job: DeliveryJob): Promise<void>;
  work(handler: (job: DeliveryJob) => Promise<void>, opts: WorkOptions): Promise<void>;
  counts(): Promise<QueueCounts>;
  /** Resolves when nothing is waiting, delayed or in flight. Test helper; no-op on Redis. */
  drain(): Promise<void>;
  close(): Promise<void>;
}

export interface QueueOptions {
  /** Total attempts including the first. 5 attempts with a 1s base covers roughly 15 seconds. */
  attempts?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
}

export const DEFAULTS = { attempts: 5, backoffMs: 1_000, maxBackoffMs: 60_000 };

/**
 * Exponential backoff with jitter. Jitter matters here: without it, a downstream outage that
 * fails 500 jobs at once makes all 500 retry on exactly the same tick, which is how a
 * recovering dependency gets knocked over a second time.
 */
export function backoffFor(attempt: number, { backoffMs = DEFAULTS.backoffMs, maxBackoffMs = DEFAULTS.maxBackoffMs } = {}): number {
  const flat = Math.min(maxBackoffMs, backoffMs * 2 ** (attempt - 1));
  return Math.round(flat * (0.8 + Math.random() * 0.4));
}

export async function createQueue(redisUrl: string | undefined, options: QueueOptions = {}): Promise<Queue> {
  if (redisUrl) {
    const { redisQueue } = await import('./redis.js');
    return redisQueue(redisUrl, options);
  }
  const { memoryQueue } = await import('./memory.js');
  return memoryQueue(options);
}

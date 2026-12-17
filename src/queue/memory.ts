/**
 * In-process queue. Used for local development and the test suite, so neither needs Redis.
 * Retry count, backoff curve and dead-letter handover match the Redis driver exactly.
 *
 * Jobs live in memory, so a restart loses whatever is still waiting. That is the honest
 * trade for zero infrastructure and it is why production sets REDIS_URL.
 */
import { backoffFor, DEFAULTS, type DeliveryJob, type Queue, type QueueOptions, type WorkOptions } from './index.js';

interface Entry {
  job: DeliveryJob;
  attempt: number;
  runAt: number;
}

export function memoryQueue(options: QueueOptions = {}): Queue {
  const attempts = options.attempts ?? DEFAULTS.attempts;
  const pending: Entry[] = [];
  let active = 0;
  let failed = 0;
  let closed = false;
  let handler: ((job: DeliveryJob) => Promise<void>) | undefined;
  let opts: WorkOptions | undefined;
  let timer: NodeJS.Timeout | undefined;
  let idle: (() => void)[] = [];

  const settle = () => {
    if (pending.length === 0 && active === 0) {
      for (const resolve of idle.splice(0)) resolve();
    }
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const next = pending.reduce((min, e) => Math.min(min, e.runAt), Infinity);
    if (next === Infinity) return;
    const wait = Math.max(0, next - Date.now());
    timer = setTimeout(pump, wait);
    timer.unref?.();
  };

  function pump() {
    if (closed || !handler || !opts) return;
    while (active < opts.concurrency) {
      const now = Date.now();
      const i = pending.findIndex((e) => e.runAt <= now);
      if (i === -1) break;
      const entry = pending.splice(i, 1)[0]!;
      active += 1;
      void run(entry);
    }
    schedule();
    settle();
  }

  async function run(entry: Entry) {
    try {
      await handler!(entry.job);
    } catch (err) {
      entry.attempt += 1;
      if (entry.attempt >= attempts) {
        failed += 1;
        try {
          await opts!.onDead(entry.job, err as Error);
        } catch {
          // onDead must not take the worker down; the job is already counted as dead.
        }
      } else {
        entry.runAt = Date.now() + backoffFor(entry.attempt, options);
        pending.push(entry);
      }
    } finally {
      active -= 1;
      pump();
    }
  }

  return {
    driver: 'memory',
    async add(job) {
      if (closed) throw new Error('queue is closed');
      pending.push({ job, attempt: 0, runAt: Date.now() });
      pump();
    },
    async work(h, o) {
      handler = h;
      opts = o;
      pump();
    },
    async counts() {
      const now = Date.now();
      return {
        waiting: pending.filter((e) => e.runAt <= now).length,
        active,
        delayed: pending.filter((e) => e.runAt > now).length,
        failed,
      };
    },
    drain() {
      if (pending.length === 0 && active === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idle.push(resolve);
        pump();
      });
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      pending.length = 0;
      idle = [];
    },
  };
}

/**
 * The retry and dead-letter behaviour is the point of the queue, so it is tested directly
 * rather than only through the HTTP surface. These run against the in-process driver; the
 * Redis driver is configured with the same attempt count and backoff curve.
 */
import { describe, expect, it } from 'vitest';
import { backoffFor, DEFAULTS, type DeliveryJob } from '../src/queue/index.js';
import { memoryQueue } from '../src/queue/memory.js';

const job = (webhookId: string, topic = 'orders/create'): DeliveryJob => ({ webhookId, topic, body: { id: 1 } });
const noDead = async () => {};

describe('backoffFor', () => {
  it('grows exponentially and stays inside the jitter window', () => {
    for (const attempt of [1, 2, 3, 4]) {
      const flat = DEFAULTS.backoffMs * 2 ** (attempt - 1);
      for (let i = 0; i < 50; i++) {
        const d = backoffFor(attempt);
        expect(d).toBeGreaterThanOrEqual(Math.floor(flat * 0.8));
        expect(d).toBeLessThanOrEqual(Math.ceil(flat * 1.2));
      }
    }
  });

  it('is capped, so a long outage does not schedule a retry days out', () => {
    expect(backoffFor(40, { backoffMs: 1_000, maxBackoffMs: 60_000 })).toBeLessThanOrEqual(72_000);
  });

  it('actually varies, otherwise a batch of failures would all retry on the same tick', () => {
    const seen = new Set(Array.from({ length: 40 }, () => backoffFor(3)));
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe('memory queue', () => {
  it('retries a flaky job until it succeeds', async () => {
    const q = memoryQueue({ attempts: 5, backoffMs: 1, maxBackoffMs: 4 });
    let calls = 0;
    await q.work(async () => {
      calls += 1;
      if (calls < 3) throw new Error('downstream hiccup');
    }, { concurrency: 1, onDead: noDead });

    await q.add(job('flaky'));
    await q.drain();

    expect(calls).toBe(3);
    expect((await q.counts()).failed).toBe(0);
    await q.close();
  });

  it('gives up after exactly the configured attempts and dead-letters once', async () => {
    const q = memoryQueue({ attempts: 3, backoffMs: 1, maxBackoffMs: 2 });
    let calls = 0;
    const dead: { job: DeliveryJob; error: string }[] = [];
    await q.work(async () => {
      calls += 1;
      throw new Error('permanently broken');
    }, { concurrency: 1, onDead: async (j, e) => { dead.push({ job: j, error: e.message }); } });

    await q.add(job('doomed'));
    await q.drain();

    expect(calls).toBe(3);
    expect(dead).toHaveLength(1);
    expect(dead[0]?.job.webhookId).toBe('doomed');
    expect(dead[0]?.error).toBe('permanently broken');
    expect((await q.counts()).failed).toBe(1);
    await q.close();
  });

  it('a throwing onDead does not stop the worker', async () => {
    const q = memoryQueue({ attempts: 1, backoffMs: 1 });
    const done: string[] = [];
    await q.work(async (j) => {
      if (j.webhookId === 'bad') throw new Error('nope');
      done.push(j.webhookId);
    }, { concurrency: 1, onDead: async () => { throw new Error('audit write failed'); } });

    await q.add(job('bad'));
    await q.add(job('good'));
    await q.drain();

    expect(done).toEqual(['good']); // the queue kept running after onDead blew up
    await q.close();
  });

  it('never runs more jobs at once than the concurrency allows', async () => {
    const q = memoryQueue({ attempts: 1 });
    let inFlight = 0;
    let peak = 0;
    await q.work(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
    }, { concurrency: 3, onDead: noDead });

    for (let i = 0; i < 20; i++) await q.add(job(`j${i}`));
    await q.drain();

    expect(peak).toBeGreaterThan(1); // it really is running in parallel
    expect(peak).toBeLessThanOrEqual(3);
    await q.close();
  });

  it('processes every job that was added', async () => {
    const q = memoryQueue({ attempts: 2, backoffMs: 1, maxBackoffMs: 2 });
    const seen = new Set<string>();
    let flakes = 0;
    await q.work(async (j) => {
      // Fail the first attempt on a third of them, to mix retries into the batch.
      if (j.webhookId.endsWith('3') && flakes++ < 3) throw new Error('transient');
      seen.add(j.webhookId);
    }, { concurrency: 5, onDead: noDead });

    for (let i = 0; i < 50; i++) await q.add(job(`j${i}`));
    await q.drain();

    expect(seen.size).toBe(50);
    await q.close();
  });
});

/**
 * Prometheus metrics, exposed on GET /metrics.
 *
 * The one that matters most is `webhook_event_lag_seconds`: the wall-clock gap between the
 * moment Shopify says the event happened and the moment this service finished applying it.
 * Processing duration alone cannot see a backlog — a queue can be an hour behind while every
 * individual job still completes in 20ms. Lag is what tells you the data is stale.
 */
import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';

export const registry = new Registry();
registry.setDefaultLabels({ service: 'shopify-apparel-sync' });
collectDefaultMetrics({ register: registry });

/** Outcome of the HTTP delivery itself, before any work is done. */
export const deliveries = new Counter({
  name: 'webhook_deliveries_total',
  help: 'Shopify webhook deliveries received, by what the HTTP layer did with them',
  labelNames: ['topic', 'result'] as const, // accepted | duplicate | unsigned | malformed | ignored
  registers: [registry],
});

/** Outcome of the queued job. */
export const jobs = new Counter({
  name: 'webhook_jobs_total',
  help: 'Queued webhook jobs by terminal outcome',
  labelNames: ['topic', 'result'] as const, // completed | retried | dead
  registers: [registry],
});

export const processing = new Histogram({
  name: 'webhook_processing_duration_seconds',
  help: 'Time spent inside the handler for one webhook job',
  labelNames: ['topic'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

/**
 * Shopify's event timestamp → applied. Buckets run to an hour because the failure this is
 * meant to catch is a backlog, not a slow handler.
 */
export const eventLag = new Histogram({
  name: 'webhook_event_lag_seconds',
  help: 'Seconds between the event happening in Shopify and this service applying it',
  labelNames: ['topic'] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300, 900, 3600],
  registers: [registry],
});

export const queueDepth = new Gauge({
  name: 'webhook_queue_depth',
  help: 'Jobs in the webhook queue by state',
  labelNames: ['state'] as const, // waiting | active | delayed | failed
  registers: [registry],
});

export const deadLetters = new Counter({
  name: 'webhook_dead_letters_total',
  help: 'Jobs that exhausted every retry and were written to the dead-letter table',
  labelNames: ['topic'] as const,
  registers: [registry],
});

export const httpAccepted = new Histogram({
  name: 'webhook_ack_duration_seconds',
  help: 'Time to acknowledge a delivery back to Shopify (verify + enqueue only)',
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 1, 5],
  registers: [registry],
});

/**
 * Shopify sends the trigger time as a header on newer deliveries; older ones only carry a
 * timestamp in the payload. Returns undefined rather than guessing, so a missing timestamp
 * shows up as no observation instead of a fabricated zero.
 */
export function eventTimestamp(headers: Record<string, string | string[] | undefined>, body: unknown): Date | undefined {
  const raw = headers['x-shopify-triggered-at'] ?? headers['shopify-triggered-at'];
  const header = Array.isArray(raw) ? raw[0] : raw;
  const candidate =
    header ??
    (typeof body === 'object' && body !== null
      ? ((body as Record<string, unknown>).updated_at as string | undefined) ?? ((body as Record<string, unknown>).created_at as string | undefined)
      : undefined);
  if (!candidate) return undefined;
  const d = new Date(candidate);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export function observeLag(topic: string, eventAt: Date | undefined) {
  if (!eventAt) return;
  const seconds = (Date.now() - eventAt.getTime()) / 1000;
  // A clock skew that puts the event in the future would otherwise record a negative lag.
  if (seconds >= 0) eventLag.labels(topic).observe(seconds);
}

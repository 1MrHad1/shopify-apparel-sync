/**
 * Load test for the webhook ingress.
 *
 *   docker compose up --build -d
 *   k6 run load/webhooks.js
 *
 * What this measures is the acknowledgement path only: verify the HMAC, claim the delivery,
 * enqueue, reply 202. That is the number Shopify cares about, because it times a delivery out
 * at around five seconds. How fast the work then drains is a different question, and the
 * answer to that one is webhook_event_lag_seconds on the Grafana dashboard, not a k6 number.
 *
 * Every request is signed properly. An unsigned flood would measure the 401 path and prove
 * nothing, which is an easy way to publish a meaningless benchmark.
 */
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const SECRET = __ENV.SHOPIFY_CLIENT_SECRET || 'shpss_local_dev_secret';

const duplicates = new Counter('deliveries_deduplicated');

const SUMMARY_PATH = __ENV.SUMMARY_PATH || 'load/last-run.json';

export const options = {
  // k6's default trend stats stop at p95, which is exactly the tail worth looking at.
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  stages: [
    { duration: '20s', target: 50 },   // warm up
    { duration: '60s', target: 200 },  // sustained
    { duration: '20s', target: 0 },    // ramp down
  ],
  thresholds: {
    // Shopify's delivery timeout is around 5s. A p99 above 500ms means the ack path is doing
    // work it should have handed to the queue.
    'http_req_duration{expected_response:true}': ['p(95)<250', 'p(99)<500'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
};

const SKUS = ['TL-TEE-BLK-M', 'TL-TEE-BLK-L', 'TL-HOOD-SND-L', 'TL-TEE-WHT-S', 'TL-JOG-GRY-M'];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

function order(n) {
  return {
    id: 6000000000000 + n,
    name: `#${20000 + n}`,
    created_at: new Date().toISOString(),
    financial_status: 'paid',
    currency: 'INR',
    total_price: '1798.00',
    line_items: [
      { id: n * 2, variant_id: 1002, sku: pick(SKUS), quantity: 1 + (n % 3), price: '899.00' },
      { id: n * 2 + 1, variant_id: 1010, sku: pick(SKUS), quantity: 1, price: '899.00' },
    ],
  };
}

function inventoryLevel(n) {
  return {
    inventory_item_id: 5000 + (n % 40),
    location_id: 1,
    available: n % 97,
    updated_at: new Date().toISOString(),
  };
}

function deliver(topic, payload, webhookId) {
  const body = JSON.stringify(payload);
  const triggeredAt = new Date().toISOString();
  const res = http.post(`${BASE}/webhooks/shopify`, body, {
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Topic': topic,
      'X-Shopify-Webhook-Id': webhookId,
      // Drives webhook_event_lag_seconds: without it the service has only the payload
      // timestamp to go on and the lag metric gets no useful observation.
      'X-Shopify-Triggered-At': triggeredAt,
      'X-Shopify-Shop-Domain': 'threadline-dev.myshopify.com',
      'X-Shopify-Hmac-SHA256': crypto.hmac('sha256', SECRET, body, 'base64'),
    },
    tags: { topic },
  });
  check(res, {
    'accepted or deduplicated': (r) => r.status === 202 || r.status === 200,
    'never rejected the signature': (r) => r.status !== 401,
  });
  if (res.status === 200 && String(res.body).includes('duplicate')) duplicates.add(1);
  return res;
}

export default function () {
  const n = Number(`${__VU}${__ITER}`);
  // Roughly the real mix: inventory churns far more often than orders arrive.
  if (__ITER % 4 === 0) {
    deliver('orders/create', order(n), `load-order-${__VU}-${__ITER}`);
  } else {
    deliver('inventory_levels/update', inventoryLevel(n), `load-inv-${__VU}-${__ITER}`);
  }
}

export function handleSummary(data) {
  const m = data.metrics;
  const q = (name, stat) => (m[name] && m[name].values[stat] != null ? m[name].values[stat].toFixed(2) : 'n/a');
  const lines = [
    '',
    'Webhook ingress (verify + claim + enqueue + 202)',
    '------------------------------------------------',
    `  requests        ${m.http_reqs ? m.http_reqs.values.count : 0}`,
    `  throughput      ${m.http_reqs ? m.http_reqs.values.rate.toFixed(1) : 0} req/s`,
    `  p50             ${q('http_req_duration', 'med')} ms`,
    `  p95             ${q('http_req_duration', 'p(95)')} ms`,
    `  p99             ${q('http_req_duration', 'p(99)')} ms`,
    `  max             ${q('http_req_duration', 'max')} ms`,
    `  failed          ${m.http_req_failed ? (m.http_req_failed.values.rate * 100).toFixed(2) : 0}%`,
    `  deduplicated    ${m.deliveries_deduplicated ? m.deliveries_deduplicated.values.count : 0}`,
    '',
    '  Drain rate and backlog are not measured here. See webhook_event_lag_seconds in Grafana.',
    '',
  ].join('\n');
  return { stdout: lines, [SUMMARY_PATH]: JSON.stringify(data, null, 2) };
}

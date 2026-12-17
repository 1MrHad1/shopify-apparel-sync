# shopify-apparel-sync

A Shopify backend service for an apparel brand. It keeps Shopify, a PostgreSQL database and a
warehouse (3PL/ERP) in sync. Built with **Node.js, TypeScript, Fastify and PostgreSQL**.
Personal project by Haseeb Ahmed Danish. "Threadline" is a fictional demo brand.

```
            webhooks (HMAC-verified, deduplicated)      ┌──────────────────────────┐
  Shopify ───────────────────────────────────────────▶  │  API (Fastify)           │
  store   ◀───────────────────────────────────────────  │  verify → claim →        │
          Admin GraphQL: catalogue pull,                │  enqueue → 202           │
          inventorySetQuantities (CAS + idempotent)     └────────────┬─────────────┘
                                                                     │ BullMQ on Redis
                                                        ┌────────────▼─────────────┐
                                                        │  worker × N              │ ◀─ REST (JSON) ─┐
                                                        │  retry · backoff ·       │                 │ warehouse
                                                        │  dead letter · replay    │ ◀─ SOAP (XML) ──┘ / 3PL
                                                        └────────────┬─────────────┘
                                                                     │ SQL
                                                               PostgreSQL
            products · variants (size × colour) · inventory · orders · ledger
            webhook_deliveries (dedupe) · webhook_dead_letters (what we gave up on)

  Prometheus scrapes the API and every worker replica; Grafana renders the pipeline.
```

## What it does

| Area | Details |
| --- | --- |
| **Webhooks** | `orders/create`, `orders/updated`, `inventory_levels/update`, `products/create`, `products/update` and `products/delete` go to `POST /webhooks/shopify`. The HMAC-SHA256 of the raw body is checked in constant time, `X-Shopify-Webhook-Id` is deduplicated in PostgreSQL, and the delivery is queued and acknowledged with a 202. Each topic is then handled in a transaction by a worker, and a stale out-of-order update can't overwrite newer stock. |
| **Queue and retries** | Deliveries are processed off a queue rather than inside the request. Shopify allows a delivery about five seconds and retries a non-2xx 19 times over 48 hours before dropping it permanently, so doing the work inline put the retry policy in Shopify's hands and turned a slow dependency into a redelivery storm. Workers retry with exponential backoff **and jitter**, and anything that exhausts its attempts lands in `webhook_dead_letters` with its payload, listable and replayable over the API. Two drivers sit behind one interface, mirroring `src/db`: **BullMQ on Redis** in production, and an in-process queue with identical retry semantics so the tests and `npm run dev` need no infrastructure. |
| **Observability** | Prometheus metrics on `/metrics` behind the same Bearer key, with a provisioned Grafana dashboard. The one that matters is `webhook_event_lag_seconds`, the gap between when Shopify says an event happened and when it was applied: handler duration cannot see a backlog, because a queue can be a minute behind while every individual job still finishes in 50ms. Counters cover deliveries by outcome, job results, dead letters, queue depth by state, and acknowledgement time. Workers expose their own endpoint, since the counters live in the memory of whichever process increments them. |
| **Admin GraphQL** | Paginated catalogue and inventory pulls, and stock writes with `inventorySetQuantities`. The client reads Shopify's cost-based rate limit (leaky bucket), waits exactly as long as the bucket needs after `THROTTLED`, retries 429/5xx with jittered backoff, refreshes the token on 401, and turns `userErrors` into typed errors. Every operation was validated against the 2026-07 schema. |
| **Auth** | Dev Dashboard app with the **client credentials grant**: 24-hour tokens, cached and refreshed before expiry, with one in-flight request shared between callers. Legacy static tokens are also supported. The service's own API uses a Bearer key compared in constant time. Secrets are redacted from logs. |
| **Warehouse** | One `WarehouseClient` interface with **REST/JSON** and **SOAP 1.1/XML** implementations: envelope building, namespaces, faults, batching and timeouts. A mock 3PL serves both protocols for development. |
| **Reconciliation** | Warehouse sellable stock (on hand − allocated) → Shopify `available`. It uses **compare-and-swap** (`changeFromQuantity`), so a sale that lands mid-sync is never overwritten (it re-reads and retries once), and an **idempotency key** per change so retries never double-apply. A jump over `RECONCILE_MAX_DELTA` is held for review. Every decision is written to an inventory ledger. Supports a dry-run mode. |
| **PostgreSQL** | A normalised schema (products → variants with size and colour → inventory per location, orders → lines, webhook log, ledger, sync runs) with indexes, versioned migrations, and upserts everywhere so replays are harmless. |
| **Ops** | Validated config (fails fast on boot), structured logs, `/health`, graceful shutdown, a multi-stage Dockerfile (non-root user, healthcheck), a one-command `docker compose` stack (API, workers, Postgres, Redis, Prometheus, Grafana), and GitHub Actions CI (typecheck, tests on Node 20 and 22, tests against a real Postgres 16 service, build, end-to-end demo, Docker build). |

## Try it in one command (no Shopify account needed)

```bash
npm install
npm run demo
```

This starts the real HTTP server with an embedded PostgreSQL, the mock SOAP warehouse, and an
in-memory stand-in for the Shopify Admin API, then drives it over HTTP:

1. Pulls the catalogue.
2. Sends a signed `orders/create`, then the same delivery again (deduplicated), then a forged one (401).
3. Reconciles stock, first as a dry run, then for real.
4. Prints the low-stock report.

## Tests

```bash
npm test          # 33 tests, ~5 s: webhooks, HMAC, the GraphQL client (throttling, retries,
                  # token refresh), token caching, REST + SOAP clients, reconciliation (including
                  # a sale landing mid-sync), and the authenticated API
```

Tests run against real PostgreSQL semantics. Locally they use [PGlite](https://pglite.dev)
(Postgres compiled to WebAssembly, no Docker needed). In CI they also run against a Postgres 16
server via `TEST_DATABASE_URL`, with a fresh schema per test.

## Run it against a real Shopify dev store

1. In the [Dev Dashboard](https://dev.shopify.com), create an app and a **dev store** in the same
   organisation. Give the app the scopes in `shopify.app.toml` and install it on the store.
2. Run `cp .env.example .env`, then fill in `SHOPIFY_SHOP`, `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` and `API_KEY`.
3. `npm run seed:store` creates the Threadline catalogue (size × colour variants, SKUs, stock) and prints your location ID. Put it in `.env` as `SHOPIFY_LOCATION_ID`.
4. In one terminal run `npm run mock:warehouse`, and in another run `npm run dev`.
5. Expose port 3000 over HTTPS (e.g. a Cloudflare tunnel), then run `npm run webhooks:register -- https://<your-url>`.
6. Use the API:

```bash
curl -X POST localhost:3000/api/sync/catalogue      -H "Authorization: Bearer $API_KEY"
curl -X POST "localhost:3000/api/reconcile?dryRun=true" -H "Authorization: Bearer $API_KEY"
curl localhost:3000/api/stock/low                  -H "Authorization: Bearer $API_KEY"
curl localhost:3000/api/orders                     -H "Authorization: Bearer $API_KEY"
```

## API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/webhooks/shopify` | Shopify HMAC | Webhook deliveries |
| GET | `/health` | none | Liveness and database check |
| GET | `/metrics` | Bearer | Prometheus exposition. Workers serve their own on `METRICS_PORT` |
| GET | `/api/dead-letters?limit=&all=` | Bearer | Deliveries that exhausted every retry |
| POST | `/api/dead-letters/:id/replay` | Bearer | Put one back on the queue (idempotent) |
| GET | `/api/stock/low?threshold=` | Bearer | Low stock with 30-day sales, most urgent first |
| GET | `/api/orders?limit=` | Bearer | Recent orders with lines |
| POST | `/api/sync/catalogue` | Bearer | Full pull of products, variants and stock |
| POST | `/api/reconcile?dryRun=` | Bearer | Warehouse → Shopify reconciliation (409 if already running) |

## Layout

```
src/config.ts               zod-validated environment
src/db/                     pg / PGlite adapter, migrations
src/repo.ts                 all SQL (upserts, dedupe claim, ledger, dead letters, reports)
src/queue/                  Queue interface + BullMQ/Redis and in-process drivers
src/metrics.ts              Prometheus metrics, including the event-lag histogram
src/metrics-server.ts       /metrics for processes with no HTTP surface (the worker)
src/worker.ts               standalone worker process
src/shopify/auth.ts         client credentials grant with token cache
src/shopify/admin.ts        GraphQL client: cost-based throttling, retries, userErrors
src/shopify/queries.ts      validated Admin GraphQL operations
src/shopify/webhooks.ts     HMAC verification, payload types
src/sync/                   webhook handlers, catalogue pull, reconciliation
src/warehouse/client.ts     REST and SOAP clients
src/mock/                   mock warehouse (REST + SOAP)
scripts/                    seed a dev store, register webhooks, demo
test/                       vitest suite + an in-memory fake of the Admin API
load/webhooks.js            k6 load test (signs every delivery properly)
ops/                        prometheus config, provisioned Grafana dashboard
docker-compose.yml          API + workers + Postgres + Redis + Prometheus + Grafana
```

## Run the whole stack

```bash
docker compose up --build
```

Brings up the API, two worker replicas, PostgreSQL, Redis, Prometheus, Grafana and the mock
warehouse. Grafana is on <http://localhost:3001> with the dashboard already provisioned and
anonymous viewing on; the API is on 3000 and Prometheus on 9090. All three are overridable
(`API_PORT`, `GRAFANA_PORT`, `PROMETHEUS_PORT`), because 3000 is the most contested port on
any developer's machine.

The API and the worker are the same image with a different command. That is the point: the API
is scaled on request volume and the worker on webhook throughput, and those are different
numbers. `RUN_WORKER_IN_API=true` (the default outside compose) keeps `npm start` a working
single-process service.

## Under load

```bash
docker compose up --build -d
k6 run load/webhooks.js
```

The load test signs every delivery with a real HMAC. An unsigned flood would measure the 401
path and prove nothing, which is an easy way to publish a meaningless number.

**What it measures is the acknowledgement path only**: verify, claim, enqueue, reply 202. That
is the number Shopify cares about, because it times a delivery out at around five seconds. How
fast the backlog then drains is a different question, and the answer to that one is on the
dashboard, not in the k6 output.

![Grafana dashboard under load](docs/dashboard.png)

That screenshot is the argument for the lag metric in one picture: acknowledgement is flat at
about 70ms and the handler itself finishes in about 70ms, while event lag climbs past 30
seconds because the queue is 25,000 deep. Every individual timer looks healthy. The data on the
other side is half a minute stale.

### The connection pool was the bottleneck, not the HMAC

The ack path writes a row to claim each delivery, so it needs a database connection per
request. With the default pool of 10 that pool *is* a queue in front of the queue. Two
back-to-back runs of the same profile, same machine, nothing else running:

| | `DATABASE_POOL_MAX=10` | `DATABASE_POOL_MAX=40` |
| --- | --- | --- |
| throughput | 1,070 req/s | **1,735 req/s** |
| p50 | 50.2 ms | 47.5 ms |
| p95 | 284.1 ms | **133.4 ms** |
| p99 | 606.2 ms | **244.7 ms** |
| max | 1,108 ms | 696 ms |
| failed | 0.00% | 0.00% |
| k6 thresholds | crossed | passed |

Worker drain measured separately, once ingest stopped: **about 2,000 jobs/s** across two
replicas at concurrency 8, with a handler p99 of ~50ms per topic and zero dead letters across
roughly 500,000 deliveries.

Honest caveats, because a benchmark without them is marketing. This is a laptop running Docker
Desktop, not a benchmark rig, and the run-to-run spread is real: a third run at pool 40, taken
while the same machine was rendering the Grafana dashboard, gave 1,459 req/s and a p99 of
430ms. The numbers above are useful as a before-and-after on one change, not as a capacity
figure for your hardware. Drain rate is also flattered by measuring it after ingest stops,
since during the test the workers compete with the API for the same database.

## Notes and limits

- **Acknowledging early moves the delivery guarantee to us.** Shopify will not redeliver something it got a 202 for, so `webhook_dead_letters` is the only remaining record that such an event existed. That is a deliberate trade, not an oversight: it buys control over the retry policy and removes the five-second timeout from the critical path, and it is why the dead-letter table lives in PostgreSQL rather than only in Redis.
- **Replay is a retry, not a repair.** Replaying a dead letter runs the same payload through the same handler. If it failed because the payload is wrong, it will fail again and land back in the table. The point is that nothing is silently dropped, not that it will eventually succeed.
- **The in-process queue loses queued work on restart.** It exists so the tests and `npm run dev` need no infrastructure. Production sets `REDIS_URL`; the service logs a warning at boot when it is missing.
- The scheduled reconcile still uses an in-process guard, so it should run on one replica. Migrations are safe to run everywhere at once: they take a PostgreSQL advisory lock, which is what stops the API and the workers racing each other to create the schema on first boot.
- The mock warehouse contract is illustrative. A real 3PL client would follow that vendor's WSDL or OpenAPI.

MIT licence.

# shopify-apparel-sync

A Shopify backend service for an apparel brand. It keeps Shopify, a PostgreSQL database and a
warehouse (3PL/ERP) in sync. Built with **Node.js, TypeScript, Fastify and PostgreSQL**.
Personal project by Haseeb Ahmed Danish. "Threadline" is a fictional demo brand.

```
            webhooks (HMAC-verified, deduplicated)
  Shopify ───────────────────────────────────────▶ ┌─────────────────────┐
  store   ◀─────────────────────────────────────── │  shopify-apparel-   │ ◀── REST (JSON) ──┐
          Admin GraphQL: catalogue pull,           │  sync  (Fastify)    │                   │ warehouse
          inventorySetQuantities (CAS+idempotent)  │                     │ ◀── SOAP (XML) ───┘ / 3PL
                                                   └──────────┬──────────┘
                                                              │ SQL
                                                        PostgreSQL
                              products · variants (size × colour) · inventory · orders · ledger
```

## What it does

| Area | Details |
| --- | --- |
| **Webhooks** | `orders/create`, `orders/updated`, `inventory_levels/update`, `products/create`, `products/update` and `products/delete` go to `POST /webhooks/shopify`. The HMAC-SHA256 of the raw body is checked in constant time, `X-Shopify-Webhook-Id` is deduplicated, and each topic is handled in a transaction. A failure returns 500 so Shopify retries, and a stale out-of-order update can't overwrite newer stock. |
| **Admin GraphQL** | Paginated catalogue and inventory pulls, and stock writes with `inventorySetQuantities`. The client reads Shopify's cost-based rate limit (leaky bucket), waits exactly as long as the bucket needs after `THROTTLED`, retries 429/5xx with jittered backoff, refreshes the token on 401, and turns `userErrors` into typed errors. Every operation was validated against the 2026-07 schema. |
| **Auth** | Dev Dashboard app with the **client credentials grant**: 24-hour tokens, cached and refreshed before expiry, with one in-flight request shared between callers. Legacy static tokens are also supported. The service's own API uses a Bearer key compared in constant time. Secrets are redacted from logs. |
| **Warehouse** | One `WarehouseClient` interface with **REST/JSON** and **SOAP 1.1/XML** implementations: envelope building, namespaces, faults, batching and timeouts. A mock 3PL serves both protocols for development. |
| **Reconciliation** | Warehouse sellable stock (on hand − allocated) → Shopify `available`. It uses **compare-and-swap** (`changeFromQuantity`), so a sale that lands mid-sync is never overwritten (it re-reads and retries once), and an **idempotency key** per change so retries never double-apply. A jump over `RECONCILE_MAX_DELTA` is held for review. Every decision is written to an inventory ledger. Supports a dry-run mode. |
| **PostgreSQL** | A normalised schema (products → variants with size and colour → inventory per location, orders → lines, webhook log, ledger, sync runs) with indexes, versioned migrations, and upserts everywhere so replays are harmless. |
| **Ops** | Validated config (fails fast on boot), structured logs, `/health`, graceful shutdown, a multi-stage Dockerfile (non-root user, healthcheck), and GitHub Actions CI (typecheck, tests on Node 20 and 22, tests against a real Postgres 16 service, build, end-to-end demo, Docker build). |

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
| GET | `/api/stock/low?threshold=` | Bearer | Low stock with 30-day sales, most urgent first |
| GET | `/api/orders?limit=` | Bearer | Recent orders with lines |
| POST | `/api/sync/catalogue` | Bearer | Full pull of products, variants and stock |
| POST | `/api/reconcile?dryRun=` | Bearer | Warehouse → Shopify reconciliation (409 if already running) |

## Layout

```
src/config.ts               zod-validated environment
src/db/                     pg / PGlite adapter, migrations
src/repo.ts                 all SQL (upserts, dedupe claim, ledger, reports)
src/shopify/auth.ts         client credentials grant with token cache
src/shopify/admin.ts        GraphQL client: cost-based throttling, retries, userErrors
src/shopify/queries.ts      validated Admin GraphQL operations
src/shopify/webhooks.ts     HMAC verification, payload types
src/sync/                   webhook handlers, catalogue pull, reconciliation
src/warehouse/client.ts     REST and SOAP clients
src/mock/                   mock warehouse (REST + SOAP)
scripts/                    seed a dev store, register webhooks, demo
test/                       vitest suite + an in-memory fake of the Admin API
```

## Notes and limits

- Single instance: the scheduled reconcile uses an in-process guard. For several replicas, move it to a queue or cron job with a database lock.
- The mock warehouse contract is illustrative. A real 3PL client would follow that vendor's WSDL or OpenAPI.

MIT licence.

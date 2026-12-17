/**
 * Schema for an apparel catalogue: products → variants (size × colour, one SKU each) →
 * inventory per location, plus orders, a webhook dedupe log, an inventory ledger and sync runs.
 * Statements are separated by a semicolon at the end of a line.
 */
export const migrations: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE products (
  id            text PRIMARY KEY,               -- gid://shopify/Product/…
  handle        text NOT NULL UNIQUE,
  title         text NOT NULL,
  product_type  text,
  status        text NOT NULL,
  updated_at    timestamptz NOT NULL
);

CREATE TABLE variants (
  id                 text PRIMARY KEY,          -- gid://shopify/ProductVariant/…
  product_id         text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku                text UNIQUE,
  title              text NOT NULL,
  size               text,
  colour             text,
  price              numeric(12, 2) NOT NULL,
  inventory_item_id  text UNIQUE,               -- gid://shopify/InventoryItem/…
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX variants_product_idx ON variants (product_id);

CREATE TABLE inventory_levels (
  inventory_item_id  text NOT NULL,
  location_id        text NOT NULL,
  available          integer NOT NULL,
  on_hand            integer,
  updated_at         timestamptz NOT NULL,
  PRIMARY KEY (inventory_item_id, location_id)
);
CREATE INDEX inventory_levels_low_idx ON inventory_levels (location_id, available);

CREATE TABLE orders (
  id                text PRIMARY KEY,           -- gid://shopify/Order/…
  name              text NOT NULL,              -- #1001
  created_at        timestamptz NOT NULL,
  financial_status  text,
  currency          text NOT NULL,
  total             numeric(12, 2) NOT NULL,
  raw               jsonb NOT NULL
);

CREATE TABLE order_lines (
  order_id    text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  line_id     text NOT NULL,
  variant_id  text,
  sku         text,
  quantity    integer NOT NULL CHECK (quantity > 0),
  price       numeric(12, 2) NOT NULL,
  PRIMARY KEY (order_id, line_id)
);
CREATE INDEX order_lines_sku_idx ON order_lines (sku);

-- Shopify can deliver a webhook more than once; the delivery id makes processing idempotent
CREATE TABLE webhook_deliveries (
  webhook_id    text PRIMARY KEY,
  topic         text NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  error         text
);

-- Every stock change this service makes or observes, with where it came from
CREATE TABLE inventory_ledger (
  id                 bigserial PRIMARY KEY,
  sku                text NOT NULL,
  location_id        text NOT NULL,
  before_qty         integer,
  after_qty          integer NOT NULL,
  source             text NOT NULL CHECK (source IN ('warehouse', 'webhook', 'manual')),
  status             text NOT NULL CHECK (status IN ('applied', 'held', 'failed', 'observed')),
  reference          text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inventory_ledger_sku_idx ON inventory_ledger (sku, created_at DESC);

CREATE TABLE sync_runs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running',
  stats        jsonb
);
`,
  },
  {
    version: 2,
    sql: `
-- A delivery that exhausted every retry. Kept in Postgres rather than only in Redis so the
-- record survives a flush or a queue swap, and so "what did we drop last week" is a SQL query.
CREATE TABLE webhook_dead_letters (
  id            bigserial PRIMARY KEY,
  webhook_id    text NOT NULL,
  topic         text NOT NULL,
  payload       jsonb NOT NULL,
  event_at      timestamptz,
  error         text NOT NULL,
  attempts      integer NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  replayed_at   timestamptz
);
CREATE INDEX webhook_dead_letters_pending_idx ON webhook_dead_letters (created_at DESC) WHERE replayed_at IS NULL;
CREATE INDEX webhook_dead_letters_webhook_idx ON webhook_dead_letters (webhook_id);
`,
  },
];

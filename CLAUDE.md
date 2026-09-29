# CLAUDE.md

Shopify backend service (Node.js, TypeScript, Fastify, PostgreSQL) for a demo apparel brand.

## Commands
- `npm test` (vitest, PGlite) and `npm run typecheck` must pass before committing.
- `npm run demo` runs the full flow in-process, with no accounts needed.
- `npm run dev` needs `.env` (see `.env.example`). Leave DATABASE_URL empty to use PGlite in `./.pglite`.

## Rules
- Validate every Admin GraphQL operation against the schema (Shopify Dev MCP `validate_graphql_codeblocks`) before adding it to `src/shopify/queries.ts`.
- Webhooks: verify the HMAC on the raw body before parsing or trusting anything. Handlers must be idempotent upserts.
- Stock writes go through `inventorySetQuantities` with `changeFromQuantity` and an `@idempotent` key. Never blind-write stock.
- All SQL lives in `src/repo.ts`. Schema changes are new entries in `src/db/migrations.ts`; never edit an applied migration.
- Never commit `.env` or real credentials. This is a personal project, so describe it as one.

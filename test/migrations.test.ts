/**
 * Regression test for a bug that only appeared once the service ran as more than one process.
 *
 * The API and both workers boot at the same time against the same database. Each one used to
 * read an empty schema_migrations, each decided migration 1 was pending, and all three raced
 * to CREATE TABLE products. Two died on a duplicate key in pg_type and the containers
 * crash-looped. PGlite never showed it, because PGlite is one process with one connection.
 *
 * Needs a real PostgreSQL server; CI provides one via TEST_DATABASE_URL.
 */
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { connect } from '../src/db/index.js';

const URL = process.env.TEST_DATABASE_URL;
const describeIfPg = URL ? describe : describe.skip;

describeIfPg('concurrent migrations (needs TEST_DATABASE_URL)', () => {
  it('lets several processes migrate the same empty database at once', async () => {
    const schema = `race_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = new pg.Client({ connectionString: URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);

    // Each "process" gets its own pool pinned to the fresh schema, which is as close to
    // separate containers as a single test runner can get.
    const url = `${URL}${URL!.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}`;

    try {
      const dbs = await Promise.all(Array.from({ length: 5 }, () => connect(url, { poolMax: 2 })));

      // Before the advisory lock this rejected with 23505, duplicate key in pg_type.
      const applied = await dbs[0]!.query<{ count: string }>('SELECT count(*)::text AS count FROM schema_migrations');
      expect(Number(applied[0]!.count)).toBeGreaterThan(0);

      // Applied exactly once each, not once per process.
      const dupes = await dbs[0]!.query('SELECT version FROM schema_migrations GROUP BY version HAVING count(*) > 1');
      expect(dupes).toHaveLength(0);

      // And the schema is actually usable.
      await dbs[0]!.query(`INSERT INTO products (id, handle, title, product_type, status, updated_at)
                           VALUES ('gid://shopify/Product/1', 'h', 't', null, 'active', now())`);
      expect(await dbs[0]!.query('SELECT 1 FROM products')).toHaveLength(1);

      await Promise.all(dbs.map((d) => d.close()));
    } finally {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  }, 30_000);
});

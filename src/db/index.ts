/**
 * One small interface over two drivers:
 *   production  node-postgres pool (DATABASE_URL)
 *   local/test  PGlite, real PostgreSQL compiled to WebAssembly (no Docker needed)
 * The same SQL and migrations run on both.
 */
import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { migrations } from './migrations.js';

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  /** Run `fn` in a transaction; it commits when `fn` resolves and rolls back when it throws. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly driver: 'pg' | 'pglite';
}

export interface ConnectOptions {
  pglitePath?: string;
  /**
   * Connections in the pool. The API needs more than it looks: the webhook ack path writes a
   * row to claim each delivery, so at a few thousand deliveries a second a pool of 10 becomes
   * the queue in front of the queue.
   */
  poolMax?: number;
}

export async function connect(url?: string, options: ConnectOptions = {}): Promise<Db> {
  const db = url ? pgDb(url, undefined, options.poolMax) : await pgliteDb(options.pglitePath ?? './.pglite');
  await migrate(db);
  return db;
}

/**
 * A fresh, migrated database for one test. In-memory PGlite by default; when
 * TEST_DATABASE_URL is set (CI), a throwaway schema on a real PostgreSQL server instead.
 */
export async function memoryDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const db = await pgliteDb(undefined);
    await migrate(db);
    return db;
  }
  const schema = `test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const db = pgDb(url, schema);
  await migrate(db);
  const close = db.close;
  return {
    ...db,
    async close() {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
      await close();
    },
  };
}

function pgDb(url: string, schema?: string, poolMax = 10): Db {
  // TLS is controlled by the URL (?sslmode=require / verify-full), so certificates are
  // verified unless the operator explicitly opts out.
  const pool = new pg.Pool({ connectionString: url, max: poolMax, ...(schema ? { options: `-c search_path=${schema}` } : {}) });
  return {
    driver: 'pg',
    async query(sql, params) {
      return (await pool.query(sql, params as unknown[])).rows;
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({ query: async (sql, params) => (await client.query(sql, params as unknown[])).rows });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function pgliteDb(path: string | undefined): Promise<Db> {
  const lite = path ? await PGlite.create(path) : await PGlite.create();
  return {
    driver: 'pglite',
    async query(sql, params) {
      return (await lite.query(sql, params as unknown[])).rows as never;
    },
    async tx(fn) {
      return lite.transaction(async (t) => fn({ query: async (sql, params) => (await t.query(sql, params as unknown[])).rows as never }));
    },
    close: () => lite.close(),
  };
}

/** Forward-only migrations, tracked in schema_migrations and applied in a transaction each. */
/**
 * Arbitrary but fixed: every process of this service must pick the same number or the lock
 * does not serialise anything.
 */
const MIGRATION_LOCK = 8_472_013;

/**
 * Forward-only migrations, tracked in schema_migrations.
 *
 * The whole thing runs inside one transaction holding an advisory lock, because the API and
 * the workers boot at the same time and all point at the same database. Without the lock they
 * each read an empty schema_migrations, each decide migration 1 is pending, and race to
 * CREATE TABLE products; two of them die on a duplicate key in pg_type. pg_advisory_xact_lock
 * makes the others wait and then find the work already done. It is released on commit, so a
 * process that crashes mid-migration cannot leave the lock held.
 */
async function migrate(db: Db) {
  await db.tx(async (q) => {
    // PGlite is a single process with a single connection, so there is nothing to serialise.
    if (db.driver === 'pg') await q.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await q.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = new Set((await q.query<{ version: number }>('SELECT version FROM schema_migrations')).map((r) => r.version));
    for (const m of migrations) {
      if (applied.has(m.version)) continue;
      for (const statement of m.sql.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) await q.query(statement);
      await q.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
    }
  });
}

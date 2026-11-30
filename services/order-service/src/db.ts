import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';

// Connection settings come from the standard PG* variables (PGHOST, PGUSER, PGPASSWORD, PGDATABASE).
// The role orders_svc has `search_path = orders` and no access to the other schemas (ADR-02).
export const pool = new pg.Pool({
  max: Number(process.env.PG_POOL_MAX ?? 10), // bounded pool per replica (Google Doc section 4)
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

/** Apply pending migrations. Safe with several replicas: an advisory lock serialises them. */
export async function migrate(log: (msg: string) => void): Promise<void> {
  const client = await pool.connect();
  try {
    await runner({
      dbClient: client,
      dir: MIGRATIONS_DIR,
      direction: 'up',
      schema: 'orders',
      migrationsTable: 'pgmigrations',
      checkOrder: true,
      advisoryLockMode: 'wait',
      log,
    });
  } finally {
    client.release();
  }
}

/** Run `fn` in a transaction; rolls back on any error. */
export async function inTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Readiness: the database answers within 1 s. */
export async function databaseIsReachable(): Promise<boolean> {
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1000)),
    ]);
    return true;
  } catch {
    return false;
  }
}

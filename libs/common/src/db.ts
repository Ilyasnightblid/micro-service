import pg from 'pg';
import { runner } from 'node-pg-migrate';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

/**
 * Pool configured from the standard PG* variables (PGHOST, PGUSER, PGPASSWORD, PGDATABASE).
 * Each service connects with its own role, whose search_path is its own schema (ADR-02).
 */
export function createPool(): pg.Pool {
  const pool = new pg.Pool({
    max: Number(process.env.PG_POOL_MAX ?? 10), // bounded pool per replica (Google Doc section 4)
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
  pool.on('error', () => {}); // an idle client lost its connection: the pool replaces it
  return pool;
}

/** Apply pending SQL migrations (node-pg-migrate). Safe with several replicas: an advisory lock serialises them. */
export async function migrate(pool: pg.Pool, schema: string, dir: string, log: (msg: string) => void): Promise<void> {
  const client = await pool.connect();
  try {
    await runner({
      dbClient: client,
      dir,
      direction: 'up',
      schema,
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
export async function inTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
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

/** Readiness check: the database answers within 1 s. */
export async function databaseIsReachable(pool: pg.Pool): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 1000))),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Consumer deduplication: insert the eventId into `processed_events` in the caller's transaction.
 * Returns false if it was already there (duplicate: do nothing, commit, ack).
 */
export async function markProcessed(client: pg.PoolClient, eventId: string): Promise<boolean> {
  const { rowCount } = await client.query('INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING', [eventId]);
  return rowCount === 1;
}

/** True if the eventId was already processed (cheap check before a long, idempotent operation). */
export async function wasProcessed(pool: pg.Pool, eventId: string): Promise<boolean> {
  const { rowCount } = await pool.query('SELECT 1 FROM processed_events WHERE event_id = $1', [eventId]);
  return rowCount === 1;
}

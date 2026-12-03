/**
 * Database pool and migration runner for payment-service.
 * Same pattern as order-service (ADR-02).
 */

import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function runMigrations(pool: pg.Pool, dir: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(2)');
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS pgmigrations (
          id     SERIAL      PRIMARY KEY,
          name   TEXT        NOT NULL UNIQUE,
          run_on TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);

      const { rows: applied } = await client.query<{ name: string }>(
        'SELECT name FROM pgmigrations ORDER BY id',
      );
      const appliedSet = new Set(applied.map((r) => r.name));

      let files: string[];
      try {
        files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
      } catch {
        return;
      }

      for (const file of files) {
        const name = file.replace(/\.sql$/, '');
        if (appliedSet.has(name)) continue;

        const content = await readFile(join(dir, file), 'utf-8');
        const upSql = extractUpMigration(content);

        await client.query('BEGIN');
        try {
          await client.query(upSql);
          await client.query('INSERT INTO pgmigrations (name) VALUES ($1)', [name]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(2)');
    }
  } finally {
    client.release();
  }
}

function extractUpMigration(content: string): string {
  const upMarker = '-- Up Migration';
  const downMarker = '-- Down Migration';
  const upIdx = content.indexOf(upMarker);
  if (upIdx === -1) return content;
  const start = upIdx + upMarker.length;
  const downIdx = content.indexOf(downMarker);
  return content.substring(start, downIdx === -1 ? content.length : downIdx).trim();
}

import { fileURLToPath } from 'node:url';
import { createPool, inTransaction as inTx, migrate as runMigrations, type PoolClient } from '@shop/common/db';

// Role orders_svc, schema `orders` (ADR-02). Connection from the PG* variables.
export const pool = createPool();

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export const migrate = (log: (msg: string) => void) => runMigrations(pool, 'orders', MIGRATIONS_DIR, log);

export const inTransaction = <T>(fn: (client: PoolClient) => Promise<T>) => inTx(pool, fn);

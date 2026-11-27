import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.js';

export type PikapiDb = NodePgDatabase<typeof schema>;

export interface CreateDbOptions {
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  statementTimeoutMs?: number;
  ssl?: PoolConfig['ssl'];
  onError?: (err: Error) => void;
}

export interface DbConnection {
  db: PikapiDb;
  pool: Pool;
  close: () => Promise<void>;
}

export function createPool(databaseUrl: string, options: CreateDbOptions = {}): Pool {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: options.max ?? 10,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    statement_timeout: options.statementTimeoutMs ?? 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: options.ssl,
  });

  // Always attach an error listener so idle-client disconnects or backend
  // restarts never surface as unhandled EventEmitter exceptions that crash Node.
  pool.on('error', (err) => {
    if (options.onError) {
      options.onError(err);
    } else {
      console.error('[pikapi/db] Unexpected Postgres pool idle client error:', err.message);
    }
  });

  return pool;
}

export function createDb(databaseUrlOrPool: string | Pool, options: CreateDbOptions = {}): DbConnection {
  const pool =
    typeof databaseUrlOrPool === 'string'
      ? createPool(databaseUrlOrPool, options)
      : databaseUrlOrPool;
  const db = drizzle(pool, { schema });

  let closePromise: Promise<void> | null = null;

  return {
    db,
    pool,
    close: async () => {
      if (!closePromise) {
        closePromise = pool.end();
      }
      await closePromise;
    },
  };
}

export async function checkDbHealth(
  db: PikapiDb,
  timeoutMs = 2_000,
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const started = performance.now();
  let timer: NodeJS.Timeout | null = null;
  try {
    const queryPromise = db.execute(sql`SELECT 1`);
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Database health check timed out'));
      }, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([queryPromise, timeoutPromise]);
    return {
      ok: true,
      latencyMs: Math.round(performance.now() - started),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : 'Unknown database error',
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

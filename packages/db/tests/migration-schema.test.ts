import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '../src/index.js';

describe('Database Schema, Pool & Initial Migration', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const migrationPath = path.resolve(__dirname, '../migrations/0000_initial.sql');
  const migrationSql = readFileSync(migrationPath, 'utf8');

  it('enables pgvector extension in 0000_initial.sql', () => {
    expect(migrationSql).toContain('CREATE EXTENSION IF NOT EXISTS vector;');
  });

  it('creates all 10 required tables', () => {
    const expectedTables = [
      'users',
      'oauth_tokens',
      'persona_profiles',
      'context_documents',
      'context_chunks',
      'meetings',
      'transcript_segments',
      'agent_turns',
      'meeting_summaries',
      'action_items',
    ];
    for (const table of expectedTables) {
      expect(migrationSql).toContain(`CREATE TABLE "${table}"`);
    }
  });

  it('includes HNSW vector(1024) cosine index, generated tsvector GIN index, and unique constraints', () => {
    expect(migrationSql).toContain('"embedding" vector(1024)');
    expect(migrationSql).toContain('USING hnsw ("embedding" vector_cosine_ops)');
    expect(migrationSql).toContain(
      '"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector(\'english\', content)) STORED',
    );
    expect(migrationSql).toContain('USING gin ("tsv")');
    expect(migrationSql).toContain(
      'CONSTRAINT "meetings_calendar_event_id_unique" UNIQUE("calendar_event_id")',
    );
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX "oauth_tokens_user_provider_idx" ON "oauth_tokens"',
    );
  });

  it('configures Postgres pool defaults and attaches an idle-client error listener', () => {
    const onError = vi.fn();
    const pool = createPool('postgres://pikapi:pikapi@localhost:5432/pikapi', { onError });
    expect(pool.options.max).toBe(10);
    expect(pool.options.idleTimeoutMillis).toBe(30_000);
    expect(pool.options.connectionTimeoutMillis).toBe(5_000);
    expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1);

    // Emitting an idle client error must NOT throw an uncaught exception
    const err = new Error('idle client disconnected');
    expect(() => pool.emit('error', err)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(err);
  });

  it('makes createDb().close() idempotent across repeated calls', async () => {
    const endSpy = vi.fn(async () => {});
    const mockPool = { end: endSpy } as unknown as Pool;
    const conn = createDb(mockPool);

    await Promise.all([conn.close(), conn.close()]);
    await conn.close();
    expect(endSpy).toHaveBeenCalledTimes(1);
  });
});

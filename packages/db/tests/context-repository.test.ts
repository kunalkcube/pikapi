import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { ContextRepository, createDb, sanitizeBm25Query } from '../src/index.js';

interface QueryCall {
  text: string;
  values: unknown[];
}

function createMockChunkRowValues(id: string, sensitivity = 'internal_only') {
  const now = new Date('2026-11-26T05:30:00.000Z');
  // Column order matches `contextChunks` in schema.ts:
  // id, documentId, userId, sourceType, sourceId, sensitivity, chunkIndex, content, contentHash, tsv, embedding, metadataJson, createdAt, updatedAt
  return [
    id,
    '33333333-3333-4333-8333-333333333333',
    '22222222-2222-4222-8222-222222222222',
    'vault',
    'doc-1',
    sensitivity,
    0,
    'OAuth migration finished yesterday; running integration tests today.',
    'abc123hash',
    "'oauth':1 'migrat':2",
    null,
    {},
    now,
    now,
  ];
}

function createMockPool(
  handler: (call: QueryCall) => { rows: unknown[][]; rowCount?: number },
): { pool: Pool; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const mockPool = {
    query: async (
      queryConfig: { text: string; values?: unknown[] } | string,
      values?: unknown[],
    ) => {
      const text = typeof queryConfig === 'string' ? queryConfig : queryConfig.text;
      const params =
        values ?? (typeof queryConfig === 'string' ? [] : (queryConfig.values ?? []));
      const call: QueryCall = { text, values: params };
      calls.push(call);
      const res = handler(call);
      return {
        rows: res.rows,
        rowCount: res.rowCount ?? res.rows.length,
      };
    },
    end: async () => {},
  } as unknown as Pool;

  return { pool: mockPool, calls };
}

describe('ContextRepository vector & BM25 search SQL filtering', () => {
  const userId = '22222222-2222-4222-8222-222222222222';
  const chunkId = '44444444-4444-4444-8444-444444444444';

  it('searchVectorChunks enforces userId, allowedSensitivities, and non-null embedding', async () => {
    const { pool, calls } = createMockPool(() => ({
      rows: [[...createMockChunkRowValues(chunkId), 0.91]],
    }));

    const { db } = createDb(pool);
    const repo = new ContextRepository(db);
    const queryEmbedding = Array.from({ length: 1024 }, () => 0.01);

    const hits = await repo.searchVectorChunks({
      userId,
      queryEmbedding,
      allowedSensitivities: ['public_team', 'internal_only'],
      limit: 5,
    });

    expect(hits).toHaveLength(1);
    expect(hits[0]!.chunk.id).toBe(chunkId);
    expect(hits[0]!.score).toBeCloseTo(0.91);

    expect(calls).toHaveLength(1);
    const sqlText = calls[0]!.text;
    expect(sqlText).toContain('"context_chunks"."user_id" = $');
    expect(sqlText).toContain('"context_chunks"."sensitivity" in');
    expect(sqlText).toContain('"context_chunks"."embedding" is not null');
    expect(sqlText).toContain('<=>');
    expect(calls[0]!.values).toContain('public_team');
    expect(calls[0]!.values).toContain('internal_only');
    expect(calls[0]!.values).not.toContain('restricted');
  });

  it('searchVectorChunks rejects non-finite embedding values without hitting Postgres', async () => {
    const { pool, calls } = createMockPool(() => ({ rows: [] }));
    const { db } = createDb(pool);
    const repo = new ContextRepository(db);

    const badEmbedding = Array.from({ length: 1024 }, () => 0.01);
    badEmbedding[10] = Number.NaN;
    expect(await repo.searchVectorChunks({ userId, queryEmbedding: badEmbedding })).toEqual([]);

    badEmbedding[10] = Number.POSITIVE_INFINITY;
    expect(await repo.searchVectorChunks({ userId, queryEmbedding: badEmbedding })).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('searchBm25Chunks enforces userId, allowedSensitivities, broad OR-fallback, and plainto_tsquery', async () => {
    const { pool, calls } = createMockPool(() => ({
      rows: [[...createMockChunkRowValues(chunkId), 0.75]],
    }));

    const { db } = createDb(pool);
    const repo = new ContextRepository(db);

    const hits = await repo.searchBm25Chunks({
      userId,
      queryText: 'OAuth migration status',
      allowedSensitivities: ['public_team', 'internal_only'],
      limit: 5,
    });

    expect(hits).toHaveLength(1);
    expect(hits[0]!.chunk.id).toBe(chunkId);
    expect(hits[0]!.score).toBeCloseTo(0.75);

    expect(calls).toHaveLength(1);
    const sqlText = calls[0]!.text;
    expect(sqlText).toContain('"context_chunks"."user_id" = $');
    expect(sqlText).toContain('"context_chunks"."sensitivity" in');
    expect(sqlText).toContain("plainto_tsquery('english'");
    expect(sqlText).toContain("replace(plainto_tsquery('english'");
    expect(sqlText).toContain('ts_rank(');
    expect(calls[0]!.values).not.toContain('restricted');
  });

  it('returns empty immediately for blank, punctuation-only, or stopword-only BM25 queries and bounds very long queries', async () => {
    const { pool, calls } = createMockPool(() => ({
      rows: [[...createMockChunkRowValues(chunkId), 0.42]],
    }));
    const { db } = createDb(pool);
    const repo = new ContextRepository(db);

    expect(sanitizeBm25Query('   ')).toBeNull();
    expect(sanitizeBm25Query('??? !!! --- ... $$$ &&& |||')).toBeNull();
    expect(sanitizeBm25Query('the and or of to in is are for with')).toBeNull();

    const vectorEmpty = await repo.searchVectorChunks({
      userId,
      queryEmbedding: Array.from({ length: 1024 }, () => 0.1),
      allowedSensitivities: [],
    });
    const bm25Blank = await repo.searchBm25Chunks({ userId, queryText: '   ' });
    const bm25Punct = await repo.searchBm25Chunks({ userId, queryText: '!!! ??? --- () []' });
    const bm25Stops = await repo.searchBm25Chunks({
      userId,
      queryText: 'the and of to in for on with',
    });

    expect(vectorEmpty).toEqual([]);
    expect(bm25Blank).toEqual([]);
    expect(bm25Punct).toEqual([]);
    expect(bm25Stops).toEqual([]);
    expect(calls).toHaveLength(0);

    // Very long query is bounded to safe token count and character length
    const hugeQuery = Array.from({ length: 200 }, (_, i) => `architecturetoken${i}`).join(' ');
    const sanitized = sanitizeBm25Query(hugeQuery);
    expect(sanitized).not.toBeNull();
    expect(sanitized!.length).toBeLessThanOrEqual(500);
    expect(sanitized!.split(' ').length).toBeLessThanOrEqual(32);

    const longHits = await repo.searchBm25Chunks({ userId, queryText: hugeQuery, limit: 9999 });
    expect(longHits).toHaveLength(1);
    expect(calls).toHaveLength(1);
    // Clamped to max 100
    expect(calls[0]!.values).toContain(100);
  });

  it('deleteDocumentForUser and findDocumentByIdForUser scope queries by id and userId', async () => {
    const docId = '33333333-3333-4333-8333-333333333333';
    const { pool, calls } = createMockPool(() => ({
      rows: [[docId]],
    }));
    const { db } = createDb(pool);
    const repo = new ContextRepository(db);

    const deleted = await repo.deleteDocumentForUser(userId, docId);
    expect(deleted).toBe(true);
    expect(calls[0]!.text).toContain('delete from "context_documents"');
    expect(calls[0]!.text).toContain('"context_documents"."id" = $');
    expect(calls[0]!.text).toContain('"context_documents"."user_id" = $');
    expect(calls[0]!.values).toEqual([docId, userId]);

    await repo.findDocumentByIdForUser(userId, docId);
    expect(calls[1]!.text).toContain('"context_documents"."id" = $');
    expect(calls[1]!.text).toContain('"context_documents"."user_id" = $');
    expect(calls[1]!.values).toEqual([docId, userId, 1]);
  });
});

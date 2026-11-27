import type { ContextChunkRow, ContextDocumentRow } from '@pikapi/db';
import { describe, expect, it } from 'vitest';
import {
  HybridRetriever,
  IncrementalContextIndexer,
  chunkText,
  reciprocalRankFusion,
  sha256ContentHash,
} from '../src/index.js';

function makeChunk(id: string, content: string): ContextChunkRow {
  const now = new Date();
  return {
    id,
    documentId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    sourceType: 'vault',
    sourceId: 'doc-1',
    sensitivity: 'internal_only',
    chunkIndex: 0,
    content,
    contentHash: sha256ContentHash(content),
    tsv: '',
    embedding: null,
    metadataJson: {},
    createdAt: now,
    updatedAt: now,
  };
}

describe('HybridRetriever, RRF & IncrementalContextIndexer', () => {
  it('fuses vector and BM25 rankings using Reciprocal Rank Fusion (k=60)', () => {
    const chunkA = makeChunk('chunk-a', 'Only high in vector');
    const chunkB = makeChunk('chunk-b', 'Ranked 2nd in both vector and BM25');
    const chunkC = makeChunk('chunk-c', 'Only high in BM25');

    const vectorHits = [
      { chunk: chunkA, score: 0.92 },
      { chunk: chunkB, score: 0.88 },
    ];
    const bm25Hits = [
      { chunk: chunkC, score: 0.81 },
      { chunk: chunkB, score: 0.77 },
    ];

    const fused = reciprocalRankFusion(vectorHits, bm25Hits, { k: 60, limit: 3 });
    expect(fused.map((h) => h.chunk.id)).toEqual(['chunk-b', 'chunk-a', 'chunk-c']);
    // chunk-b: 1/62 + 1/62 = 2/62
    expect(fused[0]!.rrfScore).toBeCloseTo(2 / 62, 6);
    expect(fused[0]!.vectorRank).toBe(2);
    expect(fused[0]!.bm25Rank).toBe(2);
    // chunk-a: 1/61
    expect(fused[1]!.rrfScore).toBeCloseTo(1 / 61, 6);
  });

  it('HybridRetriever falls back cleanly to BM25 when embedding request fails', async () => {
    const chunk = makeChunk('11111111-1111-4111-8111-111111111111', 'Deepgram STT runs on 16kHz PCM');
    const retriever = new HybridRetriever({
      contextRepo: {
        searchVectorChunks: async () => [],
        searchBm25Chunks: async () => [{ chunk, score: 0.8 }],
      },
      embeddingsClient: {
        embed: async () => {
          throw new Error('verloc embeddings unavailable');
        },
      },
    });

    const result = await retriever.retrieve({
      userId: '33333333-3333-4333-8333-333333333333',
      query: 'Deepgram sample rate',
    });

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]!.chunk.id).toBe(chunk.id);
  });

  it('HybridRetriever bounds slow live vector search with liveVectorTimeoutMs and returns BM25 hits quickly', async () => {
    const bm25Chunk = makeChunk(
      '11111111-1111-4111-8111-111111111112',
      'Q4 release freeze is Friday at 5pm',
    );
    const retriever = new HybridRetriever({
      liveVectorTimeoutMs: 40,
      contextRepo: {
        searchVectorChunks: async () => [],
        searchBm25Chunks: async () => [{ chunk: bm25Chunk, score: 0.9 }],
      },
      embeddingsClient: {
        embed: async () => {
          await new Promise((r) => setTimeout(r, 500));
          return [Array.from({ length: 1024 }, () => 0.1)];
        },
      },
    });

    const start = performance.now();
    const result = await retriever.retrieve({
      userId: '33333333-3333-4333-8333-333333333333',
      query: 'release freeze',
      liveCall: true,
    });
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(250);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]!.chunk.id).toBe(bm25Chunk.id);
  });

  it('IncrementalContextIndexer skips re-embedding unchanged chunks by contentHash', async () => {
    const now = new Date();
    const docId = '22222222-2222-4222-8222-222222222222';
    const userId = '33333333-3333-4333-8333-333333333333';
    let storedChunks: ContextChunkRow[] = [];
    const embeddedBatches: string[][] = [];

    const indexer = new IncrementalContextIndexer({
      contextRepo: {
        upsertDocument: async (input): Promise<ContextDocumentRow> => ({
          id: docId,
          userId: input.userId,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          title: input.title,
          sensitivity: input.sensitivity,
          metadataJson: input.metadataJson ?? {},
          syncedAt: now,
          createdAt: now,
          updatedAt: now,
        }),
        listChunksByDocument: async () => storedChunks,
        replaceDocumentChunks: async (doc, chunks) => {
          storedChunks = chunks.map((c, idx) => ({
            id: `00000000-0000-4000-8000-00000000000${idx + 1}`,
            documentId: doc.id,
            userId: doc.userId,
            sourceType: doc.sourceType,
            sourceId: doc.sourceId,
            sensitivity: doc.sensitivity,
            chunkIndex: c.chunkIndex,
            content: c.content,
            contentHash: c.contentHash,
            tsv: '',
            embedding: c.embedding ?? null,
            metadataJson: c.metadataJson ?? {},
            createdAt: now,
            updatedAt: now,
          }));
          return storedChunks;
        },
      },
      embeddingsClient: {
        embed: async (inputs) => {
          embeddedBatches.push(inputs);
          return inputs.map((_, i) => Array.from({ length: 1024 }, () => i + 0.25));
        },
      },
    });

    const para1 = 'First section about OAuth token encryption using AES-256-GCM. '.repeat(4).trim();
    const para2 = 'Second section about Hybrid RAG with pgvector and BM25. '.repeat(4).trim();
    const initialContent = `${para1}\n\n${para2}`;

    const chunksPreview = chunkText(initialContent, { maxChars: 260, overlapChars: 0 });
    expect(chunksPreview.length).toBeGreaterThanOrEqual(2);

    // First index: embeds all chunks
    const first = await indexer.indexDocument({
      userId,
      sourceType: 'vault',
      sourceId: 'arch-doc',
      title: 'Architecture',
      sensitivity: 'internal_only',
      content: initialContent,
      chunkOptions: { maxChars: 260, overlapChars: 0 },
    });
    expect(first.unchanged).toBe(false);
    expect(first.embeddedCount).toBe(chunksPreview.length);
    expect(first.reusedCount).toBe(0);
    expect(embeddedBatches).toHaveLength(1);

    // Second index with identical content: zero embeddings, zero DB writes
    const second = await indexer.indexDocument({
      userId,
      sourceType: 'vault',
      sourceId: 'arch-doc',
      title: 'Architecture',
      sensitivity: 'internal_only',
      content: initialContent,
      chunkOptions: { maxChars: 260, overlapChars: 0 },
    });
    expect(second.unchanged).toBe(true);
    expect(second.embeddedCount).toBe(0);
    expect(second.reusedCount).toBe(chunksPreview.length);
    expect(embeddedBatches).toHaveLength(1);

    // Third index: para1 unchanged, para2 modified -> reuses para1 embedding, embeds only para2!
    const updatedPara2 = 'Second section updated with Fish Audio TTS streaming. '.repeat(4).trim();
    const third = await indexer.indexDocument({
      userId,
      sourceType: 'vault',
      sourceId: 'arch-doc',
      title: 'Architecture',
      sensitivity: 'internal_only',
      content: `${para1}\n\n${updatedPara2}`,
      chunkOptions: { maxChars: 260, overlapChars: 0 },
    });
    expect(third.unchanged).toBe(false);
    expect(third.reusedCount).toBe(1);
    expect(third.embeddedCount).toBe(1);
    expect(embeddedBatches).toHaveLength(2);
    expect(embeddedBatches[1]).toEqual([updatedPara2]);
  });
});

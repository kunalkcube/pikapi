import type { ContextSourceType, SensitivityLevel } from '@pikapi/core';
import { and, asc, desc, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { PikapiDb } from '../client.js';
import {
  contextChunks,
  contextDocuments,
  type ContextChunkRow,
  type ContextDocumentRow,
  type NewContextChunkRow,
} from '../schema.js';

export interface UpsertContextDocumentInput {
  userId: string;
  sourceType: ContextSourceType;
  sourceId: string;
  title: string;
  sensitivity: SensitivityLevel;
  metadataJson?: Record<string, unknown>;
}

export interface ContextChunkInput {
  chunkIndex: number;
  content: string;
  contentHash: string;
  embedding?: number[] | null;
  metadataJson?: Record<string, unknown>;
}

export interface ListContextDocumentsOptions {
  sourceType?: ContextSourceType;
  sensitivity?: SensitivityLevel;
  limit?: number;
}

export interface HybridSearchOptions {
  userId: string;
  queryText: string;
  queryEmbedding?: number[];
  allowedSensitivities?: SensitivityLevel[];
  sourceTypes?: ContextSourceType[];
  meetingIds?: string[];
  limit?: number;
}

export interface VectorSearchOptions {
  userId: string;
  queryEmbedding: number[];
  allowedSensitivities?: SensitivityLevel[];
  sourceTypes?: ContextSourceType[];
  meetingIds?: string[];
  limit?: number;
}

export interface Bm25SearchOptions {
  userId: string;
  queryText: string;
  allowedSensitivities?: SensitivityLevel[];
  sourceTypes?: ContextSourceType[];
  meetingIds?: string[];
  limit?: number;
}

export interface ContextChunkSearchHit {
  chunk: ContextChunkRow;
  score: number;
}

const DEFAULT_ALLOWED_SENSITIVITIES: readonly SensitivityLevel[] = [
  'public_team',
  'internal_only',
];

const MAX_LIST_DOCUMENTS_LIMIT = 500;
const MAX_SEARCH_LIMIT = 100;
const MAX_BM25_QUERY_CHARS = 500;
const MAX_BM25_TOKENS = 32;

// Standard Postgres English stopwords subset — if a query consists exclusively
// of these words (and punctuation/whitespace), plainto_tsquery('english', ...)
// produces an empty tsquery, so we can short-circuit cleanly before hitting PG.
const ENGLISH_STOPWORDS = new Set([
  'a',
  'about',
  'above',
  'after',
  'again',
  'against',
  'all',
  'am',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'because',
  'been',
  'before',
  'being',
  'below',
  'between',
  'both',
  'but',
  'by',
  'can',
  'did',
  'do',
  'does',
  'doing',
  'don',
  'down',
  'during',
  'each',
  'few',
  'for',
  'from',
  'further',
  'had',
  'has',
  'have',
  'having',
  'he',
  'her',
  'here',
  'hers',
  'herself',
  'him',
  'himself',
  'his',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'itself',
  'just',
  'me',
  'more',
  'most',
  'my',
  'myself',
  'no',
  'nor',
  'not',
  'now',
  'of',
  'off',
  'on',
  'once',
  'only',
  'or',
  'other',
  'our',
  'ours',
  'ourselves',
  'out',
  'over',
  'own',
  's',
  'same',
  'she',
  'should',
  'so',
  'some',
  'such',
  't',
  'than',
  'that',
  'the',
  'their',
  'theirs',
  'them',
  'themselves',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'to',
  'too',
  'under',
  'until',
  'up',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'whom',
  'why',
  'will',
  'with',
  'you',
  'your',
  'yours',
  'yourself',
  'yourselves',
]);

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const intVal = Math.trunc(value);
  if (intVal < 1) return 1;
  if (intVal > max) return max;
  return intVal;
}

/**
 * Normalizes and bounds a raw text query for Postgres `plainto_tsquery('english', ...)`.
 * Returns `null` for empty, punctuation-only, or stopword-only queries so Postgres
 * never executes degenerate tsquery expressions or emits noisy notices.
 */
export function sanitizeBm25Query(rawQuery: string): string | null {
  if (typeof rawQuery !== 'string') {
    return null;
  }

  const normalized = rawQuery.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return null;
  }

  // Extract Unicode alphanumeric tokens so punctuation-only input returns null
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length === 0) {
    return null;
  }

  const hasNonStopword = tokens.some((tok) => {
    const lower = tok.toLowerCase();
    return /\p{N}/u.test(lower) || !ENGLISH_STOPWORDS.has(lower);
  });
  if (!hasNonStopword) {
    return null;
  }

  const boundedTokens = tokens.slice(0, MAX_BM25_TOKENS);
  let bounded = boundedTokens.join(' ');
  if (bounded.length > MAX_BM25_QUERY_CHARS) {
    bounded = bounded.slice(0, MAX_BM25_QUERY_CHARS).trim();
  }

  return bounded.length > 0 ? bounded : null;
}

export class ContextRepository {
  constructor(private readonly db: PikapiDb) {}

  async findDocumentById(documentId: string): Promise<ContextDocumentRow | null> {
    const rows = await this.db
      .select()
      .from(contextDocuments)
      .where(eq(contextDocuments.id, documentId))
      .limit(1);
    return rows[0] ?? null;
  }

  async findDocumentByIdForUser(
    userId: string,
    documentId: string,
  ): Promise<ContextDocumentRow | null> {
    const rows = await this.db
      .select()
      .from(contextDocuments)
      .where(and(eq(contextDocuments.id, documentId), eq(contextDocuments.userId, userId)))
      .limit(1);
    return rows[0] ?? null;
  }

  async findDocumentBySource(
    userId: string,
    sourceType: ContextSourceType,
    sourceId: string,
  ): Promise<ContextDocumentRow | null> {
    const rows = await this.db
      .select()
      .from(contextDocuments)
      .where(
        and(
          eq(contextDocuments.userId, userId),
          eq(contextDocuments.sourceType, sourceType),
          eq(contextDocuments.sourceId, sourceId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async listDocuments(
    userId: string,
    options: ListContextDocumentsOptions = {},
  ): Promise<ContextDocumentRow[]> {
    const conditions: SQL[] = [eq(contextDocuments.userId, userId)];
    if (options.sourceType !== undefined) {
      conditions.push(eq(contextDocuments.sourceType, options.sourceType));
    }
    if (options.sensitivity !== undefined) {
      conditions.push(eq(contextDocuments.sensitivity, options.sensitivity));
    }

    const limit = clampLimit(options.limit, 100, MAX_LIST_DOCUMENTS_LIMIT);

    return this.db
      .select()
      .from(contextDocuments)
      .where(and(...conditions))
      .orderBy(desc(contextDocuments.updatedAt))
      .limit(limit);
  }

  async upsertDocument(input: UpsertContextDocumentInput): Promise<ContextDocumentRow> {
    const now = new Date();
    const rows = await this.db
      .insert(contextDocuments)
      .values({
        userId: input.userId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        title: input.title,
        sensitivity: input.sensitivity,
        metadataJson: input.metadataJson ?? {},
        syncedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [contextDocuments.userId, contextDocuments.sourceType, contextDocuments.sourceId],
        set: {
          title: input.title,
          sensitivity: input.sensitivity,
          metadataJson: input.metadataJson ?? {},
          syncedAt: now,
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to upsert context document');
    }
    return row;
  }

  async replaceDocumentChunks(
    document: ContextDocumentRow,
    chunks: ContextChunkInput[],
  ): Promise<ContextChunkRow[]> {
    return this.db.transaction(async (tx) => {
      await tx
        .delete(contextChunks)
        .where(
          and(eq(contextChunks.documentId, document.id), eq(contextChunks.userId, document.userId)),
        );
      if (chunks.length === 0) {
        return [];
      }

      const now = new Date();
      const values: NewContextChunkRow[] = chunks.map((chunk) => ({
        documentId: document.id,
        userId: document.userId,
        sourceType: document.sourceType,
        sourceId: document.sourceId,
        sensitivity: document.sensitivity,
        chunkIndex: chunk.chunkIndex,
        content: chunk.content,
        contentHash: chunk.contentHash,
        embedding: chunk.embedding ?? null,
        metadataJson: chunk.metadataJson ?? {},
        createdAt: now,
        updatedAt: now,
      }));

      return tx.insert(contextChunks).values(values).returning();
    });
  }

  async listChunksByDocument(documentId: string): Promise<ContextChunkRow[]> {
    return this.db
      .select()
      .from(contextChunks)
      .where(eq(contextChunks.documentId, documentId))
      .orderBy(asc(contextChunks.chunkIndex));
  }

  async listChunksByDocumentForUser(
    userId: string,
    documentId: string,
  ): Promise<ContextChunkRow[]> {
    return this.db
      .select()
      .from(contextChunks)
      .where(and(eq(contextChunks.documentId, documentId), eq(contextChunks.userId, userId)))
      .orderBy(asc(contextChunks.chunkIndex));
  }

  async searchVectorChunks(options: VectorSearchOptions): Promise<ContextChunkSearchHit[]> {
    const allowedSensitivities: SensitivityLevel[] = [
      ...(options.allowedSensitivities ?? DEFAULT_ALLOWED_SENSITIVITIES),
    ];
    if (
      allowedSensitivities.length === 0 ||
      options.queryEmbedding.length !== 1024 ||
      !options.queryEmbedding.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      return [];
    }

    const limit = clampLimit(options.limit, 10, MAX_SEARCH_LIMIT);
    const vectorLiteral = `[${options.queryEmbedding.join(',')}]`;

    const conditions: SQL[] = [
      eq(contextChunks.userId, options.userId),
      inArray(contextChunks.sensitivity, allowedSensitivities),
      isNotNull(contextChunks.embedding),
    ];
    if (options.sourceTypes && options.sourceTypes.length > 0) {
      conditions.push(inArray(contextChunks.sourceType, options.sourceTypes));
    }
    if (options.meetingIds && options.meetingIds.length > 0) {
      conditions.push(
        inArray(sql<string>`${contextChunks.metadataJson}->>'meetingId'`, options.meetingIds),
      );
    }

    const rows = await this.db
      .select({
        chunk: contextChunks,
        score: sql<number>`1 - (${contextChunks.embedding} <=> ${vectorLiteral}::vector)`,
      })
      .from(contextChunks)
      .where(and(...conditions))
      .orderBy(sql`${contextChunks.embedding} <=> ${vectorLiteral}::vector`)
      .limit(limit);

    return rows.map((row) => ({
      chunk: row.chunk,
      score: Number(row.score),
    }));
  }

  async searchBm25Chunks(options: Bm25SearchOptions): Promise<ContextChunkSearchHit[]> {
    const allowedSensitivities: SensitivityLevel[] = [
      ...(options.allowedSensitivities ?? DEFAULT_ALLOWED_SENSITIVITIES),
    ];
    const queryText = sanitizeBm25Query(options.queryText);
    if (allowedSensitivities.length === 0 || queryText === null) {
      return [];
    }

    const limit = clampLimit(options.limit, 10, MAX_SEARCH_LIMIT);
    const strictQuery = sql`plainto_tsquery('english', ${queryText})`;
    const broadQuery = sql`NULLIF(replace(plainto_tsquery('english', ${queryText})::text, ' & ', ' | '), '')::tsquery`;
    const rankExpr = sql<number>`(COALESCE(ts_rank(${contextChunks.tsv}, ${strictQuery}), 0) * 2 + COALESCE(ts_rank(${contextChunks.tsv}, ${broadQuery}), 0))`;

    const conditions: SQL[] = [
      eq(contextChunks.userId, options.userId),
      inArray(contextChunks.sensitivity, allowedSensitivities),
      sql`${broadQuery} IS NOT NULL AND ${contextChunks.tsv} @@ ${broadQuery}`,
    ];
    if (options.sourceTypes && options.sourceTypes.length > 0) {
      conditions.push(inArray(contextChunks.sourceType, options.sourceTypes));
    }
    if (options.meetingIds && options.meetingIds.length > 0) {
      conditions.push(
        inArray(sql<string>`${contextChunks.metadataJson}->>'meetingId'`, options.meetingIds),
      );
    }

    const rows = await this.db
      .select({
        chunk: contextChunks,
        score: rankExpr,
      })
      .from(contextChunks)
      .where(and(...conditions))
      .orderBy(sql`${rankExpr} DESC`)
      .limit(limit);

    return rows.map((row) => ({
      chunk: row.chunk,
      score: Number(row.score),
    }));
  }

  async searchAllowedChunks(options: HybridSearchOptions): Promise<ContextChunkRow[]> {
    const allowedSensitivities: SensitivityLevel[] = [
      ...(options.allowedSensitivities ?? DEFAULT_ALLOWED_SENSITIVITIES),
    ];
    if (allowedSensitivities.length === 0) {
      return [];
    }
    const limit = clampLimit(options.limit, 10, MAX_SEARCH_LIMIT);

    if (options.queryEmbedding && options.queryEmbedding.length === 1024) {
      const hits = await this.searchVectorChunks({
        userId: options.userId,
        queryEmbedding: options.queryEmbedding,
        allowedSensitivities,
        sourceTypes: options.sourceTypes,
        meetingIds: options.meetingIds,
        limit,
      });
      return hits.map((hit) => hit.chunk);
    }

    const hits = await this.searchBm25Chunks({
      userId: options.userId,
      queryText: options.queryText,
      allowedSensitivities,
      sourceTypes: options.sourceTypes,
      meetingIds: options.meetingIds,
      limit,
    });
    return hits.map((hit) => hit.chunk);
  }

  async deleteDocument(documentId: string): Promise<void> {
    await this.db.delete(contextDocuments).where(eq(contextDocuments.id, documentId));
  }

  async deleteDocumentForUser(userId: string, documentId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(contextDocuments)
      .where(and(eq(contextDocuments.id, documentId), eq(contextDocuments.userId, userId)))
      .returning({ id: contextDocuments.id });
    return deleted.length > 0;
  }
}

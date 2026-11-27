import type { ContextSourceType, Logger, SensitivityLevel } from '@pikapi/core';
import type {
  ContextChunkRow,
  ContextChunkSearchHit,
  ContextRepository,
} from '@pikapi/db';
import type { EmbeddingsClient } from '../types.js';
import { SensitivityFirewall } from './sensitivity-firewall.js';

export const DEFAULT_LIVE_VECTOR_TIMEOUT_MS = 1500;

export type ContextRetrieverRepo = Pick<
  ContextRepository,
  'searchVectorChunks' | 'searchBm25Chunks'
>;

export interface RrfFusedHit {
  chunk: ContextChunkRow;
  rrfScore: number;
  vectorRank: number | null;
  bm25Rank: number | null;
  vectorScore: number | null;
  bm25Score: number | null;
}

export interface ReciprocalRankFusionOptions {
  k?: number;
  limit?: number;
}

function extractMeetingId(chunk: ContextChunkRow): string | null {
  const metaMeetingId = chunk.metadataJson?.['meetingId'];
  if (typeof metaMeetingId === 'string' && metaMeetingId.trim().length > 0) {
    return metaMeetingId.trim();
  }
  const match = /^meeting:([^:]+):/i.exec(chunk.sourceId);
  return match?.[1] ?? null;
}

/**
 * Reciprocal Rank Fusion (RRF) over vector similarity and BM25 ranked lists.
 * Default smoothing constant k = 60. Deduplicates duplicate IDs within each list.
 */
export function reciprocalRankFusion(
  vectorHits: readonly ContextChunkSearchHit[],
  bm25Hits: readonly ContextChunkSearchHit[],
  options: ReciprocalRankFusionOptions = {},
): RrfFusedHit[] {
  const k =
    typeof options.k === 'number' && Number.isFinite(options.k) && options.k > 0
      ? options.k
      : 60;
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.max(0, Math.floor(options.limit))
      : 10;

  if (limit === 0) {
    return [];
  }

  const byId = new Map<string, RrfFusedHit>();
  const seenVectorIds = new Set<string>();
  const seenBm25Ids = new Set<string>();

  let vectorRankCounter = 0;
  for (const hit of vectorHits) {
    if (!hit?.chunk?.id || seenVectorIds.has(hit.chunk.id)) continue;
    seenVectorIds.add(hit.chunk.id);
    vectorRankCounter++;
    const rank = vectorRankCounter;
    const contribution = 1 / (k + rank);
    const existing = byId.get(hit.chunk.id);
    if (existing) {
      existing.rrfScore += contribution;
      existing.vectorRank = rank;
      existing.vectorScore = hit.score;
    } else {
      byId.set(hit.chunk.id, {
        chunk: hit.chunk,
        rrfScore: contribution,
        vectorRank: rank,
        bm25Rank: null,
        vectorScore: hit.score,
        bm25Score: null,
      });
    }
  }

  let bm25RankCounter = 0;
  for (const hit of bm25Hits) {
    if (!hit?.chunk?.id || seenBm25Ids.has(hit.chunk.id)) continue;
    seenBm25Ids.add(hit.chunk.id);
    bm25RankCounter++;
    const rank = bm25RankCounter;
    const contribution = 1 / (k + rank);
    const existing = byId.get(hit.chunk.id);
    if (existing) {
      existing.rrfScore += contribution;
      existing.bm25Rank = rank;
      existing.bm25Score = hit.score;
    } else {
      byId.set(hit.chunk.id, {
        chunk: hit.chunk,
        rrfScore: contribution,
        vectorRank: null,
        bm25Rank: rank,
        vectorScore: null,
        bm25Score: hit.score,
      });
    }
  }

  const fused = [...byId.values()].sort((a, b) => {
    if (b.rrfScore !== a.rrfScore) {
      return b.rrfScore - a.rrfScore;
    }
    const aBestRank = Math.min(a.vectorRank ?? Infinity, a.bm25Rank ?? Infinity);
    const bBestRank = Math.min(b.vectorRank ?? Infinity, b.bm25Rank ?? Infinity);
    if (aBestRank !== bBestRank) {
      return aBestRank - bBestRank;
    }
    return a.chunk.id.localeCompare(b.chunk.id);
  });

  return fused.slice(0, limit);
}

export interface RetrieveContextOptions {
  userId: string;
  query: string;
  allowedSensitivities?: SensitivityLevel[];
  sourceTypes?: ContextSourceType[];
  meetingIds?: string[];
  neverDiscloseRules?: readonly string[];
  limit?: number;
  candidateLimit?: number;
  rrfK?: number;
  liveCall?: boolean;
  /** Optional per-call override for bounding the vector embedding + pgvector lookup. 0 disables timeout. */
  vectorTimeoutMs?: number;
}

export interface HybridRetrievalResult {
  hits: RrfFusedHit[];
  droppedRestrictedCount: number;
  redactedRulesMatched: string[];
}

export class HybridRetriever {
  private readonly contextRepo: ContextRetrieverRepo;
  private readonly embeddingsClient: EmbeddingsClient;
  private readonly firewall: SensitivityFirewall;
  private readonly liveVectorTimeoutMs: number;
  private readonly logger: Logger | undefined;

  constructor(deps: {
    contextRepo: ContextRetrieverRepo;
    embeddingsClient: EmbeddingsClient;
    firewall?: SensitivityFirewall;
    liveVectorTimeoutMs?: number;
    logger?: Logger;
  }) {
    this.contextRepo = deps.contextRepo;
    this.embeddingsClient = deps.embeddingsClient;
    this.firewall = deps.firewall ?? new SensitivityFirewall();
    this.liveVectorTimeoutMs =
      typeof deps.liveVectorTimeoutMs === 'number' && Number.isFinite(deps.liveVectorTimeoutMs)
        ? Math.max(0, deps.liveVectorTimeoutMs)
        : DEFAULT_LIVE_VECTOR_TIMEOUT_MS;
    this.logger = deps.logger;
  }

  async retrieve(options: RetrieveContextOptions): Promise<HybridRetrievalResult> {
    const query = typeof options.query === 'string' ? options.query.trim() : '';
    if (query.length === 0) {
      return {
        hits: [],
        droppedRestrictedCount: 0,
        redactedRulesMatched: [],
      };
    }

    const liveCall = options.liveCall ?? true;
    const allowedSensitivities = this.firewall.resolveAllowedSensitivities(
      options.allowedSensitivities,
      { liveCall },
    );
    const rawLimit =
      typeof options.limit === 'number' && Number.isFinite(options.limit) ? options.limit : 8;
    const limit = Math.max(1, Math.floor(rawLimit));
    const rawCandidateLimit =
      typeof options.candidateLimit === 'number' && Number.isFinite(options.candidateLimit)
        ? options.candidateLimit
        : limit * 3;
    const candidateLimit = Math.max(limit, Math.floor(rawCandidateLimit));

    const bm25Promise = this.contextRepo
      .searchBm25Chunks({
        userId: options.userId,
        queryText: query,
        allowedSensitivities,
        ...(options.sourceTypes ? { sourceTypes: options.sourceTypes } : {}),
        ...(options.meetingIds ? { meetingIds: options.meetingIds } : {}),
        limit: candidateLimit,
      })
      .catch((err: unknown) => {
        this.logger?.warn(
          { err: err instanceof Error ? err.message : 'Unknown error' },
          'BM25 search failed; falling back to vector results only',
        );
        return [] as ContextChunkSearchHit[];
      });

    const effectiveVectorTimeoutMs =
      typeof options.vectorTimeoutMs === 'number' && Number.isFinite(options.vectorTimeoutMs)
        ? Math.max(0, options.vectorTimeoutMs)
        : liveCall
          ? this.liveVectorTimeoutMs
          : 0;

    const vectorAbortController =
      effectiveVectorTimeoutMs > 0 ? new AbortController() : undefined;

    const rawVectorPromise = this.embeddingsClient
      .embed(
        [query],
        vectorAbortController
          ? { signal: vectorAbortController.signal, timeoutMs: effectiveVectorTimeoutMs }
          : undefined,
      )
      .then(async (embeddings) => {
        if (vectorAbortController?.signal.aborted) {
          return [] as ContextChunkSearchHit[];
        }
        const vector = embeddings[0];
        if (!vector || vector.length !== 1024) {
          return [] as ContextChunkSearchHit[];
        }
        return this.contextRepo.searchVectorChunks({
          userId: options.userId,
          queryEmbedding: vector,
          allowedSensitivities,
          ...(options.sourceTypes ? { sourceTypes: options.sourceTypes } : {}),
          ...(options.meetingIds ? { meetingIds: options.meetingIds } : {}),
          limit: candidateLimit,
        });
      })
      .catch((err: unknown) => {
        if (!vectorAbortController?.signal.aborted) {
          this.logger?.warn(
            { err: err instanceof Error ? err.message : 'Unknown error' },
            'Vector search embedding failed; falling back to BM25 results only',
          );
        }
        return [] as ContextChunkSearchHit[];
      });

    const vectorPromise =
      effectiveVectorTimeoutMs > 0
        ? this.withVectorTimeout(
            rawVectorPromise,
            effectiveVectorTimeoutMs,
            vectorAbortController,
          )
        : rawVectorPromise;

    const [vectorHits, bm25Hits] = await Promise.all([vectorPromise, bm25Promise]);

    const fusedRaw = reciprocalRankFusion(vectorHits, bm25Hits, {
      k: options.rrfK ?? 60,
      limit: candidateLimit,
    });

    const sourceTypeSet =
      options.sourceTypes && options.sourceTypes.length > 0 ? new Set(options.sourceTypes) : null;
    const meetingIdSet =
      options.meetingIds && options.meetingIds.length > 0 ? new Set(options.meetingIds) : null;

    const fused = fusedRaw.filter((hit) => {
      if (sourceTypeSet && !sourceTypeSet.has(hit.chunk.sourceType)) {
        return false;
      }
      if (meetingIdSet) {
        const meetingId = extractMeetingId(hit.chunk);
        if (!meetingId || !meetingIdSet.has(meetingId)) {
          return false;
        }
      }
      return true;
    });

    const filtered = this.firewall.filterAndRedactChunks(
      fused.map((hit) => ({
        ...hit.chunk,
        _hit: hit,
      })),
      options.neverDiscloseRules ?? [],
      { liveCall },
    );

    const finalHits: RrfFusedHit[] = filtered.chunks.slice(0, limit).map((item) => ({
      ...item._hit,
      chunk: {
        ...item._hit.chunk,
        content: item.content,
      },
    }));

    return {
      hits: finalHits,
      droppedRestrictedCount: filtered.droppedRestrictedCount,
      redactedRulesMatched: filtered.matchedRules,
    };
  }

  private async withVectorTimeout(
    promise: Promise<ContextChunkSearchHit[]>,
    timeoutMs: number,
    abortController?: AbortController,
  ): Promise<ContextChunkSearchHit[]> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<ContextChunkSearchHit[]>((resolve) => {
          timer = setTimeout(() => {
            abortController?.abort();
            this.logger?.debug(
              { timeoutMs },
              'Live vector search exceeded latency budget; proceeding with BM25 results',
            );
            resolve([]);
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

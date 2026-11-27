import type { ContextSourceType, Logger, SensitivityLevel } from '@pikapi/core';
import type {
  ContextChunkRow,
  ContextDocumentRow,
  ContextRepository,
} from '@pikapi/db';
import type { EmbeddingsClient } from '../types.js';
import { chunkText, type ChunkTextOptions } from './chunker.js';

export const EXPECTED_EMBEDDING_DIMENSION = 1024;
export const DEFAULT_MAX_INDEX_CONTENT_CHARS = 500_000;

export type ContextIndexerRepo = Pick<
  ContextRepository,
  'upsertDocument' | 'listChunksByDocument' | 'replaceDocumentChunks'
>;

export interface IndexDocumentInput {
  userId: string;
  sourceType: ContextSourceType;
  sourceId: string;
  title: string;
  sensitivity: SensitivityLevel;
  content: string;
  metadata?: Record<string, unknown>;
  chunkOptions?: ChunkTextOptions;
}

export interface IndexDocumentResult {
  document: ContextDocumentRow;
  chunks: ContextChunkRow[];
  embeddedCount: number;
  reusedCount: number;
  unchanged: boolean;
}

export class IncrementalContextIndexer {
  private readonly contextRepo: ContextIndexerRepo;
  private readonly embeddingsClient: EmbeddingsClient;
  private readonly maxContentChars: number;
  private readonly logger: Logger | undefined;

  constructor(deps: {
    contextRepo: ContextIndexerRepo;
    embeddingsClient: EmbeddingsClient;
    maxContentChars?: number;
    logger?: Logger;
  }) {
    this.contextRepo = deps.contextRepo;
    this.embeddingsClient = deps.embeddingsClient;
    this.maxContentChars = Math.max(
      1000,
      deps.maxContentChars ?? DEFAULT_MAX_INDEX_CONTENT_CHARS,
    );
    this.logger = deps.logger;
  }

  async indexDocument(input: IndexDocumentInput): Promise<IndexDocumentResult> {
    const document = await this.contextRepo.upsertDocument({
      userId: input.userId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      title: input.title,
      sensitivity: input.sensitivity,
      metadataJson: input.metadata ?? {},
    });

    let safeContent = typeof input.content === 'string' ? input.content : '';
    if (safeContent.length > this.maxContentChars) {
      this.logger?.warn(
        {
          documentId: document.id,
          originalLength: safeContent.length,
          maxContentChars: this.maxContentChars,
        },
        'Document content exceeded max indexing size; truncating before chunking',
      );
      safeContent = safeContent.slice(0, this.maxContentChars);
    }

    const textChunks = chunkText(safeContent, input.chunkOptions);
    const existingChunks = await this.contextRepo.listChunksByDocument(document.id);

    const existingEmbeddingsByHash = new Map<string, number[]>();
    for (const existing of existingChunks) {
      if (existing.embedding && existing.embedding.length === EXPECTED_EMBEDDING_DIMENSION) {
        existingEmbeddingsByHash.set(existing.contentHash, existing.embedding);
      }
    }

    const isUnchanged =
      existingChunks.length === textChunks.length &&
      textChunks.every((chunk, idx) => {
        const existing = existingChunks[idx];
        return (
          existing !== undefined &&
          existing.chunkIndex === chunk.chunkIndex &&
          existing.contentHash === chunk.contentHash &&
          existing.sensitivity === document.sensitivity &&
          existing.embedding !== null &&
          existing.embedding.length === EXPECTED_EMBEDDING_DIMENSION
        );
      });

    if (isUnchanged) {
      this.logger?.debug(
        { documentId: document.id, chunkCount: existingChunks.length },
        'Document chunks unchanged; skipping re-embedding and DB replacement',
      );
      return {
        document,
        chunks: existingChunks,
        embeddedCount: 0,
        reusedCount: existingChunks.length,
        unchanged: true,
      };
    }

    // Deduplicate identical missing chunks within the same document by contentHash
    const missingByHash = new Map<string, { text: string; chunkIndices: number[] }>();
    const resolvedEmbeddings = new Map<number, number[]>();
    let reusedCount = 0;

    for (const chunk of textChunks) {
      const cached = existingEmbeddingsByHash.get(chunk.contentHash);
      if (cached) {
        resolvedEmbeddings.set(chunk.chunkIndex, cached);
        reusedCount++;
      } else {
        const existingMissing = missingByHash.get(chunk.contentHash);
        if (existingMissing) {
          existingMissing.chunkIndices.push(chunk.chunkIndex);
          reusedCount++;
        } else {
          missingByHash.set(chunk.contentHash, {
            text: chunk.content,
            chunkIndices: [chunk.chunkIndex],
          });
        }
      }
    }

    const uniqueMissingEntries = [...missingByHash.values()];
    const textsToEmbed = uniqueMissingEntries.map((entry) => entry.text);
    let embeddedCount = 0;

    if (textsToEmbed.length > 0) {
      const newEmbeddings = await this.embeddingsClient.embed(textsToEmbed);
      for (let i = 0; i < uniqueMissingEntries.length; i++) {
        const entry = uniqueMissingEntries[i]!;
        const vec = newEmbeddings[i];
        if (!vec || vec.length !== EXPECTED_EMBEDDING_DIMENSION) {
          this.logger?.warn(
            {
              documentId: document.id,
              expectedDim: EXPECTED_EMBEDDING_DIMENSION,
              actualDim: vec?.length ?? 0,
            },
            'Embedding vector dimension mismatch; storing chunk without vector embedding',
          );
          continue;
        }
        embeddedCount++;
        for (const targetIdx of entry.chunkIndices) {
          resolvedEmbeddings.set(targetIdx, vec);
        }
      }
    }

    const storedChunks = await this.contextRepo.replaceDocumentChunks(
      document,
      textChunks.map((chunk) => ({
        chunkIndex: chunk.chunkIndex,
        content: chunk.content,
        contentHash: chunk.contentHash,
        embedding: resolvedEmbeddings.get(chunk.chunkIndex) ?? null,
        metadataJson: {
          title: input.title,
          ...(input.metadata ?? {}),
        },
      })),
    );

    return {
      document,
      chunks: storedChunks,
      embeddedCount,
      reusedCount,
      unchanged: false,
    };
  }
}

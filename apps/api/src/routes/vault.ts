import { randomUUID } from 'node:crypto';
import type { HybridRetriever, IncrementalContextIndexer } from '@pikapi/ai-client';
import {
  ContextSourceTypeSchema,
  OwnerPresencePolicySchema,
  SensitivityLevelSchema,
  StyleExampleSchema,
} from '@pikapi/core';
import type {
  ContextRepository,
  PersonaProfileRepository,
  PersonaProfileRow,
} from '@pikapi/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

export interface VaultRouteDependencies {
  resolveOwnerUser: (email: string) => Promise<{ id: string; email: string }>;
  personaRepo: Pick<PersonaProfileRepository, 'findByUserId' | 'upsert' | 'updateCurrentFocus'>;
  contextRepo: Pick<
    ContextRepository,
    'listDocuments' | 'findDocumentById' | 'deleteDocumentForUser'
  >;
  indexer: Pick<IncrementalContextIndexer, 'indexDocument'>;
  retriever: Pick<HybridRetriever, 'retrieve'>;
}

const UpdatePersonaBodySchema = z.object({
  roleSummary: z.string().max(10_000).optional(),
  currentFocus: z.string().max(10_000).optional(),
  styleGuide: z.string().max(10_000).optional(),
  styleExamples: z.array(StyleExampleSchema).max(50).optional(),
  neverDiscloseRules: z.array(z.string().trim().min(1).max(500)).max(200).optional(),
  voiceId: z.string().trim().min(1).max(200).nullable().optional(),
  gmailAllowlist: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
  driveAllowlist: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
  ownerPresencePolicy: OwnerPresencePolicySchema.optional(),
  dailyAutoJoinDefault: z.boolean().optional(),
});

const DailyNoteBodySchema = z.object({
  note: z.string().trim().min(1).max(2000),
  sensitivity: SensitivityLevelSchema.default('internal_only'),
});

const NeverDiscloseBodySchema = z.object({
  rules: z.array(z.string().trim().min(1).max(500)).max(200),
});

const ListDocumentsQuerySchema = z.object({
  sourceType: ContextSourceTypeSchema.optional(),
  sensitivity: SensitivityLevelSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

const CreateContextDocumentBodySchema = z.object({
  title: z.string().trim().min(1).max(300),
  content: z.string().trim().min(1).max(200_000),
  sensitivity: SensitivityLevelSchema.default('internal_only'),
  sourceType: ContextSourceTypeSchema.default('vault'),
  sourceId: z.string().trim().min(1).max(300).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const DocumentIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const ContextSearchBodySchema = z.object({
  query: z.string().trim().min(1).max(2000),
  limit: z.number().int().min(1).max(50).default(10),
  allowedSensitivities: z.array(SensitivityLevelSchema).max(3).optional(),
  liveCall: z.boolean().default(true),
});

function formatPersonaResponse(userId: string, row: PersonaProfileRow | null) {
  if (!row) {
    return {
      id: null,
      userId,
      roleSummary: '',
      currentFocus: '',
      styleGuide: '',
      styleExamples: [],
      neverDiscloseRules: [],
      voiceId: null,
      gmailAllowlist: [],
      driveAllowlist: [],
      ownerPresencePolicy: 'shadow_notetaker' as const,
      dailyAutoJoinDefault: true,
      createdAt: null,
      updatedAt: null,
    };
  }

  return {
    id: row.id,
    userId: row.userId,
    roleSummary: row.roleSummary,
    currentFocus: row.currentFocus,
    styleGuide: row.styleGuide,
    styleExamples: row.styleExamplesJson,
    neverDiscloseRules: row.neverDiscloseRules,
    voiceId: row.voiceId,
    gmailAllowlist: row.gmailAllowlist,
    driveAllowlist: row.driveAllowlist,
    ownerPresencePolicy: row.ownerPresencePolicy,
    dailyAutoJoinDefault: row.dailyAutoJoinDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sendValidationError(reply: FastifyReply, error: z.ZodError) {
  return reply.code(400).send({
    error: 'invalid_request',
    message: error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
    issues: error.issues,
  });
}

async function requireSessionOwner(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: VaultRouteDependencies,
): Promise<{ id: string; email: string } | null> {
  const email = request.sessionUser?.email;
  if (!email) {
    await reply.code(401).send({
      error: 'unauthorized',
      message: 'Valid owner session required',
    });
    return null;
  }
  return deps.resolveOwnerUser(email);
}

export async function registerVaultRoutes(
  app: FastifyInstance,
  deps: VaultRouteDependencies,
): Promise<void> {
  app.get('/api/persona', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const profile = await deps.personaRepo.findByUserId(user.id);
    return reply.code(200).send({
      persona: formatPersonaResponse(user.id, profile),
    });
  });

  app.put('/api/persona', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = UpdatePersonaBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const updated = await deps.personaRepo.upsert({
      userId: user.id,
      roleSummary: parsed.data.roleSummary,
      currentFocus: parsed.data.currentFocus,
      styleGuide: parsed.data.styleGuide,
      styleExamplesJson: parsed.data.styleExamples,
      neverDiscloseRules: parsed.data.neverDiscloseRules,
      voiceId: parsed.data.voiceId,
      gmailAllowlist: parsed.data.gmailAllowlist,
      driveAllowlist: parsed.data.driveAllowlist,
      ownerPresencePolicy: parsed.data.ownerPresencePolicy,
      dailyAutoJoinDefault: parsed.data.dailyAutoJoinDefault,
    });

    return reply.code(200).send({
      persona: formatPersonaResponse(user.id, updated),
    });
  });

  app.put('/api/persona/daily-note', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = DailyNoteBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    let updatedPersona = await deps.personaRepo.updateCurrentFocus(user.id, parsed.data.note);
    if (!updatedPersona) {
      updatedPersona = await deps.personaRepo.upsert({
        userId: user.id,
        currentFocus: parsed.data.note,
      });
    }

    const todayDate = new Date().toISOString().slice(0, 10);
    const indexed = await deps.indexer.indexDocument({
      userId: user.id,
      sourceType: 'daily_note',
      sourceId: `daily-note-${todayDate}`,
      title: `Daily Focus (${todayDate})`,
      sensitivity: parsed.data.sensitivity,
      content: parsed.data.note,
      metadata: { date: todayDate },
    });

    return reply.code(200).send({
      persona: formatPersonaResponse(user.id, updatedPersona),
      document: indexed.document,
      chunksCount: indexed.chunks.length,
      embeddedCount: indexed.embeddedCount,
      reusedCount: indexed.reusedCount,
    });
  });

  app.get('/api/persona/never-disclose', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const profile = await deps.personaRepo.findByUserId(user.id);
    return reply.code(200).send({
      rules: profile?.neverDiscloseRules ?? [],
    });
  });

  app.put('/api/persona/never-disclose', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = NeverDiscloseBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const updated = await deps.personaRepo.upsert({
      userId: user.id,
      neverDiscloseRules: parsed.data.rules,
    });

    return reply.code(200).send({
      rules: updated.neverDiscloseRules,
      persona: formatPersonaResponse(user.id, updated),
    });
  });

  app.get('/api/context/documents', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = ListDocumentsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const documents = await deps.contextRepo.listDocuments(user.id, {
      sourceType: parsed.data.sourceType,
      sensitivity: parsed.data.sensitivity,
      limit: parsed.data.limit,
    });

    return reply.code(200).send({ documents });
  });

  app.post('/api/context/documents', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = CreateContextDocumentBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const sourceId = parsed.data.sourceId ?? `manual-${randomUUID()}`;
    const indexed = await deps.indexer.indexDocument({
      userId: user.id,
      sourceType: parsed.data.sourceType,
      sourceId,
      title: parsed.data.title,
      sensitivity: parsed.data.sensitivity,
      content: parsed.data.content,
      metadata: parsed.data.metadata,
    });

    return reply.code(201).send({
      document: indexed.document,
      chunksCount: indexed.chunks.length,
      embeddedCount: indexed.embeddedCount,
      reusedCount: indexed.reusedCount,
    });
  });

  app.delete('/api/context/documents/:id', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = DocumentIdParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const deleted = await deps.contextRepo.deleteDocumentForUser(user.id, parsed.data.id);
    if (!deleted) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Context document not found',
      });
    }

    return reply.code(200).send({
      deleted: true,
      id: parsed.data.id,
    });
  });

  app.post('/api/context/search', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = ContextSearchBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const profile = await deps.personaRepo.findByUserId(user.id);
    const result = await deps.retriever.retrieve({
      userId: user.id,
      query: parsed.data.query,
      limit: parsed.data.limit,
      allowedSensitivities: parsed.data.allowedSensitivities,
      neverDiscloseRules: profile?.neverDiscloseRules ?? [],
      liveCall: parsed.data.liveCall,
    });

    return reply.code(200).send({
      results: result.hits.map((hit) => ({
        chunkId: hit.chunk.id,
        documentId: hit.chunk.documentId,
        sourceType: hit.chunk.sourceType,
        sourceId: hit.chunk.sourceId,
        sensitivity: hit.chunk.sensitivity,
        chunkIndex: hit.chunk.chunkIndex,
        content: hit.chunk.content,
        metadata: hit.chunk.metadataJson,
        rrfScore: hit.rrfScore,
        vectorRank: hit.vectorRank,
        bm25Rank: hit.bm25Rank,
      })),
      droppedRestrictedCount: result.droppedRestrictedCount,
      redactedRulesMatched: result.redactedRulesMatched,
    });
  });
}

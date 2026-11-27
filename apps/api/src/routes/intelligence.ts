import type { IncrementalContextIndexer, MeetingsQAService } from '@pikapi/ai-client';
import { ActionItemStatusSchema } from '@pikapi/core';
import type {
  ActionItemRepository,
  AgentTurnRepository,
  MeetingRepository,
  MeetingSummaryRepository,
  TranscriptRepository,
} from '@pikapi/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PostCallPipelineService } from '../workers/post-call.worker.js';

export interface IntelligenceRouteDependencies {
  resolveOwnerUser: (email: string) => Promise<{ id: string; email: string; displayName?: string }>;
  meetingRepo: Pick<MeetingRepository, 'findById'>;
  transcriptRepo: Pick<TranscriptRepository, 'listByMeeting' | 'findById'>;
  agentTurnRepo: Pick<AgentTurnRepository, 'listByMeeting' | 'findById' | 'recordCorrection'>;
  summaryRepo: Pick<MeetingSummaryRepository, 'findByMeetingId'>;
  actionItemRepo: Pick<ActionItemRepository, 'listByMeeting' | 'findById' | 'updateStatus'>;
  postCallPipeline: Pick<PostCallPipelineService, 'runForMeeting'>;
  meetingsQA: Pick<MeetingsQAService, 'askAboutMeeting' | 'askAcrossMeetings'>;
  indexer: Pick<IncrementalContextIndexer, 'indexDocument'>;
}

const MeetingIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const TurnIdParamsSchema = z.object({
  turnId: z.string().uuid(),
});

const ActionItemIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const SynthesizeBodySchema = z
  .object({
    force: z.boolean().optional(),
  })
  .optional();

const AskAboutMeetingBodySchema = z.object({
  question: z.string().trim().min(1).max(2000),
  limit: z.number().int().min(1).max(30).optional(),
});

const AskAcrossMeetingsBodySchema = z.object({
  question: z.string().trim().min(1).max(2000),
  meetingIds: z.array(z.string().uuid()).max(100).optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

const CorrectTurnBodySchema = z
  .object({
    correction: z.string().trim().min(1).max(4000).optional(),
    userCorrection: z.string().trim().min(1).max(4000).optional(),
  })
  .refine((val) => Boolean(val.correction ?? val.userCorrection), {
    message: 'correction is required',
  });

const PatchActionItemBodySchema = z.object({
  status: ActionItemStatusSchema,
});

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
  deps: IntelligenceRouteDependencies,
): Promise<{ id: string; email: string; displayName?: string } | null> {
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

export async function registerIntelligenceRoutes(
  app: FastifyInstance,
  deps: IntelligenceRouteDependencies,
): Promise<void> {
  app.get('/api/meetings/:id/details', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const meeting = await deps.meetingRepo.findById(parsedParams.data.id);
    if (!meeting || meeting.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    const [summary, allActionItems, agentTurns, transcriptSegments] = await Promise.all([
      deps.summaryRepo.findByMeetingId(meeting.id),
      deps.actionItemRepo.listByMeeting(meeting.id),
      deps.agentTurnRepo.listByMeeting(meeting.id),
      deps.transcriptRepo.listByMeeting(meeting.id),
    ]);

    return reply.code(200).send({
      meeting,
      summary,
      actionItems: {
        kunal: allActionItems.filter((item) => item.ownerBucket === 'kunal'),
        team: allActionItems.filter((item) => item.ownerBucket === 'team'),
        all: allActionItems,
      },
      agentTurns,
      transcriptSegments,
      deferredQuestions: summary?.deferredQuestionsJson ?? [],
    });
  });

  app.post('/api/meetings/:id/synthesize', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const parsedBody = SynthesizeBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    const existing = await deps.meetingRepo.findById(parsedParams.data.id);
    if (!existing || existing.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    const result = await deps.postCallPipeline.runForMeeting(existing.id, {
      force: parsedBody.data?.force ?? false,
    });

    return reply.code(200).send({
      meeting: result.meeting,
      summary: result.summary,
      actionItems: {
        kunal: result.actionItems.filter((item) => item.ownerBucket === 'kunal'),
        team: result.actionItems.filter((item) => item.ownerBucket === 'team'),
        all: result.actionItems,
      },
      agentReplyAuditSummary: result.synthesis?.agentReplyAuditSummary ?? null,
      emailed: result.emailed,
      alreadyReady: result.alreadyReady,
      indexedDocumentsCount: result.indexedDocumentsCount,
      indexedChunksCount: result.indexedChunksCount,
    });
  });

  app.post('/api/meetings/:id/ask', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const parsedBody = AskAboutMeetingBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    const meeting = await deps.meetingRepo.findById(parsedParams.data.id);
    if (!meeting || meeting.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    const qa = await deps.meetingsQA.askAboutMeeting({
      userId: user.id,
      meetingId: meeting.id,
      question: parsedBody.data.question,
      limit: parsedBody.data.limit,
    });

    return reply.code(200).send({
      meetingId: meeting.id,
      question: parsedBody.data.question,
      answer: qa.answer,
      citations: qa.citations,
    });
  });

  app.post('/api/meetings/ask', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedBody = AskAcrossMeetingsBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    const qa = await deps.meetingsQA.askAcrossMeetings({
      userId: user.id,
      question: parsedBody.data.question,
      meetingIds: parsedBody.data.meetingIds,
      limit: parsedBody.data.limit,
    });

    return reply.code(200).send({
      question: parsedBody.data.question,
      answer: qa.answer,
      citations: qa.citations,
    });
  });

  app.post('/api/turns/:turnId/correct', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = TurnIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const parsedBody = CorrectTurnBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    const correctionText = (parsedBody.data.correction ?? parsedBody.data.userCorrection)!;

    const existingTurn = await deps.agentTurnRepo.findById(parsedParams.data.turnId);
    if (!existingTurn) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Agent turn not found',
      });
    }

    const meeting = await deps.meetingRepo.findById(existingTurn.meetingId);
    if (!meeting || meeting.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Agent turn not found',
      });
    }

    const updatedTurn = await deps.agentTurnRepo.recordCorrection(existingTurn.id, correctionText);
    if (!updatedTurn) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Agent turn not found',
      });
    }

    const triggerSegment = existingTurn.triggerSegmentId
      ? await deps.transcriptRepo.findById(existingTurn.triggerSegmentId)
      : null;

    const correctionLines = [
      `Authoritative Reply Correction (${meeting.title})`,
      triggerSegment
        ? `Original question (${triggerSegment.speakerName}): ${triggerSegment.text}`
        : null,
      existingTurn.spokenText ? `Previous AI reply (incorrect): ${existingTurn.spokenText}` : null,
      `Corrected fact / preferred reply: ${correctionText}`,
    ].filter((line): line is string => line !== null);

    const indexed = await deps.indexer.indexDocument({
      userId: user.id,
      sourceType: 'vault',
      sourceId: `correction:${updatedTurn.id}`,
      title: `Reply Correction (${meeting.title})`,
      sensitivity: 'internal_only',
      content: correctionLines.join('\n'),
      metadata: {
        kind: 'reply_correction',
        turnId: updatedTurn.id,
        meetingId: meeting.id,
        meetingTitle: meeting.title,
        correctedAt: updatedTurn.correctedAt?.toISOString() ?? new Date().toISOString(),
      },
    });

    return reply.code(200).send({
      turn: updatedTurn,
      document: indexed.document,
      chunksCount: indexed.chunks.length,
    });
  });

  app.patch('/api/action-items/:id', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = ActionItemIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const parsedBody = PatchActionItemBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    const existingItem = await deps.actionItemRepo.findById(parsedParams.data.id);
    if (!existingItem) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Action item not found',
      });
    }

    const meeting = await deps.meetingRepo.findById(existingItem.meetingId);
    if (!meeting || meeting.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Action item not found',
      });
    }

    const updated = await deps.actionItemRepo.updateStatus(existingItem.id, parsedBody.data.status);
    if (!updated) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Action item not found',
      });
    }

    return reply.code(200).send({
      actionItem: updated,
    });
  });
}

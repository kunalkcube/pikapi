import {
  EntityNotFoundError,
  PreCallBriefSchema,
  type Logger,
  type PreCallBrief,
} from '@pikapi/core';
import type {
  ActionItemRepository,
  MeetingRepository,
  MeetingSummaryRepository,
  PersonaProfileRepository,
} from '@pikapi/db';
import { z } from 'zod';
import type { HybridRetriever } from './memory/hybrid-retriever.js';
import { SensitivityFirewall } from './memory/sensitivity-firewall.js';
import { parseJsonObjectFromLlm } from './post-call-synthesizer.js';
import type { ChatClient, ChatCompletionRequest } from './types.js';
import { DEFAULT_LIVE_MODEL } from './verloc-client.js';

const RawCompiledBriefResponseSchema = z.object({
  summary: z.string(),
  recentDecisions: z.array(z.string()).default([]),
  openActionItems: z.array(z.string()).default([]),
  keyFacts: z.array(z.string()).default([]),
  citedChunkIds: z.array(z.string()).default([]),
});

export interface PreCallBriefCompilerDeps {
  chatClient: ChatClient;
  retriever: Pick<HybridRetriever, 'retrieve'>;
  personaRepo: Pick<PersonaProfileRepository, 'findByUserId'>;
  meetingRepo: Pick<MeetingRepository, 'findById' | 'listRecent' | 'saveCompiledBrief'>;
  summaryRepo: Pick<MeetingSummaryRepository, 'findByMeetingId'>;
  actionItemRepo: Pick<ActionItemRepository, 'listByMeeting'>;
  firewall?: SensitivityFirewall;
  model?: string;
  maxTokens?: number;
  reasoningEffort?: ChatCompletionRequest['reasoningEffort'];
  logger?: Logger;
}

export interface CompilePreCallBriefInput {
  meetingId: string;
  topK?: number;
}

export class PreCallBriefCompiler {
  private readonly chatClient: ChatClient;
  private readonly retriever: Pick<HybridRetriever, 'retrieve'>;
  private readonly personaRepo: Pick<PersonaProfileRepository, 'findByUserId'>;
  private readonly meetingRepo: Pick<
    MeetingRepository,
    'findById' | 'listRecent' | 'saveCompiledBrief'
  >;
  private readonly summaryRepo: Pick<MeetingSummaryRepository, 'findByMeetingId'>;
  private readonly actionItemRepo: Pick<ActionItemRepository, 'listByMeeting'>;
  private readonly firewall: SensitivityFirewall;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly reasoningEffort: ChatCompletionRequest['reasoningEffort'];
  private readonly logger: Logger | undefined;

  constructor(deps: PreCallBriefCompilerDeps) {
    this.chatClient = deps.chatClient;
    this.retriever = deps.retriever;
    this.personaRepo = deps.personaRepo;
    this.meetingRepo = deps.meetingRepo;
    this.summaryRepo = deps.summaryRepo;
    this.actionItemRepo = deps.actionItemRepo;
    this.firewall = deps.firewall ?? new SensitivityFirewall();
    this.model = deps.model ?? DEFAULT_LIVE_MODEL;
    this.maxTokens = Math.max(512, deps.maxTokens ?? 1500);
    this.reasoningEffort = deps.reasoningEffort ?? 'none';
    this.logger = deps.logger;
  }

  async compileForMeeting(input: CompilePreCallBriefInput): Promise<PreCallBrief> {
    const meeting = await this.meetingRepo.findById(input.meetingId);
    if (!meeting) {
      throw new EntityNotFoundError('Meeting', input.meetingId);
    }

    const persona = await this.personaRepo.findByUserId(meeting.userId);
    const neverDiscloseRules = persona?.neverDiscloseRules ?? [];
    const redact = (text: string) =>
      this.firewall.redactText(text, neverDiscloseRules).redactedText;

    const recentMeetings = (await this.meetingRepo.listRecent(meeting.userId, 6))
      .filter((m) => m.id !== meeting.id)
      .slice(0, 3);

    const recentContext: Array<{
      title: string;
      tldr: string | null;
      decisions: string[];
      openActions: string[];
    }> = [];

    for (const prev of recentMeetings) {
      const [summary, actions] = await Promise.all([
        this.summaryRepo.findByMeetingId(prev.id),
        this.actionItemRepo.listByMeeting(prev.id),
      ]);

      const decisions = (summary?.decisionsJson ?? []).map((d) =>
        redact(d.owner ? `${d.summary} (${d.owner})` : d.summary),
      );
      const openActions = actions
        .filter((a) => a.status === 'open')
        .map((a) => redact(`${a.ownerName}: ${a.title}${a.dueHint ? ` [${a.dueHint}]` : ''}`));

      if (summary || openActions.length > 0) {
        recentContext.push({
          title: redact(prev.title),
          tldr: summary?.tldr ? redact(summary.tldr) : null,
          decisions,
          openActions,
        });
      }
    }

    const retrievalQuery = [
      meeting.title,
      meeting.description,
      meeting.morningNote,
      persona?.currentFocus,
      persona?.roleSummary,
    ]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join('\n');

    let retrieved: Awaited<ReturnType<HybridRetriever['retrieve']>> = {
      hits: [],
      droppedRestrictedCount: 0,
      redactedRulesMatched: [],
    };
    if (retrievalQuery.length > 0) {
      try {
        retrieved = await this.retriever.retrieve({
          userId: meeting.userId,
          query: retrievalQuery,
          neverDiscloseRules,
          limit: input.topK ?? 8,
          liveCall: true,
        });
      } catch (err) {
        this.logger?.warn(
          { meetingId: meeting.id, err: err instanceof Error ? err.message : 'Unknown error' },
          'Pre-call brief retrieval failed; continuing with persona and recent meeting context',
        );
      }
    }

    const validChunkIds = new Set(retrieved.hits.map((h) => h.chunk.id));
    const redactedMorningNote = meeting.morningNote ? redact(meeting.morningNote) : null;

    // Redact all fields BEFORE sending promptContext to the LLM
    const promptContext = {
      meeting: {
        title: redact(meeting.title),
        description: meeting.description ? redact(meeting.description) : null,
        scheduledStart: meeting.scheduledStart.toISOString(),
        attendees: meeting.attendeesJson.map((a) => redact(a.name ?? a.email)),
        morningNote: redactedMorningNote,
      },
      persona: {
        roleSummary: redact(persona?.roleSummary ?? ''),
        currentFocus: redact(persona?.currentFocus ?? ''),
      },
      recentMeetings: recentContext,
      retrievedChunks: retrieved.hits.map((h) => ({
        id: h.chunk.id,
        sourceType: h.chunk.sourceType,
        content: h.chunk.content,
      })),
    };

    let parsedBriefData: z.infer<typeof RawCompiledBriefResponseSchema> | null = null;
    try {
      const completion = await this.chatClient.completeChat({
        model: this.model,
        temperature: 0.2,
        maxTokens: this.maxTokens,
        ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {}),
        responseFormat: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: [
              'You compile a concise pre-call context brief for an AI meeting delegate.',
              'Return ONLY valid JSON matching this schema:',
              '{"summary": string, "recentDecisions": string[], "openActionItems": string[], "keyFacts": string[], "citedChunkIds": string[]}',
              'Use ONLY facts present in the provided context. Cite chunk IDs from retrievedChunks.',
              'Never invent facts, dates, or commitments.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify(promptContext),
          },
        ],
      });

      const rawObj = parseJsonObjectFromLlm(completion.content);
      const validated = RawCompiledBriefResponseSchema.safeParse(rawObj);
      if (validated.success) {
        parsedBriefData = validated.data;
      } else {
        this.logger?.warn(
          { meetingId: meeting.id, error: validated.error.message },
          'LLM pre-call brief failed schema validation; using deterministic fallback',
        );
      }
    } catch (err) {
      this.logger?.warn(
        { meetingId: meeting.id, err: err instanceof Error ? err.message : 'Unknown error' },
        'Pre-call brief LLM call failed; using deterministic fallback',
      );
    }

    const fallbackDecisions = recentContext.flatMap((m) => m.decisions).slice(0, 6);
    const fallbackOpenActions = recentContext.flatMap((m) => m.openActions).slice(0, 8);
    const fallbackFacts = retrieved.hits.map((h) => h.chunk.content).slice(0, 6);
    const fallbackSummary =
      [
        persona?.currentFocus ? `Focus: ${persona.currentFocus}` : null,
        meeting.morningNote ? `Morning note: ${meeting.morningNote}` : null,
        recentContext[0]?.tldr ? `Last meeting: ${recentContext[0].tldr}` : null,
      ]
        .filter(Boolean)
        .join(' | ') || `Brief prepared for ${meeting.title}`;

    const candidateSummary =
      parsedBriefData && parsedBriefData.summary.trim().length > 0
        ? parsedBriefData.summary.trim()
        : fallbackSummary;
    const candidateDecisions = (parsedBriefData?.recentDecisions ?? fallbackDecisions)
      .map((s) => s.trim())
      .filter(Boolean);
    const candidateOpenActions = (parsedBriefData?.openActionItems ?? fallbackOpenActions)
      .map((s) => s.trim())
      .filter(Boolean);
    const candidateKeyFacts = (parsedBriefData?.keyFacts ?? fallbackFacts)
      .map((s) => s.trim())
      .filter(Boolean);
    const candidateCitedIds = (
      parsedBriefData?.citedChunkIds ?? retrieved.hits.map((h) => h.chunk.id)
    ).filter((id) => validChunkIds.has(id));

    const brief = PreCallBriefSchema.parse({
      compiledAt: new Date(),
      summary: redact(candidateSummary),
      recentDecisions: candidateDecisions.map(redact),
      openActionItems: candidateOpenActions.map(redact),
      keyFacts: candidateKeyFacts.map(redact),
      citedChunkIds: [...new Set(candidateCitedIds)],
      morningNote: redactedMorningNote,
    });

    await this.meetingRepo.saveCompiledBrief(meeting.id, brief);
    return brief;
  }
}

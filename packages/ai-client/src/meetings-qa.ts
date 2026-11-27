import type { Logger } from '@pikapi/core';
import type {
  MeetingRepository,
  MeetingSummaryRepository,
  PersonaProfileRepository,
  TranscriptRepository,
} from '@pikapi/db';
import { z } from 'zod';
import { AIGatewayResponseError } from './errors.js';
import type { HybridRetriever } from './memory/hybrid-retriever.js';
import { SensitivityFirewall } from './memory/sensitivity-firewall.js';
import { formatOffsetMs, parseJsonObjectFromLlm } from './post-call-synthesizer.js';
import type { ChatClient, ChatCompletionRequest, ChatMessage } from './types.js';
import { DEFAULT_SYNTHESIS_MODEL } from './verloc-client.js';

export const MeetingCitationSchema = z.object({
  meetingId: z.string().min(1),
  meetingTitle: z.string().optional(),
  speakerName: z.string().optional(),
  timestampMs: z.number().int().nonnegative().optional(),
  quote: z.string().min(1),
  chunkId: z.string().optional(),
});
export type MeetingCitation = z.infer<typeof MeetingCitationSchema>;

export const MeetingsQAAnswerSchema = z.object({
  answer: z.string().min(1),
  citations: z.array(MeetingCitationSchema),
});
export type MeetingsQAAnswer = z.infer<typeof MeetingsQAAnswerSchema>;

export interface AskAboutMeetingInput {
  userId: string;
  meetingId: string;
  question: string;
  limit?: number;
}

export interface AskAcrossMeetingsInput {
  userId: string;
  question: string;
  meetingIds?: string[];
  limit?: number;
}

export interface MeetingsQAServiceDeps {
  chatClient: Pick<ChatClient, 'completeChat'> & { models?: { synthesis?: string } };
  retriever: Pick<HybridRetriever, 'retrieve'>;
  transcriptRepo?: Pick<TranscriptRepository, 'listByMeeting'>;
  meetingRepo?: Pick<MeetingRepository, 'findById'>;
  summaryRepo?: Pick<MeetingSummaryRepository, 'findByMeetingId'>;
  personaRepo?: Pick<PersonaProfileRepository, 'findByUserId'>;
  firewall?: SensitivityFirewall;
  model?: string;
  maxTokens?: number;
  maxRepairRetries?: number;
  reasoningEffort?: ChatCompletionRequest['reasoningEffort'];
  logger?: Logger;
}

interface EvidenceItem {
  index: number;
  meetingId: string;
  meetingTitle?: string;
  speakerName?: string;
  timestampMs?: number;
  chunkId?: string;
  content: string;
}

const RawLlmQaSchema = z.object({
  answer: z.string().min(1),
  citations: z
    .array(
      z.object({
        evidenceIndex: z.number().int().positive().optional(),
        meetingId: z.string().optional(),
        meetingTitle: z.string().optional(),
        speakerName: z.string().optional(),
        timestampMs: z.number().nonnegative().optional(),
        quote: z.string().min(1),
        chunkId: z.string().optional(),
      }),
    )
    .default([]),
});

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'did',
  'do',
  'does',
  'for',
  'from',
  'had',
  'has',
  'have',
  'how',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'was',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
]);

const MAX_ESCALATED_TOKENS = 8192;

function extractMeetingIdFromSourceId(sourceId: string): string | undefined {
  const match = /^meeting:([^:]+):/i.exec(sourceId);
  return match?.[1];
}

function tokenizeQuery(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  return [...new Set(tokens)];
}

function scoreTextMatch(
  text: string,
  speakerName: string,
  queryTokens: readonly string[],
  fullQueryLower: string,
): number {
  const combined = `${speakerName} ${text}`.toLowerCase();
  let score = 0;
  if (fullQueryLower.length >= 4 && combined.includes(fullQueryLower)) {
    score += 5;
  }
  for (const token of queryTokens) {
    if (combined.includes(token)) {
      score += 1;
    }
  }
  return score;
}

function coerceOptionalNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return Math.round(val);
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const num = Number(val.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Math.round(num);
    }
  }
  return undefined;
}

function coerceOptionalString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeRawQaResponse(rawObj: unknown): unknown {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    return rawObj;
  }
  const obj = rawObj as Record<string, unknown>;
  const rawCitations = Array.isArray(obj['citations']) ? obj['citations'] : [];
  const citations = rawCitations
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object')
    .map((c) => {
      const quote = coerceOptionalString(c['quote']);
      if (!quote) return null;
      const rawIdx = c['evidenceIndex'] ?? c['evidence_index'];
      const evidenceIndex =
        typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx > 0
          ? rawIdx
          : undefined;
      const meetingId = coerceOptionalString(c['meetingId'] ?? c['meeting_id']);
      const meetingTitle = coerceOptionalString(c['meetingTitle'] ?? c['meeting_title']);
      const speakerName = coerceOptionalString(c['speakerName'] ?? c['speaker_name']);
      const timestampMs = coerceOptionalNumber(c['timestampMs'] ?? c['timestamp_ms']);
      const chunkId = coerceOptionalString(c['chunkId'] ?? c['chunk_id']);
      return {
        ...(evidenceIndex !== undefined ? { evidenceIndex } : {}),
        ...(meetingId !== undefined ? { meetingId } : {}),
        ...(meetingTitle !== undefined ? { meetingTitle } : {}),
        ...(speakerName !== undefined ? { speakerName } : {}),
        ...(timestampMs !== undefined ? { timestampMs } : {}),
        quote,
        ...(chunkId !== undefined ? { chunkId } : {}),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return {
    answer: coerceOptionalString(obj['answer']) ?? obj['answer'],
    citations,
  };
}

export class MeetingsQAService {
  private readonly chatClient: MeetingsQAServiceDeps['chatClient'];
  private readonly retriever: MeetingsQAServiceDeps['retriever'];
  private readonly transcriptRepo: MeetingsQAServiceDeps['transcriptRepo'];
  private readonly meetingRepo: MeetingsQAServiceDeps['meetingRepo'];
  private readonly summaryRepo: MeetingsQAServiceDeps['summaryRepo'];
  private readonly personaRepo: MeetingsQAServiceDeps['personaRepo'];
  private readonly firewall: SensitivityFirewall;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly maxRepairRetries: number;
  private readonly reasoningEffort: ChatCompletionRequest['reasoningEffort'];
  private readonly logger: Logger | undefined;

  constructor(deps: MeetingsQAServiceDeps) {
    this.chatClient = deps.chatClient;
    this.retriever = deps.retriever;
    this.transcriptRepo = deps.transcriptRepo;
    this.meetingRepo = deps.meetingRepo;
    this.summaryRepo = deps.summaryRepo;
    this.personaRepo = deps.personaRepo;
    this.firewall = deps.firewall ?? new SensitivityFirewall();
    this.model = deps.model ?? deps.chatClient.models?.synthesis ?? DEFAULT_SYNTHESIS_MODEL;
    this.maxTokens = Math.max(512, deps.maxTokens ?? 4096);
    this.maxRepairRetries = Math.max(0, deps.maxRepairRetries ?? 2);
    this.reasoningEffort = deps.reasoningEffort ?? 'none';
    this.logger = deps.logger;
  }

  async askAboutMeeting(input: AskAboutMeetingInput): Promise<MeetingsQAAnswer> {
    const question = input.question.trim();
    if (question.length === 0) {
      return {
        answer: 'Please provide a question about the meeting.',
        citations: [],
      };
    }

    const limit = Math.max(1, input.limit ?? 8);
    const persona = this.personaRepo ? await this.personaRepo.findByUserId(input.userId) : null;
    const neverDiscloseRules = persona?.neverDiscloseRules ?? [];
    const redact = (text: string) =>
      this.firewall.redactText(text, neverDiscloseRules).redactedText;

    const retrieved = await this.retriever.retrieve({
      userId: input.userId,
      query: question,
      sourceTypes: ['meeting'],
      meetingIds: [input.meetingId],
      neverDiscloseRules,
      limit,
      candidateLimit: Math.max(20, limit * 3),
      liveCall: false,
    });

    const meetingRow = this.meetingRepo ? await this.meetingRepo.findById(input.meetingId) : null;
    const evidence: EvidenceItem[] = [];

    for (const hit of retrieved.hits) {
      if (hit.chunk.sourceType !== 'meeting') continue;
      const meta = hit.chunk.metadataJson ?? {};
      const metaMeetingId =
        coerceOptionalString(meta['meetingId']) ??
        extractMeetingIdFromSourceId(hit.chunk.sourceId) ??
        '';
      if (metaMeetingId && metaMeetingId !== input.meetingId) {
        continue;
      }

      evidence.push({
        index: evidence.length + 1,
        meetingId: metaMeetingId || input.meetingId,
        meetingTitle: coerceOptionalString(meta['meetingTitle']) ?? meetingRow?.title,
        speakerName: coerceOptionalString(meta['speakerName']),
        timestampMs: coerceOptionalNumber(meta['startedAtMs']),
        chunkId: hit.chunk.id,
        content: hit.chunk.content,
      });
    }

    // Fallback direct transcript search for single-meeting queries when hybrid hits are empty or sparse
    const hasTranscriptEvidence = evidence.some((e) => e.timestampMs !== undefined);
    if (this.transcriptRepo && (evidence.length === 0 || !hasTranscriptEvidence)) {
      const segments = await this.transcriptRepo.listByMeeting(input.meetingId);
      const finalized = segments.some((s) => s.isFinal)
        ? segments.filter((s) => s.isFinal)
        : segments;

      const queryTokens = tokenizeQuery(question);
      const fullQueryLower = question.toLowerCase();

      const scored = finalized
        .map((seg) => ({
          seg,
          score: scoreTextMatch(seg.text, seg.speakerName, queryTokens, fullQueryLower),
        }))
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return a.seg.startedAtMs - b.seg.startedAtMs;
        });

      const matched = scored.filter((item) => item.score > 0).slice(0, limit);
      const fallbackSelection =
        matched.length > 0 ? matched : scored.slice(0, Math.min(limit, 6));

      for (const item of fallbackSelection) {
        const alreadyCovered = evidence.some(
          (e) =>
            e.timestampMs === item.seg.startedAtMs &&
            e.speakerName === item.seg.speakerName,
        );
        if (alreadyCovered) continue;

        evidence.push({
          index: evidence.length + 1,
          meetingId: input.meetingId,
          meetingTitle: meetingRow?.title,
          speakerName: item.seg.speakerName,
          timestampMs: item.seg.startedAtMs,
          content: redact(item.seg.text),
        });
      }
    }

    if (evidence.length === 0 && this.summaryRepo) {
      const summary = await this.summaryRepo.findByMeetingId(input.meetingId);
      if (summary) {
        evidence.push({
          index: 1,
          meetingId: input.meetingId,
          meetingTitle: meetingRow?.title,
          content: redact(
            [
              `TL;DR: ${summary.tldr}`,
              ...summary.decisionsJson.map((d) => `Decision: ${d.summary}`),
            ].join('\n'),
          ),
        });
      }
    }

    return this.synthesizeAnswer({
      question,
      evidence,
      neverDiscloseRules,
      scopeLabel: meetingRow?.title ? `Meeting "${meetingRow.title}"` : `Meeting ${input.meetingId}`,
    });
  }

  async askAcrossMeetings(input: AskAcrossMeetingsInput): Promise<MeetingsQAAnswer> {
    const question = input.question.trim();
    if (question.length === 0) {
      return {
        answer: 'Please provide a question to search across your meetings.',
        citations: [],
      };
    }

    const limit = Math.max(1, input.limit ?? 10);
    const persona = this.personaRepo ? await this.personaRepo.findByUserId(input.userId) : null;
    const neverDiscloseRules = persona?.neverDiscloseRules ?? [];
    const allowedMeetingIds =
      input.meetingIds && input.meetingIds.length > 0 ? new Set(input.meetingIds) : null;

    const retrieved = await this.retriever.retrieve({
      userId: input.userId,
      query: question,
      sourceTypes: ['meeting'],
      ...(input.meetingIds && input.meetingIds.length > 0 ? { meetingIds: input.meetingIds } : {}),
      neverDiscloseRules,
      limit,
      candidateLimit: Math.max(24, limit * 3),
      liveCall: false,
    });

    const meetingTitleCache = new Map<string, string | undefined>();
    const evidence: EvidenceItem[] = [];

    for (const hit of retrieved.hits) {
      if (hit.chunk.sourceType !== 'meeting') continue;
      const meta = hit.chunk.metadataJson ?? {};
      const meetingId =
        coerceOptionalString(meta['meetingId']) ??
        extractMeetingIdFromSourceId(hit.chunk.sourceId) ??
        '';
      if (!meetingId) continue;
      if (allowedMeetingIds && !allowedMeetingIds.has(meetingId)) continue;

      let meetingTitle = coerceOptionalString(meta['meetingTitle']);
      if (!meetingTitle && this.meetingRepo) {
        if (!meetingTitleCache.has(meetingId)) {
          try {
            const m = await this.meetingRepo.findById(meetingId);
            meetingTitleCache.set(meetingId, m?.title);
          } catch (err) {
            this.logger?.warn(
              { meetingId, err: err instanceof Error ? err.message : 'Unknown error' },
              'Failed to look up meeting title during cross-meeting Q&A',
            );
            meetingTitleCache.set(meetingId, undefined);
          }
        }
        meetingTitle = meetingTitleCache.get(meetingId);
      }

      evidence.push({
        index: evidence.length + 1,
        meetingId,
        meetingTitle,
        speakerName: coerceOptionalString(meta['speakerName']),
        timestampMs: coerceOptionalNumber(meta['startedAtMs']),
        chunkId: hit.chunk.id,
        content: hit.chunk.content,
      });
    }

    return this.synthesizeAnswer({
      question,
      evidence,
      neverDiscloseRules,
      scopeLabel: 'all indexed meetings',
    });
  }

  private async synthesizeAnswer(params: {
    question: string;
    evidence: EvidenceItem[];
    neverDiscloseRules: readonly string[];
    scopeLabel: string;
  }): Promise<MeetingsQAAnswer> {
    if (params.evidence.length === 0) {
      return {
        answer: `I couldn't find any indexed meeting transcripts or summaries in ${params.scopeLabel} to answer that question.`,
        citations: [],
      };
    }

    const redact = (text: string) =>
      this.firewall.redactText(text, params.neverDiscloseRules).redactedText;

    const formattedEvidence = params.evidence
      .map((item) => {
        const tsLabel =
          item.timestampMs !== undefined ? ` @ ${formatOffsetMs(item.timestampMs)} (${item.timestampMs}ms)` : '';
        const speakerLabel = item.speakerName ? ` | Speaker: ${item.speakerName}` : '';
        const titleLabel = item.meetingTitle ? ` (${item.meetingTitle})` : '';
        const chunkLabel = item.chunkId ? ` | Chunk: ${item.chunkId}` : '';
        return `[E${item.index}] Meeting: ${item.meetingId}${titleLabel}${speakerLabel}${tsLabel}${chunkLabel}\n${item.content}`;
      })
      .join('\n\n---\n\n');

    const systemPrompt = [
      "You are Pikapi's Meeting Intelligence Assistant answering questions strictly from retrieved meeting transcripts and summaries.",
      'Return ONLY a valid JSON object matching this exact schema:',
      '{',
      '  "answer": string,',
      '  "citations": [',
      '    {',
      '      "evidenceIndex": number,',
      '      "meetingId": string,',
      '      "meetingTitle"?: string,',
      '      "speakerName"?: string,',
      '      "timestampMs"?: number,',
      '      "quote": string,',
      '      "chunkId"?: string',
      '    }',
      '  ]',
      '}',
      'Rules:',
      '1. Ground every claim strictly in the provided [E1..En] evidence blocks.',
      '2. Cite the exact evidenceIndex and copy a concise verbatim quote supporting each claim.',
      '3. If the evidence does not contain the answer, state clearly what is missing without guessing.',
    ].join('\n');

    const userPrompt = [
      `## Question\n${params.question}`,
      `## Retrieved Meeting Evidence (${params.scopeLabel})\n${formattedEvidence}`,
    ].join('\n\n');

    const parsed = await this.completeAndValidate(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      (rawObj) => RawLlmQaSchema.parse(sanitizeRawQaResponse(rawObj)),
    );

    const evidenceByIndex = new Map(params.evidence.map((e) => [e.index, e]));
    const evidenceByChunkId = new Map(
      params.evidence.filter((e) => e.chunkId).map((e) => [e.chunkId!, e]),
    );
    const validMeetingIds = new Set(params.evidence.map((e) => e.meetingId));

    const reconciledCitations: MeetingCitation[] = [];
    const seenCitationKeys = new Set<string>();

    for (const c of parsed.citations) {
      const matched =
        (c.evidenceIndex !== undefined ? evidenceByIndex.get(c.evidenceIndex) : undefined) ??
        (c.chunkId ? evidenceByChunkId.get(c.chunkId) : undefined) ??
        (c.meetingId
          ? params.evidence.find(
              (e) =>
                e.meetingId === c.meetingId &&
                (c.timestampMs === undefined || e.timestampMs === c.timestampMs),
            )
          : undefined);

      // Reject hallucinated citations whose meetingId isn't present in retrieved evidence
      const meetingId = matched?.meetingId ?? (c.meetingId && validMeetingIds.has(c.meetingId) ? c.meetingId : undefined);
      if (!meetingId) continue;

      const meetingTitle = matched?.meetingTitle ?? c.meetingTitle;
      const speakerName = matched?.speakerName ?? c.speakerName;
      const timestampMs = matched?.timestampMs ?? c.timestampMs;
      const chunkId =
        matched?.chunkId ??
        (c.chunkId && evidenceByChunkId.has(c.chunkId) ? c.chunkId : undefined);
      const quote = redact(c.quote).trim();
      if (!quote) continue;

      const dedupeKey = `${meetingId}|${timestampMs ?? ''}|${chunkId ?? ''}|${quote.toLowerCase()}`;
      if (seenCitationKeys.has(dedupeKey)) continue;
      seenCitationKeys.add(dedupeKey);

      reconciledCitations.push(
        MeetingCitationSchema.parse({
          meetingId,
          ...(meetingTitle !== undefined ? { meetingTitle } : {}),
          ...(speakerName !== undefined ? { speakerName } : {}),
          ...(timestampMs !== undefined ? { timestampMs } : {}),
          quote,
          ...(chunkId !== undefined ? { chunkId } : {}),
        }),
      );
    }

    return MeetingsQAAnswerSchema.parse({
      answer: redact(parsed.answer),
      citations: reconciledCitations,
    });
  }

  private async completeAndValidate<T>(
    messages: ChatMessage[],
    validate: (rawObj: unknown) => T,
  ): Promise<T> {
    let lastRawContent = '';
    let lastErrorMessage = '';
    let lastFinishReason: string | null = null;
    let lastWasEmptyOrTruncated = false;
    const totalAttempts = this.maxRepairRetries + 1;

    for (let attempt = 0; attempt <= this.maxRepairRetries; attempt++) {
      let attemptMessages: ChatMessage[];
      if (attempt === 0) {
        attemptMessages = messages;
      } else if (lastWasEmptyOrTruncated) {
        attemptMessages = [
          ...messages,
          {
            role: 'user',
            content: [
              `Previous response was empty or truncated (finishReason=${lastFinishReason ?? 'unknown'}, error=${lastErrorMessage}).`,
              'Return ONLY a concise, complete, valid JSON object matching { "answer": string, "citations": [...] }.',
            ].join('\n'),
          },
        ];
      } else {
        attemptMessages = [
          ...messages,
          { role: 'assistant', content: lastRawContent.slice(0, 6000) },
          {
            role: 'user',
            content: [
              `Your previous JSON output failed validation: ${lastErrorMessage}`,
              'Return ONLY a valid JSON object matching { "answer": string, "citations": [...] }.',
            ].join('\n'),
          },
        ];
      }

      const attemptMaxTokens =
        attempt > 0 && lastWasEmptyOrTruncated
          ? Math.min(MAX_ESCALATED_TOKENS, this.maxTokens * 2)
          : this.maxTokens;

      const response = await this.chatClient.completeChat({
        model: this.model,
        messages: attemptMessages,
        temperature: 0.2,
        maxTokens: attemptMaxTokens,
        ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {}),
        ...(attempt === 0 || !lastWasEmptyOrTruncated
          ? { responseFormat: { type: 'json_object' } }
          : {}),
      });

      lastRawContent = response.content;
      lastFinishReason = response.finishReason ?? null;
      lastWasEmptyOrTruncated =
        response.content.trim().length === 0 || response.finishReason === 'length';

      try {
        const parsedJson = parseJsonObjectFromLlm(response.content);
        return validate(parsedJson);
      } catch (err) {
        lastErrorMessage = err instanceof Error ? err.message : 'Invalid JSON or schema mismatch';
        this.logger?.warn(
          {
            attempt,
            maxAttempts: totalAttempts,
            model: this.model,
            finishReason: lastFinishReason,
            contentLength: response.content.length,
            reasoningLength: response.reasoningContent?.length ?? 0,
            error: lastErrorMessage,
          },
          'Meetings Q&A JSON parse/validation failed',
        );
      }
    }

    throw new AIGatewayResponseError(
      '/chat/completions',
      `Meetings Q&A failed JSON schema validation after ${totalAttempts} attempt(s): ${lastErrorMessage}`,
    );
  }
}

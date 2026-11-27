import {
  ActionItemOwnerBucketSchema,
  DeferredQuestionSchema,
  MeetingDecisionSchema,
  MeetingTopicSchema,
  type Logger,
} from '@pikapi/core';
import type { AgentTurnRow, MeetingRow, TranscriptSegmentRow } from '@pikapi/db';
import { z } from 'zod';
import { AIGatewayResponseError } from './errors.js';
import type { ChatClient, ChatCompletionRequest, ChatMessage } from './types.js';
import { DEFAULT_SYNTHESIS_MODEL } from './verloc-client.js';

export const SynthesizedTopicSchema = MeetingTopicSchema;
export type SynthesizedTopic = z.infer<typeof SynthesizedTopicSchema>;

export const SynthesizedDecisionSchema = MeetingDecisionSchema;
export type SynthesizedDecision = z.infer<typeof SynthesizedDecisionSchema>;

export const SynthesizedActionItemSchema = z.object({
  ownerBucket: ActionItemOwnerBucketSchema,
  ownerName: z.string().min(1),
  title: z.string().min(1),
  dueHint: z.string().optional(),
  sourceQuote: z.string().optional(),
});
export type SynthesizedActionItem = z.infer<typeof SynthesizedActionItemSchema>;

export const SynthesizedDeferredQuestionSchema = DeferredQuestionSchema;
export type SynthesizedDeferredQuestion = z.infer<typeof SynthesizedDeferredQuestionSchema>;

export const SynthesizedMeetingOutputSchema = z.object({
  tldr: z.string().min(1),
  topics: z.array(SynthesizedTopicSchema),
  decisions: z.array(SynthesizedDecisionSchema),
  actionItems: z.array(SynthesizedActionItemSchema),
  agentReplyAuditSummary: z.string().min(1),
  deferredQuestions: z.array(SynthesizedDeferredQuestionSchema),
});
export type SynthesizedMeetingOutput = z.infer<typeof SynthesizedMeetingOutputSchema>;

const ChunkSynthesisSchema = z.object({
  summary: z.string().default(''),
  topics: z.array(SynthesizedTopicSchema).default([]),
  decisions: z.array(SynthesizedDecisionSchema).default([]),
  actionItems: z.array(SynthesizedActionItemSchema).default([]),
  deferredQuestions: z.array(SynthesizedDeferredQuestionSchema).default([]),
});

export type SynthesisMeetingInput = Pick<
  MeetingRow,
  'id' | 'userId' | 'title' | 'description' | 'attendeesJson' | 'scheduledStart' | 'scheduledEnd' | 'morningNote'
>;

export type SynthesisTranscriptSegment = Pick<
  TranscriptSegmentRow,
  'id' | 'speakerName' | 'speakerEmail' | 'text' | 'source' | 'startedAtMs' | 'endedAtMs' | 'isFinal'
>;

export type SynthesisAgentTurn = Pick<
  AgentTurnRow,
  | 'id'
  | 'triggerSegmentId'
  | 'tier'
  | 'channel'
  | 'spokenText'
  | 'citedChunkIds'
  | 'status'
  | 'userCorrection'
  | 'createdAt'
>;

export interface SynthesizeMeetingInput {
  meeting: SynthesisMeetingInput;
  segments: readonly SynthesisTranscriptSegment[];
  agentTurns: readonly SynthesisAgentTurn[];
  ownerName?: string;
}

export const DEFAULT_SYNTHESIS_TIMEOUT_MS = 120_000;

export interface PostCallSynthesizerDeps {
  chatClient: Pick<ChatClient, 'completeChat'> & { models?: { synthesis?: string } };
  model?: string;
  maxTokens?: number;
  chunkMaxTokens?: number;
  maxTranscriptChars?: number;
  chunkMaxChars?: number;
  maxRepairRetries?: number;
  requestTimeoutMs?: number;
  reasoningEffort?: ChatCompletionRequest['reasoningEffort'];
  fallbackOnValidationFailure?: boolean;
  logger?: Logger;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ESCALATED_TOKENS = 16_384;

export function formatOffsetMs(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

function stripThinkingBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

function findBalancedBraceEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

function extractBalancedJsonObject(text: string): string | null {
  let searchPos = text.indexOf('{');
  if (searchPos === -1) return null;

  let firstCandidate: string | null = null;
  let jsonLikeTruncated: string | null = null;

  while (searchPos !== -1) {
    const endIdx = findBalancedBraceEnd(text, searchPos);
    if (endIdx !== -1) {
      const slice = text.slice(searchPos, endIdx + 1).trim();
      if (firstCandidate === null) {
        firstCandidate = slice;
      }
      try {
        JSON.parse(slice);
        return slice;
      } catch {
        try {
          JSON.parse(repairTrailingCommas(slice));
          return slice;
        } catch {
          // Prose placeholder like `{foo}` before real JSON; continue searching
        }
      }
      searchPos = text.indexOf('{', endIdx + 1);
    } else {
      const tail = text.slice(searchPos).trim();
      if (firstCandidate === null) {
        firstCandidate = tail;
      }
      if (/^\{\s*(?:"|\}|$)/.test(tail)) {
        jsonLikeTruncated = tail;
        break;
      }
      searchPos = text.indexOf('{', searchPos + 1);
    }
  }

  return jsonLikeTruncated ?? firstCandidate;
}

export function extractJsonString(raw: string): string {
  const cleaned = stripThinkingBlocks(raw);
  if (!cleaned) return '';

  // 1. Exact fenced block
  const exactFence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (exactFence?.[1]) {
    const inner = exactFence[1].trim();
    return extractBalancedJsonObject(inner) ?? inner;
  }

  // 2. Embedded fenced block inside prose
  const embeddedFence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (embeddedFence?.[1]) {
    const inner = embeddedFence[1].trim();
    if (inner.startsWith('{') || inner.startsWith('[')) {
      return extractBalancedJsonObject(inner) ?? inner;
    }
  }

  // 3. Unclosed markdown fence (e.g. truncated before closing ```)
  const unclosedFence = /```(?:json)?\s*([\s\S]*)$/i.exec(cleaned);
  if (unclosedFence?.[1]) {
    const inner = unclosedFence[1].trim();
    const balanced = extractBalancedJsonObject(inner);
    if (balanced) return balanced;
  }

  // 4. Balanced JSON object inside prose (or truncated starting at first '{')
  const balanced = extractBalancedJsonObject(cleaned);
  if (balanced) {
    return balanced;
  }

  return cleaned;
}

function repairTrailingCommas(jsonText: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < jsonText.length; i++) {
    const ch = jsonText[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < jsonText.length && /\s/.test(jsonText[j]!)) {
        j++;
      }
      const next = jsonText[j];
      if (next === '}' || next === ']') {
        // Drop trailing comma
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/**
 * Best-effort structural recovery for JSON truncated mid-stream (e.g. finish_reason="length").
 * Closes open string literals, trims dangling partial key/value fragments, and balances open
 * `[` / `{` containers. Callers MUST still validate the parsed object with a strict schema.
 */
export function repairTruncatedJson(jsonText: string): string {
  const trimmed = jsonText.trim();
  if (!trimmed.startsWith('{')) {
    return trimmed;
  }

  const stack: Array<'{' | '['> = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack[stack.length - 1] === expected) {
        stack.pop();
      }
    }
  }

  let candidate = trimmed;

  // Close an unterminated string literal
  if (inString) {
    if (escaped) {
      candidate = candidate.slice(0, -1);
    }
    // Strip incomplete \uXXXX escape at the very end
    candidate = candidate.replace(/\\u[0-9a-fA-F]{0,3}$/, '');
    candidate += '"';
  }

  // Re-trim dangling incomplete trailing tokens before closing containers
  for (let pass = 0; pass < 4; pass++) {
    const before = candidate;
    candidate = candidate.trimEnd();
    // Remove dangling comma
    candidate = candidate.replace(/,\s*$/, '');
    // Remove dangling property with colon and no value: `"key":`
    candidate = candidate.replace(/(?:,\s*)?"(?:[^"\\]|\\.)*"\s*:\s*$/, '');
    // Remove dangling incomplete primitive or truncated number after colon: `"key": tru` / `"key": -` / `"key": 12.` / `"key": 1e+`
    candidate = candidate.replace(
      /(?:,\s*)?"(?:[^"\\]|\\.)*"\s*:\s*(?:t(?:r(?:u)?)?|f(?:a(?:l(?:s)?)?)?|n(?:u(?:l)?)?|-|-?\d+(?:\.|(?:\.\d+)?[eE][+-]?))$/,
      '',
    );
    // Remove dangling standalone property key inside an object without colon: `{..., "partialKey"` or `{"partialKey"`
    if (stack[stack.length - 1] === '{') {
      candidate = candidate.replace(/,\s*"(?:[^"\\]|\\.)*"\s*$/, '');
      candidate = candidate.replace(/(\{)\s*"(?:[^"\\]|\\.)*"\s*$/, '$1');
    }
    candidate = candidate.replace(/,\s*$/, '');
    if (candidate === before) break;
  }

  // Recompute open container stack on cleaned candidate
  const finalStack: Array<'{' | '['> = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i]!;
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{' || ch === '[') {
      finalStack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (finalStack[finalStack.length - 1] === expected) {
        finalStack.pop();
      }
    }
  }

  for (let i = finalStack.length - 1; i >= 0; i--) {
    candidate += finalStack[i] === '{' ? '}' : ']';
  }

  return repairTrailingCommas(candidate);
}

export function parseJsonObjectFromLlm(raw: string): unknown {
  const extracted = extractJsonString(raw);
  if (!extracted) {
    throw new SyntaxError('Empty LLM response (expected JSON object)');
  }

  try {
    return JSON.parse(extracted) as unknown;
  } catch (firstErr) {
    const commaRepaired = repairTrailingCommas(extracted);
    try {
      return JSON.parse(commaRepaired) as unknown;
    } catch {
      const truncationRepaired = repairTruncatedJson(commaRepaired);
      try {
        return JSON.parse(truncationRepaired) as unknown;
      } catch {
        throw firstErr;
      }
    }
  }
}

function coerceTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.round(parsed);
      }
    }
  }
  return undefined;
}

function nonEmptyStringOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOwnerBucket(
  rawBucket: unknown,
  rawOwnerName: unknown,
  ownerFirstNameLower: string,
): 'kunal' | 'team' {
  if (typeof rawBucket === 'string') {
    const normalized = rawBucket.trim().toLowerCase();
    if (normalized === 'kunal' || normalized === ownerFirstNameLower) {
      return 'kunal';
    }
    if (normalized === 'team') {
      return 'team';
    }
  }
  if (typeof rawOwnerName === 'string') {
    const ownerLower = rawOwnerName.trim().toLowerCase();
    if (
      ownerLower === 'kunal' ||
      ownerLower === ownerFirstNameLower ||
      ownerLower.startsWith(`${ownerFirstNameLower} `)
    ) {
      return 'kunal';
    }
  }
  return 'team';
}

function sanitizeSynthesisPayload(
  rawObj: unknown,
  validTurnIds: ReadonlySet<string>,
  ownerName: string,
  agentTurnsCount: number,
): unknown {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    return rawObj;
  }
  const obj = rawObj as Record<string, unknown>;
  const ownerFirstNameLower = (ownerName.split(/\s+/)[0] ?? 'kunal').toLowerCase();

  const rawTopics = obj['topics'];
  const topics = Array.isArray(rawTopics)
    ? rawTopics
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => {
          const title = nonEmptyStringOrUndefined(item['title']);
          if (!title) return null;
          const summary = typeof item['summary'] === 'string' ? item['summary'].trim() : '';
          const timestampMs = coerceTimestampMs(item['timestampMs'] ?? item['timestamp_ms']);
          return {
            title,
            summary,
            ...(timestampMs !== undefined ? { timestampMs } : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
    : [];

  const rawDecisions = obj['decisions'];
  const decisions = Array.isArray(rawDecisions)
    ? rawDecisions
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => {
          const summary = nonEmptyStringOrUndefined(item['summary']);
          if (!summary) return null;
          const owner = nonEmptyStringOrUndefined(item['owner']);
          const timestampMs = coerceTimestampMs(item['timestampMs'] ?? item['timestamp_ms']);
          return {
            summary,
            ...(owner !== undefined ? { owner } : {}),
            ...(timestampMs !== undefined ? { timestampMs } : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
    : [];

  const rawActionItems = obj['actionItems'] ?? obj['action_items'];
  const actionItems = Array.isArray(rawActionItems)
    ? rawActionItems
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => {
          const title = nonEmptyStringOrUndefined(item['title']);
          if (!title) return null;
          const rawBucket = item['ownerBucket'] ?? item['owner_bucket'];
          const rawOwner = item['ownerName'] ?? item['owner_name'];
          const ownerBucket = normalizeOwnerBucket(rawBucket, rawOwner, ownerFirstNameLower);
          const ownerNameVal =
            nonEmptyStringOrUndefined(rawOwner) ??
            (ownerBucket === 'kunal' ? ownerName : 'Team');
          const dueHint = nonEmptyStringOrUndefined(item['dueHint'] ?? item['due_hint']);
          const sourceQuote = nonEmptyStringOrUndefined(
            item['sourceQuote'] ?? item['source_quote'],
          );
          return {
            ownerBucket,
            ownerName: ownerNameVal,
            title,
            ...(dueHint !== undefined ? { dueHint } : {}),
            ...(sourceQuote !== undefined ? { sourceQuote } : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
    : [];

  const rawDeferred = obj['deferredQuestions'] ?? obj['deferred_questions'];
  const deferredQuestions = Array.isArray(rawDeferred)
    ? rawDeferred
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => {
          const question = nonEmptyStringOrUndefined(item['question']);
          if (!question) return null;
          const askedBy = nonEmptyStringOrUndefined(item['askedBy'] ?? item['asked_by']);
          const timestampMs = coerceTimestampMs(item['timestampMs'] ?? item['timestamp_ms']);
          const rawTurnId = nonEmptyStringOrUndefined(item['turnId'] ?? item['turn_id']);
          const turnId =
            rawTurnId && UUID_REGEX.test(rawTurnId) && validTurnIds.has(rawTurnId)
              ? rawTurnId
              : undefined;
          return {
            question,
            ...(askedBy !== undefined ? { askedBy } : {}),
            ...(timestampMs !== undefined ? { timestampMs } : {}),
            ...(turnId !== undefined ? { turnId } : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
    : [];

  const tldr =
    nonEmptyStringOrUndefined(obj['tldr']) ?? nonEmptyStringOrUndefined(obj['summary']);
  const agentReplyAuditSummary =
    nonEmptyStringOrUndefined(
      obj['agentReplyAuditSummary'] ?? obj['agent_reply_audit_summary'],
    ) ??
    (agentTurnsCount === 0
      ? 'Agent remained silent throughout the meeting.'
      : `Agent evaluated ${agentTurnsCount} turn(s) during the meeting.`);

  return {
    ...(tldr ? { tldr } : { tldr: obj['tldr'] }),
    topics,
    decisions,
    actionItems,
    agentReplyAuditSummary,
    deferredQuestions,
  };
}

function sanitizeChunkPayload(rawObj: unknown, validTurnIds: ReadonlySet<string>, ownerName: string): unknown {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    return rawObj;
  }
  const normalized = sanitizeSynthesisPayload(rawObj, validTurnIds, ownerName, 0) as Record<
    string,
    unknown
  >;
  const obj = rawObj as Record<string, unknown>;
  const summary =
    nonEmptyStringOrUndefined(obj['summary']) ??
    nonEmptyStringOrUndefined(obj['tldr']) ??
    '';

  return {
    summary,
    topics: normalized['topics'] ?? [],
    decisions: normalized['decisions'] ?? [],
    actionItems: normalized['actionItems'] ?? [],
    deferredQuestions: normalized['deferredQuestions'] ?? [],
  };
}

function formatTranscriptLines(segments: readonly SynthesisTranscriptSegment[]): string[] {
  return segments.map((seg) => {
    const timeLabel = formatOffsetMs(seg.startedAtMs);
    const channelTag = seg.source === 'chat' ? ' [chat]' : '';
    return `[${seg.startedAtMs}ms | ${timeLabel}]${channelTag} ${seg.speakerName}: ${seg.text}`;
  });
}

function partitionSegmentsByChars(
  segments: readonly SynthesisTranscriptSegment[],
  chunkMaxChars: number,
): SynthesisTranscriptSegment[][] {
  const chunks: SynthesisTranscriptSegment[][] = [];
  let current: SynthesisTranscriptSegment[] = [];
  let currentChars = 0;

  for (const seg of segments) {
    const line = `[${seg.startedAtMs}ms | ${formatOffsetMs(seg.startedAtMs)}] ${seg.speakerName}: ${seg.text}`;
    const lineLen = line.length + 1;
    if (current.length > 0 && currentChars + lineLen > chunkMaxChars) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(seg);
    currentChars += lineLen;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function buildDeterministicFallbackSummary(params: {
  meeting: SynthesisMeetingInput;
  segments: readonly SynthesisTranscriptSegment[];
  agentTurns: readonly SynthesisAgentTurn[];
  segmentById: ReadonlyMap<string, SynthesisTranscriptSegment>;
}): SynthesizedMeetingOutput {
  const speakers = [...new Set(params.segments.map((s) => s.speakerName).filter(Boolean))];
  const speakerSummary =
    speakers.length > 0 ? ` with ${speakers.slice(0, 6).join(', ')}` : '';
  const firstText = params.segments[0]?.text.trim().slice(0, 180);

  const tldr =
    params.segments.length > 0
      ? `Recorded ${params.segments.length} transcript segment(s) for "${params.meeting.title}"${speakerSummary}.${firstText ? ` Opening excerpt: "${firstText}"` : ''}`
      : `Completed "${params.meeting.title}" with ${params.agentTurns.length} evaluated agent turn(s).`;

  const spokenCount = params.agentTurns.filter(
    (t) => t.status === 'spoken' || t.status === 'posted_chat',
  ).length;
  const deferredCount = params.agentTurns.filter((t) => t.status === 'deferred').length;
  const agentReplyAuditSummary =
    params.agentTurns.length === 0
      ? 'Agent remained silent throughout the meeting.'
      : `Agent evaluated ${params.agentTurns.length} turn(s): ${spokenCount} answered, ${deferredCount} deferred.`;

  const deferredQuestions: SynthesizedDeferredQuestion[] = [];
  for (const turn of params.agentTurns) {
    if (
      turn.tier !== 'tier2_commitment_or_approval' &&
      turn.tier !== 'tier3_unknown_or_restricted'
    ) {
      continue;
    }
    if (turn.status === 'silent') continue;
    const trigger = turn.triggerSegmentId ? params.segmentById.get(turn.triggerSegmentId) : undefined;
    if (!trigger?.text.trim()) continue;
    deferredQuestions.push({
      question: trigger.text.trim(),
      askedBy: trigger.speakerName,
      timestampMs: Math.max(0, Math.round(trigger.startedAtMs)),
      ...(UUID_REGEX.test(turn.id) ? { turnId: turn.id } : {}),
    });
  }

  return SynthesizedMeetingOutputSchema.parse({
    tldr,
    topics: [],
    decisions: [],
    actionItems: [],
    agentReplyAuditSummary,
    deferredQuestions,
  });
}

export class PostCallSynthesizer {
  private readonly chatClient: PostCallSynthesizerDeps['chatClient'];
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly chunkMaxTokens: number;
  private readonly maxTranscriptChars: number;
  private readonly chunkMaxChars: number;
  private readonly maxRepairRetries: number;
  private readonly requestTimeoutMs: number;
  private readonly reasoningEffort: ChatCompletionRequest['reasoningEffort'];
  private readonly fallbackOnValidationFailure: boolean;
  private readonly logger: Logger | undefined;

  constructor(deps: PostCallSynthesizerDeps) {
    this.chatClient = deps.chatClient;
    this.model = deps.model ?? deps.chatClient.models?.synthesis ?? DEFAULT_SYNTHESIS_MODEL;
    this.maxTokens = Math.max(512, deps.maxTokens ?? 8192);
    this.chunkMaxTokens = Math.max(512, deps.chunkMaxTokens ?? 4096);
    this.maxTranscriptChars = Math.max(2000, deps.maxTranscriptChars ?? 80_000);
    this.chunkMaxChars = Math.max(1000, deps.chunkMaxChars ?? 28_000);
    this.maxRepairRetries = Math.max(0, deps.maxRepairRetries ?? 2);
    this.requestTimeoutMs = Math.max(1_000, deps.requestTimeoutMs ?? DEFAULT_SYNTHESIS_TIMEOUT_MS);
    this.reasoningEffort = deps.reasoningEffort ?? 'none';
    this.fallbackOnValidationFailure = deps.fallbackOnValidationFailure ?? true;
    this.logger = deps.logger;
  }

  async synthesize(input: SynthesizeMeetingInput): Promise<SynthesizedMeetingOutput> {
    const ownerName = input.ownerName?.trim() || 'Kunal';
    const orderedSegments = [...input.segments].sort((a, b) => a.startedAtMs - b.startedAtMs);
    const finalizedSegments = orderedSegments.some((s) => s.isFinal)
      ? orderedSegments.filter((s) => s.isFinal)
      : orderedSegments;
    const validTurnIds = new Set(input.agentTurns.map((t) => t.id));

    if (finalizedSegments.length === 0 && input.agentTurns.length === 0) {
      return SynthesizedMeetingOutputSchema.parse({
        tldr: `No transcript segments were recorded for "${input.meeting.title}".`,
        topics: [],
        decisions: [],
        actionItems: [],
        agentReplyAuditSummary: 'Agent had no live turns during this meeting.',
        deferredQuestions: [],
      });
    }

    const segmentById = new Map(orderedSegments.map((s) => [s.id, s]));
    const formattedTranscript = formatTranscriptLines(finalizedSegments).join('\n');
    const formattedTurns = input.agentTurns.map((turn) => {
      const trigger = turn.triggerSegmentId ? segmentById.get(turn.triggerSegmentId) : undefined;
      return {
        turnId: turn.id,
        tier: turn.tier,
        channel: turn.channel,
        status: turn.status,
        spokenText: turn.spokenText,
        citedChunkIdsCount: turn.citedChunkIds.length,
        userCorrection: turn.userCorrection,
        trigger: trigger
          ? {
              speakerName: trigger.speakerName,
              startedAtMs: trigger.startedAtMs,
              text: trigger.text,
            }
          : null,
      };
    });

    const meetingHeader = {
      meetingId: input.meeting.id,
      title: input.meeting.title,
      description: input.meeting.description,
      scheduledStart: input.meeting.scheduledStart.toISOString(),
      scheduledEnd: input.meeting.scheduledEnd.toISOString(),
      attendees: input.meeting.attendeesJson.map((a) => a.name ?? a.email),
      morningNote: input.meeting.morningNote,
      ownerName,
    };

    try {
      if (formattedTranscript.length <= this.maxTranscriptChars) {
        return await this.runFullSynthesis({
          meetingHeader,
          transcriptText: formattedTranscript,
          formattedTurns,
          validTurnIds,
          ownerName,
        });
      }

      // Long transcript: hierarchical map-reduce synthesis
      const segmentChunks = partitionSegmentsByChars(finalizedSegments, this.chunkMaxChars);
      this.logger?.info(
        {
          meetingId: input.meeting.id,
          totalSegments: finalizedSegments.length,
          transcriptChars: formattedTranscript.length,
          chunkCount: segmentChunks.length,
        },
        'Transcript exceeded single-pass threshold; running hierarchical post-call synthesis',
      );

      const chunkOutputs: Array<z.infer<typeof ChunkSynthesisSchema>> = [];
      for (let i = 0; i < segmentChunks.length; i++) {
        const chunkSegments = segmentChunks[i];
        if (!chunkSegments || chunkSegments.length === 0) continue;
        const chunkText = formatTranscriptLines(chunkSegments).join('\n');
        const chunkOut = await this.runChunkSynthesis({
          meetingTitle: input.meeting.title,
          ownerName,
          chunkIndex: i + 1,
          totalChunks: segmentChunks.length,
          chunkText,
          validTurnIds,
        });
        chunkOutputs.push(chunkOut);
      }

      return await this.runReduceSynthesis({
        meetingHeader,
        chunkOutputs,
        formattedTurns,
        validTurnIds,
        ownerName,
      });
    } catch (err) {
      if (this.fallbackOnValidationFailure && err instanceof AIGatewayResponseError) {
        this.logger?.error(
          {
            meetingId: input.meeting.id,
            model: this.model,
            err: err.message,
          },
          'Post-call synthesis exhausted JSON validation retries; returning deterministic fallback summary',
        );
        return buildDeterministicFallbackSummary({
          meeting: input.meeting,
          segments: finalizedSegments,
          agentTurns: input.agentTurns,
          segmentById,
        });
      }
      throw err;
    }
  }

  private async runFullSynthesis(params: {
    meetingHeader: Record<string, unknown>;
    transcriptText: string;
    formattedTurns: unknown[];
    validTurnIds: ReadonlySet<string>;
    ownerName: string;
  }): Promise<SynthesizedMeetingOutput> {
    const systemPrompt = [
      `You are Pikapi's post-call intelligence synthesizer analyzing a completed meeting on behalf of ${params.ownerName}.`,
      'Return ONLY a valid JSON object matching this exact structure (no surrounding markdown prose):',
      '{',
      '  "tldr": string,',
      '  "topics": [{ "title": string, "timestampMs": number, "summary": string }],',
      '  "decisions": [{ "summary": string, "owner"?: string, "timestampMs"?: number }],',
      '  "actionItems": [{ "ownerBucket": "kunal" | "team", "ownerName": string, "title": string, "dueHint"?: string, "sourceQuote"?: string }],',
      '  "agentReplyAuditSummary": string,',
      '  "deferredQuestions": [{ "question": string, "askedBy"?: string, "timestampMs"?: number, "turnId"?: string }]',
      '}',
      'Rules:',
      `1. Split actionItems accurately into ownerBucket="kunal" (for ${params.ownerName}) vs ownerBucket="team" (everyone else).`,
      '2. Use exact millisecond timestamps (timestampMs) from the transcript lines.',
      '3. Include any tier2_commitment_or_approval or tier3_unknown_or_restricted agent turns or unanswered direct questions in deferredQuestions (preserving exact turnId UUID when present).',
      '4. Summarize how the AI delegate performed in agentReplyAuditSummary (what it answered, deferred, or if it stayed silent).',
      '5. Do not invent facts, owners, or decisions not supported by the transcript.',
    ].join('\n');

    const userPrompt = [
      '## Meeting Metadata',
      JSON.stringify(params.meetingHeader, null, 2),
      '',
      '## Ordered Transcript',
      params.transcriptText || '(empty)',
      '',
      '## Agent Turns Audit Log',
      JSON.stringify(params.formattedTurns, null, 2),
    ].join('\n');

    return this.completeAndValidate(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      this.maxTokens,
      (rawObj) =>
        SynthesizedMeetingOutputSchema.parse(
          sanitizeSynthesisPayload(
            rawObj,
            params.validTurnIds,
            params.ownerName,
            params.formattedTurns.length,
          ),
        ),
    );
  }

  private async runChunkSynthesis(params: {
    meetingTitle: string;
    ownerName: string;
    chunkIndex: number;
    totalChunks: number;
    chunkText: string;
    validTurnIds: ReadonlySet<string>;
  }): Promise<z.infer<typeof ChunkSynthesisSchema>> {
    const systemPrompt = [
      `You are extracting structured meeting notes from chunk ${params.chunkIndex}/${params.totalChunks} of "${params.meetingTitle}" for ${params.ownerName}.`,
      'Return ONLY a valid JSON object matching:',
      '{ "summary": string, "topics": [{ "title": string, "timestampMs": number, "summary": string }], "decisions": [{ "summary": string, "owner"?: string, "timestampMs"?: number }], "actionItems": [{ "ownerBucket": "kunal" | "team", "ownerName": string, "title": string, "dueHint"?: string, "sourceQuote"?: string }], "deferredQuestions": [{ "question": string, "askedBy"?: string, "timestampMs"?: number }] }',
      'Preserve exact timestampMs numbers from the transcript lines.',
    ].join('\n');

    return this.completeAndValidate(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: params.chunkText },
      ],
      this.chunkMaxTokens,
      (rawObj) =>
        ChunkSynthesisSchema.parse(
          sanitizeChunkPayload(rawObj, params.validTurnIds, params.ownerName),
        ),
    );
  }

  private async runReduceSynthesis(params: {
    meetingHeader: Record<string, unknown>;
    chunkOutputs: Array<z.infer<typeof ChunkSynthesisSchema>>;
    formattedTurns: unknown[];
    validTurnIds: ReadonlySet<string>;
    ownerName: string;
  }): Promise<SynthesizedMeetingOutput> {
    const meetingTitle = typeof params.meetingHeader['title'] === 'string' ? params.meetingHeader['title'] : 'Meeting';
    const systemPrompt = [
      `You are Pikapi's post-call intelligence synthesizer combining chunk extractions for "${meetingTitle}" on behalf of ${params.ownerName}.`,
      'Deduplicate overlapping topics, decisions, action items, and deferred questions while preserving earliest accurate timestampMs values.',
      'Return ONLY a valid JSON object matching:',
      '{',
      '  "tldr": string,',
      '  "topics": [{ "title": string, "timestampMs": number, "summary": string }],',
      '  "decisions": [{ "summary": string, "owner"?: string, "timestampMs"?: number }],',
      '  "actionItems": [{ "ownerBucket": "kunal" | "team", "ownerName": string, "title": string, "dueHint"?: string, "sourceQuote"?: string }],',
      '  "agentReplyAuditSummary": string,',
      '  "deferredQuestions": [{ "question": string, "askedBy"?: string, "timestampMs"?: number, "turnId"?: string }]',
      '}',
    ].join('\n');

    const userPrompt = [
      '## Meeting Metadata',
      JSON.stringify(params.meetingHeader, null, 2),
      '',
      '## Chunk Extractions (Time-Ordered)',
      JSON.stringify(params.chunkOutputs, null, 2),
      '',
      '## Agent Turns Audit Log',
      JSON.stringify(params.formattedTurns, null, 2),
    ].join('\n');

    return this.completeAndValidate(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      this.maxTokens,
      (rawObj) =>
        SynthesizedMeetingOutputSchema.parse(
          sanitizeSynthesisPayload(
            rawObj,
            params.validTurnIds,
            params.ownerName,
            params.formattedTurns.length,
          ),
        ),
    );
  }

  private async completeAndValidate<T>(
    messages: ChatMessage[],
    baseMaxTokens: number,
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
        // Avoid echoing an empty or mid-token truncated assistant turn back to the model
        attemptMessages = [
          ...messages,
          {
            role: 'user',
            content: [
              `Previous response was empty or truncated (finishReason=${lastFinishReason ?? 'unknown'}, error=${lastErrorMessage}).`,
              'Return ONLY a concise, complete, valid JSON object matching the requested schema. Do NOT include thinking preamble, commentary, or markdown fences.',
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
              'Return ONLY a valid JSON object matching the exact requested schema with no markdown or commentary.',
            ].join('\n'),
          },
        ];
      }

      const attemptMaxTokens =
        attempt > 0 && lastWasEmptyOrTruncated
          ? Math.min(MAX_ESCALATED_TOKENS, baseMaxTokens * 2)
          : baseMaxTokens;

      const req: ChatCompletionRequest = {
        model: this.model,
        messages: attemptMessages,
        temperature: 0.2,
        maxTokens: attemptMaxTokens,
        timeoutMs: this.requestTimeoutMs,
        ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {}),
        // On retry after empty/truncated output, omit response_format in case gateway + model conflicts
        ...(attempt === 0 || !lastWasEmptyOrTruncated
          ? { responseFormat: { type: 'json_object' } }
          : {}),
      };

      const response = await this.chatClient.completeChat(req);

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
            usage: response.usage,
            contentPreview: response.content.slice(0, 200),
            error: lastErrorMessage,
          },
          'Post-call synthesis JSON parse/validation failed',
        );
      }
    }

    throw new AIGatewayResponseError(
      '/chat/completions',
      `Post-call synthesis failed JSON schema validation after ${totalAttempts} attempt(s): ${lastErrorMessage}`,
    );
  }
}

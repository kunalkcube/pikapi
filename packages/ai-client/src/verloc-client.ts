import {
  ClefChannelSchema,
  ClefDecisionSchema,
  ClefTierSchema,
  type AppConfig,
  type ClefChannel,
  type ClefDecision,
  type ClefTier,
  type Logger,
} from '@pikapi/core';
import { z } from 'zod';
import { AIGatewayError, AIGatewayResponseError, AIGatewayTimeoutError } from './errors.js';
import { SentenceStreamBuffer } from './sentence-splitter.js';
import type {
  AIProvider,
  AIProviderModels,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatStreamChunk,
  EmbedOptions,
  SystemOneAnswer,
  SystemOneRequest,
  SystemOneResponse,
  SystemOneEvaluatedResult,
} from './types.js';

export const DEFAULT_VERLOC_BASE_URL = 'http://localhost:8787/v1';
export const DEFAULT_CLEF_MODEL = 'cf/clef';
export const DEFAULT_LIVE_MODEL = 'wb/deepseek-ai/DeepSeek-V4.1-Flash-1017';
export const DEFAULT_SYNTHESIS_MODEL = 'wb/zai-org/GLM-5.3';
export const DEFAULT_EMBEDDING_MODEL = 'vl/voyage/voyage-4-large';

const DEFAULT_MAX_RETRY_DELAY_MS = 15_000;

export const FAIL_CLOSED_CLEF_DECISION: ClefDecision = {
  addressed: 'no',
  confidence: 0,
  tier: 'tier3_unknown_or_restricted',
  channel: 'silent',
};

const SystemOneAnswerWireSchema = z.union([
  z.object({
    type: z.literal('noul').optional(),
    noul: z.number().finite(),
  }),
  z.object({
    type: z.literal('choice').optional(),
    choice: z.string(),
    probabilities: z.record(z.number().finite()).optional(),
    confidence: z.number().finite().optional(),
  }),
  z.object({
    type: z.literal('score').optional(),
    score: z.number().finite(),
    probabilities: z.union([z.array(z.number().finite()), z.record(z.number().finite())]).optional(),
    confidence: z.number().finite().optional(),
    legend: z.record(z.unknown()).optional(),
  }),
]);

const SystemOneWireResponseSchema = z.object({
  model: z.string().optional(),
  answers: z.union([z.record(SystemOneAnswerWireSchema), z.array(z.string())]),
  probabilities: z.union([z.array(z.number().finite()), z.record(z.number().finite())]).optional(),
  confidence: z.number().finite().optional(),
  legend: z.record(z.unknown()).optional(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
    })
    .optional(),
});

const ChatContentPartSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
});

const ChatCompletionWireResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        index: z.number().optional(),
        message: z
          .object({
            role: z.string().optional(),
            content: z.union([z.string(), z.array(ChatContentPartSchema)]).nullable().optional(),
            reasoning_content: z.string().nullable().optional(),
            reasoning: z.string().nullable().optional(),
          })
          .optional(),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      total_tokens: z.number().optional(),
    })
    .optional(),
});

const ChatStreamWireChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullable().optional(),
          })
          .optional(),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

const EmbeddingsWireResponseSchema = z.object({
  model: z.string().optional(),
  data: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      embedding: z.array(z.number().finite()),
    }),
  ),
});

export interface VerlocClientConfig {
  baseUrl?: string;
  apiKey?: string;
  models?: Partial<AIProviderModels>;
  systemOneTimeoutMs?: number;
  chatTimeoutMs?: number;
  embeddingTimeoutMs?: number;
  embeddingBatchSize?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
}

interface ScopedFetchHandle {
  response: Response;
  controller: AbortController;
  isTimedOut: () => boolean;
  cleanup: () => void;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match?.[1] ? match[1].trim() : trimmed;
}

function parseAddressedToken(raw: string | undefined): 'yes' | 'no' | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'yes' || normalized === 'true') return 'yes';
  if (normalized === 'no' || normalized === 'false') return 'no';
  if (/^yes\b/.test(normalized)) return 'yes';
  if (/^no\b/.test(normalized)) return 'no';
  return null;
}

function parseTierToken(raw: string | undefined): ClefTier {
  if (!raw) return 'tier3_unknown_or_restricted';
  const normalized = raw.trim().toLowerCase();
  const direct = ClefTierSchema.safeParse(normalized);
  if (direct.success) {
    return direct.data;
  }
  // Fail-closed precedence: check tier3 before tier2 before tier1
  if (normalized.includes('tier3_unknown_or_restricted') || /\btier3\b/.test(normalized)) {
    return 'tier3_unknown_or_restricted';
  }
  if (normalized.includes('tier2_commitment_or_approval') || /\btier2\b/.test(normalized)) {
    return 'tier2_commitment_or_approval';
  }
  if (normalized.includes('tier1_grounded_fact') || /\btier1\b/.test(normalized)) {
    return 'tier1_grounded_fact';
  }
  return 'tier3_unknown_or_restricted';
}

function parseChannelToken(raw: string | undefined): ClefChannel {
  if (!raw) return 'silent';
  const normalized = raw.trim().toLowerCase();
  const direct = ClefChannelSchema.safeParse(normalized);
  if (direct.success) {
    return direct.data;
  }
  // Fail-closed precedence: silent checked first, word-boundary matched
  if (/\bsilent\b/.test(normalized)) return 'silent';
  if (/\bmeet_chat\b/.test(normalized)) return 'meet_chat';
  if (/\bvoice\b/.test(normalized)) return 'voice';
  return 'silent';
}

function normalizeProbabilitiesRecord(
  probabilities: number[] | Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!probabilities) return undefined;
  if (Array.isArray(probabilities)) {
    const record: Record<string, number> = {};
    for (let i = 0; i < probabilities.length; i++) {
      const val = probabilities[i];
      if (typeof val === 'number' && Number.isFinite(val)) {
        record[`q${i}`] = clamp01(val);
      }
    }
    return Object.keys(record).length > 0 ? record : undefined;
  }
  const sanitized: Record<string, number> = {};
  for (const [k, v] of Object.entries(probabilities)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      sanitized[k] = clamp01(v);
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function extractConfidence(
  res: SystemOneResponse,
  addressed: 'yes' | 'no',
  parsedConfidence?: unknown,
): number {
  if (typeof parsedConfidence === 'number' && Number.isFinite(parsedConfidence)) {
    return clamp01(parsedConfidence);
  }
  if (typeof res.confidence === 'number' && Number.isFinite(res.confidence)) {
    return clamp01(res.confidence);
  }
  if (Array.isArray(res.probabilities) && res.probabilities.length > 0) {
    const p0 = res.probabilities[0];
    if (typeof p0 === 'number' && Number.isFinite(p0)) {
      return clamp01(p0);
    }
  }
  if (res.probabilities && !Array.isArray(res.probabilities)) {
    const candidates = [
      res.probabilities[addressed],
      res.probabilities['confidence'],
      res.probabilities['addressed'],
      res.probabilities['0'],
      res.probabilities['q0'],
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        return clamp01(candidate);
      }
    }
  }
  return 0;
}

function parseSystemOneMapDecision(answers: Record<string, SystemOneAnswer>): ClefDecision {
  const addressedAnswer = answers['addressed'];
  if (!addressedAnswer) {
    throw new Error('System One response missing "addressed" answer');
  }

  let addressed: 'yes' | 'no' | null = null;
  let confidence = 0;
  const probabilities: Record<string, number> = {};

  if ('noul' in addressedAnswer && typeof addressedAnswer.noul === 'number') {
    const pYes = clamp01(addressedAnswer.noul);
    addressed = pYes >= 0.5 ? 'yes' : 'no';
    confidence = addressed === 'yes' ? pYes : 1 - pYes;
    probabilities['addressed_yes'] = pYes;
  } else if ('choice' in addressedAnswer && typeof addressedAnswer.choice === 'string') {
    addressed = parseAddressedToken(addressedAnswer.choice);
    const chosenProb = addressedAnswer.probabilities?.[addressedAnswer.choice];
    confidence = clamp01(
      typeof chosenProb === 'number'
        ? chosenProb
        : typeof addressedAnswer.confidence === 'number'
          ? addressedAnswer.confidence
          : 0,
    );
    if (addressedAnswer.probabilities) {
      for (const [k, v] of Object.entries(addressedAnswer.probabilities)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          probabilities[`addressed_${k}`] = clamp01(v);
        }
      }
    }
  }

  if (!addressed) {
    throw new Error('System One "addressed" answer could not be parsed as yes/no');
  }

  const tierAnswer = answers['tier'];
  const tier =
    tierAnswer && 'choice' in tierAnswer && typeof tierAnswer.choice === 'string'
      ? parseTierToken(tierAnswer.choice)
      : 'tier3_unknown_or_restricted';
  if (
    tierAnswer &&
    'probabilities' in tierAnswer &&
    tierAnswer.probabilities &&
    !Array.isArray(tierAnswer.probabilities)
  ) {
    for (const [k, v] of Object.entries(tierAnswer.probabilities)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        probabilities[`tier_${k}`] = clamp01(v);
      }
    }
  }

  const channelAnswer = answers['channel'];
  const parsedChannel =
    channelAnswer && 'choice' in channelAnswer && typeof channelAnswer.choice === 'string'
      ? parseChannelToken(channelAnswer.choice)
      : addressed === 'yes'
        ? 'voice'
        : 'silent';
  const channel: ClefChannel = addressed === 'no' ? 'silent' : parsedChannel;

  if (
    channelAnswer &&
    'probabilities' in channelAnswer &&
    channelAnswer.probabilities &&
    !Array.isArray(channelAnswer.probabilities)
  ) {
    for (const [k, v] of Object.entries(channelAnswer.probabilities)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        probabilities[`channel_${k}`] = clamp01(v);
      }
    }
  }

  return ClefDecisionSchema.parse({
    addressed,
    confidence,
    tier,
    channel,
    ...(Object.keys(probabilities).length > 0 ? { probabilities } : {}),
  });
}

export function parseClefDecision(res: SystemOneResponse): ClefDecision {
  // Native System One object-map response (Cloudflare Clef / TypeSafe System One)
  if (!Array.isArray(res.answers)) {
    return parseSystemOneMapDecision(res.answers);
  }

  const probabilitiesRecord = normalizeProbabilitiesRecord(res.probabilities);

  // Legacy Attempt 1: Structured JSON embedded inside answers[0]
  const jsonCandidateText = stripJsonCodeFence(res.answers[0] ?? '');
  if (jsonCandidateText.startsWith('{')) {
    try {
      const parsed = JSON.parse(jsonCandidateText) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rawAddressed =
          typeof parsed['addressed'] === 'boolean'
            ? parsed['addressed']
              ? 'yes'
              : 'no'
            : typeof parsed['addressed'] === 'string'
              ? parseAddressedToken(parsed['addressed'])
              : null;

        if (!rawAddressed) {
          throw new Error('Missing valid addressed field in Clef JSON answer');
        }

        const rawTier =
          typeof parsed['tier'] === 'string'
            ? parseTierToken(parsed['tier'])
            : 'tier3_unknown_or_restricted';
        const rawChannel: ClefChannel =
          rawAddressed === 'no'
            ? 'silent'
            : typeof parsed['channel'] === 'string'
              ? parseChannelToken(parsed['channel'])
              : 'silent';
        const confidence = extractConfidence(res, rawAddressed, parsed['confidence']);

        const decisionInput: ClefDecision = {
          addressed: rawAddressed,
          confidence,
          tier: rawTier,
          channel: rawChannel,
          ...(typeof parsed['reason'] === 'string' ? { reason: parsed['reason'] } : {}),
          ...(probabilitiesRecord ? { probabilities: probabilitiesRecord } : {}),
        };

        return ClefDecisionSchema.parse(decisionInput);
      }
    } catch {
      // Fall through to multi-question string parsing or fail-closed
    }
  }

  // Legacy Attempt 2: Multi-question string answers
  if (res.answers.length === 0) {
    throw new Error('System One response contained no answers');
  }

  const addressed = parseAddressedToken(res.answers[0]);
  if (!addressed) {
    throw new Error(`Unrecognized addressed answer from Clef: "${res.answers[0] ?? ''}"`);
  }

  const tier = parseTierToken(res.answers[1]);
  const channel: ClefChannel = addressed === 'no' ? 'silent' : parseChannelToken(res.answers[2]);
  const confidence = extractConfidence(res, addressed);

  return ClefDecisionSchema.parse({
    addressed,
    confidence,
    tier,
    channel,
    ...(probabilitiesRecord ? { probabilities: probabilitiesRecord } : {}),
  });
}

function isRetryableStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.name === 'TimeoutError')
  );
}

function parseRetryAfterMs(headers: Headers, maxDelayMs: number): number | null {
  const retryAfter = headers.get('retry-after');
  if (!retryAfter) return null;
  const trimmed = retryAfter.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000));
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    const deltaMs = parsedDateMs - Date.now();
    if (deltaMs > 0) {
      return Math.min(maxDelayMs, deltaMs);
    }
    return 0;
  }
  return null;
}

function extractMessageContent(
  rawContent: string | Array<{ type?: string; text?: string }> | null | undefined,
): string {
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (Array.isArray(rawContent)) {
    return rawContent
      .filter((part) => typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return '';
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class VerlocClient implements AIProvider {
  public readonly name = 'verloc';
  public readonly baseUrl: string;
  public readonly models: AIProviderModels;

  private readonly apiKey: string | undefined;
  private readonly systemOneTimeoutMs: number;
  private readonly chatTimeoutMs: number;
  private readonly embeddingTimeoutMs: number;
  private readonly embeddingBatchSize: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly logger: Logger | undefined;

  constructor(config: VerlocClientConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_VERLOC_BASE_URL).replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.models = {
      clef: config.models?.clef ?? DEFAULT_CLEF_MODEL,
      live: config.models?.live ?? DEFAULT_LIVE_MODEL,
      synthesis: config.models?.synthesis ?? DEFAULT_SYNTHESIS_MODEL,
      embedding: config.models?.embedding ?? DEFAULT_EMBEDDING_MODEL,
    };
    this.systemOneTimeoutMs = Math.max(1, config.systemOneTimeoutMs ?? 3000);
    this.chatTimeoutMs = Math.max(1, config.chatTimeoutMs ?? 30_000);
    this.embeddingTimeoutMs = Math.max(1, config.embeddingTimeoutMs ?? 30_000);
    this.embeddingBatchSize = Math.max(1, config.embeddingBatchSize ?? 32);
    this.maxRetries = Math.max(0, config.maxRetries ?? 3);
    this.retryBaseDelayMs = Math.max(0, config.retryBaseDelayMs ?? 200);
    this.maxRetryDelayMs = Math.max(
      this.retryBaseDelayMs,
      config.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
    );
    this.fetchImpl = config.fetch ?? globalThis.fetch;
    this.logger = config.logger;
  }

  async ask(request: SystemOneRequest): Promise<SystemOneResponse> {
    const endpoint = '/systemone';
    const timeoutMs = request.timeoutMs ?? this.systemOneTimeoutMs;
    const model = request.model ?? this.models.clef;

    // Contract: POST /v1/systemone MUST send uncompressed JSON (Content-Encoding: identity)
    // and MUST omit `stream`.
    const payload = {
      model,
      state: request.state,
      questions: request.questions,
    };

    const handle = await this.performFetchScoped(
      endpoint,
      {
        method: 'POST',
        headers: this.buildHeaders({
          'Content-Type': 'application/json',
          'Content-Encoding': 'identity',
          Accept: 'application/json',
        }),
        body: JSON.stringify(payload),
      },
      timeoutMs,
      request.signal,
    );

    try {
      const { response } = handle;
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new AIGatewayError(
          `System One request failed with HTTP ${response.status}`,
          {
            statusCode: response.status,
            responseBody: text,
            retryable: isRetryableStatus(response.status),
          },
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (err) {
        if (handle.isTimedOut()) {
          throw new AIGatewayTimeoutError(endpoint, timeoutMs, err);
        }
        throw new AIGatewayResponseError(endpoint, 'Response body is not valid JSON', err);
      }

      const parsed = SystemOneWireResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new AIGatewayResponseError(
          endpoint,
          `Response schema validation failed: ${parsed.error.message}`,
        );
      }

      return {
        model: parsed.data.model ?? model,
        answers: parsed.data.answers,
        probabilities: parsed.data.probabilities,
        confidence: parsed.data.confidence,
        legend: parsed.data.legend,
        usage: parsed.data.usage,
        raw: rawJson,
      };
    } finally {
      handle.cleanup();
    }
  }

  async evaluateClef(request: SystemOneRequest): Promise<SystemOneEvaluatedResult> {
    try {
      const raw = await this.ask(request);
      const decision = parseClefDecision(raw);
      return { decision, raw };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unknown Clef evaluation failure';
      const responseBody = err instanceof AIGatewayError ? err.responseBody : undefined;
      this.logger?.warn(
        { err: reason, ...(responseBody ? { responseBody: responseBody.slice(0, 300) } : {}) },
        'cf/clef evaluation failed closed to silent',
      );
      return {
        decision: { ...FAIL_CLOSED_CLEF_DECISION },
        raw: null,
        fallbackReason: reason,
      };
    }
  }

  async completeChat(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const endpoint = '/chat/completions';
    const timeoutMs = request.timeoutMs ?? this.chatTimeoutMs;
    const model = request.model ?? this.models.live;

    const payload: Record<string, unknown> = {
      model,
      messages: request.messages,
      stream: false,
    };
    if (request.temperature !== undefined) {
      payload['temperature'] = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      payload['max_tokens'] = request.maxTokens;
    }
    if (request.reasoningEffort !== undefined) {
      payload['reasoning_effort'] = request.reasoningEffort;
    }
    if (request.responseFormat !== undefined) {
      payload['response_format'] = request.responseFormat;
    }

    const handle = await this.fetchWithRetryScoped(
      endpoint,
      () => ({
        method: 'POST',
        headers: this.buildHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json',
        }),
        body: JSON.stringify(payload),
      }),
      timeoutMs,
      request.signal,
    );

    try {
      let rawJson: unknown;
      try {
        rawJson = await handle.response.json();
      } catch (err) {
        if (handle.isTimedOut()) {
          throw new AIGatewayTimeoutError(endpoint, timeoutMs, err);
        }
        throw new AIGatewayResponseError(endpoint, 'Response body is not valid JSON', err);
      }

      const parsed = ChatCompletionWireResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new AIGatewayResponseError(
          endpoint,
          `Response schema validation failed: ${parsed.error.message}`,
        );
      }

      const firstChoice = parsed.data.choices[0];
      const content = extractMessageContent(firstChoice?.message?.content);
      const reasoningContent =
        firstChoice?.message?.reasoning_content ??
        firstChoice?.message?.reasoning ??
        undefined;
      const finishReason = firstChoice?.finish_reason ?? null;

      if (content.trim().length === 0 && (reasoningContent || finishReason === 'length')) {
        this.logger?.warn(
          {
            model: parsed.data.model ?? model,
            finishReason,
            reasoningLength: reasoningContent?.length ?? 0,
            usage: parsed.data.usage,
          },
          'Chat completion returned empty content (reasoning tokens may have exhausted max_tokens)',
        );
      }

      return {
        id: parsed.data.id,
        model: parsed.data.model ?? model,
        content,
        ...(reasoningContent ? { reasoningContent } : {}),
        finishReason,
        usage: parsed.data.usage,
      };
    } finally {
      handle.cleanup();
    }
  }

  async *streamChat(request: ChatCompletionRequest): AsyncGenerator<ChatStreamChunk, void, undefined> {
    const endpoint = '/chat/completions';
    const timeoutMs = request.timeoutMs ?? this.chatTimeoutMs;
    const model = request.model ?? this.models.live;

    const payload: Record<string, unknown> = {
      model,
      messages: request.messages,
      stream: true,
    };
    if (request.temperature !== undefined) {
      payload['temperature'] = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      payload['max_tokens'] = request.maxTokens;
    }
    if (request.reasoningEffort !== undefined) {
      payload['reasoning_effort'] = request.reasoningEffort;
    }

    const handle = await this.fetchWithRetryScoped(
      endpoint,
      () => ({
        method: 'POST',
        headers: this.buildHeaders({
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        }),
        body: JSON.stringify(payload),
      }),
      timeoutMs,
      request.signal,
    );

    if (!handle.response.body) {
      handle.cleanup();
      throw new AIGatewayResponseError(endpoint, 'Streaming response had no readable body');
    }

    const bodyStream = handle.response.body as unknown as {
      getReader: () => {
        read: () => Promise<{ value?: Uint8Array; done: boolean }>;
        cancel?: () => Promise<void>;
        releaseLock: () => void;
      };
    };
    const reader = bodyStream.getReader();
    const decoder = new TextDecoder('utf-8');
    const sentenceBuffer = new SentenceStreamBuffer();
    let sseBuffer = '';
    let fullText = '';
    let finishReason: string | null = null;
    let doneReceived = false;
    let streamCompleted = false;

    const processLine = (
      rawLine: string,
    ): { done: boolean; events: ChatStreamChunk[] } => {
      const line = rawLine.replace(/\r$/, '').trim();
      if (!line.startsWith('data:')) {
        return { done: false, events: [] };
      }
      const dataPayload = line.slice(5).trim();
      if (dataPayload === '[DONE]') {
        return { done: true, events: [] };
      }
      if (dataPayload.length === 0) {
        return { done: false, events: [] };
      }

      const parsedLine = this.parseSseDataLine(endpoint, dataPayload);
      if (parsedLine.finishReason !== undefined && parsedLine.finishReason !== null) {
        finishReason = parsedLine.finishReason;
      }

      const events: ChatStreamChunk[] = [];
      if (parsedLine.token) {
        fullText += parsedLine.token;
        events.push({ type: 'token', token: parsedLine.token });
        const completedSentences = sentenceBuffer.push(parsedLine.token);
        for (const sentence of completedSentences) {
          events.push({ type: 'sentence', sentence });
        }
      }
      return { done: false, events };
    };

    try {
      while (!doneReceived) {
        if (handle.isTimedOut()) {
          throw new AIGatewayTimeoutError(endpoint, timeoutMs);
        }
        if (request.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        let readResult: { value?: Uint8Array; done: boolean };
        try {
          readResult = await reader.read();
        } catch (err) {
          if (handle.isTimedOut()) {
            throw new AIGatewayTimeoutError(endpoint, timeoutMs, err);
          }
          throw err;
        }

        if (readResult.done) {
          break;
        }

        if (readResult.value) {
          sseBuffer += decoder.decode(readResult.value, { stream: true });
        }

        let newlineIdx = sseBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const rawLine = sseBuffer.slice(0, newlineIdx);
          sseBuffer = sseBuffer.slice(newlineIdx + 1);
          const processed = processLine(rawLine);
          for (const evt of processed.events) {
            yield evt;
          }
          if (processed.done) {
            doneReceived = true;
            break;
          }
          newlineIdx = sseBuffer.indexOf('\n');
        }
      }

      // Flush trailing UTF-8 bytes and any remaining lines without trailing newline
      sseBuffer += decoder.decode();
      if (!doneReceived && sseBuffer.length > 0) {
        const remainingLines = sseBuffer.split(/\r\n|\n|\r/);
        for (const rawLine of remainingLines) {
          const processed = processLine(rawLine);
          for (const evt of processed.events) {
            yield evt;
          }
          if (processed.done) {
            doneReceived = true;
            break;
          }
        }
      }

      for (const sentence of sentenceBuffer.flush()) {
        yield { type: 'sentence', sentence };
      }

      streamCompleted = true;
      yield { type: 'done', fullText, finishReason };
    } finally {
      if (!streamCompleted) {
        handle.controller.abort();
        try {
          await reader.cancel?.();
        } catch {
          // Ignore cancel errors on already-closed or aborted streams
        }
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors
      }
      handle.cleanup();
    }
  }

  async embed(inputs: string[], options: EmbedOptions = {}): Promise<number[][]> {
    if (inputs.length === 0) {
      return [];
    }

    const endpoint = '/embeddings';
    const model = options.model ?? this.models.embedding;
    const batchSize = Math.max(1, options.batchSize ?? this.embeddingBatchSize);
    const timeoutMs = options.timeoutMs ?? this.embeddingTimeoutMs;

    const results: number[][] = [];

    for (let offset = 0; offset < inputs.length; offset += batchSize) {
      const batch = inputs.slice(offset, offset + batchSize);
      const handle = await this.fetchWithRetryScoped(
        endpoint,
        () => ({
          method: 'POST',
          headers: this.buildHeaders({
            'Content-Type': 'application/json',
            Accept: 'application/json',
          }),
          body: JSON.stringify({
            model,
            input: batch,
          }),
        }),
        timeoutMs,
        options.signal,
      );

      let rawJson: unknown;
      try {
        try {
          rawJson = await handle.response.json();
        } catch (err) {
          if (handle.isTimedOut()) {
            throw new AIGatewayTimeoutError(endpoint, timeoutMs, err);
          }
          throw new AIGatewayResponseError(endpoint, 'Embeddings response is not valid JSON', err);
        }
      } finally {
        handle.cleanup();
      }

      const parsed = EmbeddingsWireResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new AIGatewayResponseError(
          endpoint,
          `Embeddings schema validation failed: ${parsed.error.message}`,
        );
      }

      if (parsed.data.data.length !== batch.length) {
        throw new AIGatewayResponseError(
          endpoint,
          `Expected ${batch.length} embeddings, received ${parsed.data.data.length}`,
        );
      }

      const byIndex = new Array<number[] | undefined>(batch.length);
      for (const item of parsed.data.data) {
        if (item.index < 0 || item.index >= batch.length) {
          throw new AIGatewayResponseError(
            endpoint,
            `Embedding index ${item.index} out of bounds for batch size ${batch.length}`,
          );
        }
        if (byIndex[item.index] !== undefined) {
          throw new AIGatewayResponseError(
            endpoint,
            `Duplicate embedding index ${item.index} in gateway response`,
          );
        }
        if (item.embedding.length === 0) {
          throw new AIGatewayResponseError(
            endpoint,
            `Empty embedding vector returned for index ${item.index}`,
          );
        }
        byIndex[item.index] = item.embedding;
      }

      for (let i = 0; i < batch.length; i++) {
        const vec = byIndex[i];
        if (!vec) {
          throw new AIGatewayResponseError(
            endpoint,
            `Missing embedding for index ${i} in gateway response`,
          );
        }
        results.push(vec);
      }
    }

    return results;
  }

  private parseSseDataLine(
    endpoint: string,
    dataPayload: string,
  ): { token?: string; finishReason?: string | null } {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(dataPayload);
    } catch (err) {
      throw new AIGatewayResponseError(endpoint, `Malformed SSE JSON chunk: ${dataPayload}`, err);
    }

    if (parsedJson && typeof parsedJson === 'object' && 'error' in parsedJson) {
      const errField = (parsedJson as Record<string, unknown>)['error'];
      const errMessage =
        typeof errField === 'string'
          ? errField
          : errField && typeof errField === 'object' && 'message' in errField
            ? String((errField as Record<string, unknown>)['message'])
            : 'Gateway returned an error event over SSE';
      throw new AIGatewayError(`AI gateway ${endpoint} stream error: ${errMessage}`, {
        retryable: false,
      });
    }

    const parsed = ChatStreamWireChunkSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return {};
    }

    const choice = parsed.data.choices?.[0];
    const token = choice?.delta?.content ?? undefined;
    const finishReason = choice?.finish_reason;
    return {
      ...(token ? { token } : {}),
      ...(finishReason !== undefined ? { finishReason } : {}),
    };
  }

  private buildHeaders(extra: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private computeBackoffMs(attempt: number, retryAfterMs: number | null = null): number {
    if (retryAfterMs !== null) {
      return Math.min(this.maxRetryDelayMs, Math.max(0, retryAfterMs));
    }
    return Math.min(this.maxRetryDelayMs, this.retryBaseDelayMs * Math.pow(2, attempt));
  }

  private async fetchWithRetryScoped(
    endpoint: string,
    buildInit: () => RequestInit,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ScopedFetchHandle> {
    let attempt = 0;

    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      let handle: ScopedFetchHandle;
      try {
        handle = await this.performFetchScoped(endpoint, buildInit(), timeoutMs, signal);
      } catch (err) {
        if (signal?.aborted || (isAbortError(err) && !(err instanceof AIGatewayTimeoutError))) {
          throw err;
        }
        if (attempt >= this.maxRetries) {
          if (err instanceof AIGatewayError || err instanceof AIGatewayTimeoutError) {
            throw err;
          }
          throw new AIGatewayError(
            `AI gateway ${endpoint} request failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
            { retryable: true, cause: err },
          );
        }

        const backoffMs = this.computeBackoffMs(attempt);
        attempt++;
        this.logger?.warn(
          {
            endpoint,
            attempt,
            backoffMs,
            err: err instanceof Error ? err.message : 'Unknown error',
          },
          'Retrying verloc request after transient network/timeout error',
        );
        await sleepWithSignal(backoffMs, signal);
        continue;
      }

      if (handle.response.ok) {
        return handle;
      }

      let bodyText = '';
      try {
        bodyText = await handle.response.text().catch(() => '');
      } finally {
        handle.cleanup();
      }

      const retryable = isRetryableStatus(handle.response.status);
      if (!retryable || attempt >= this.maxRetries) {
        throw new AIGatewayError(
          `AI gateway ${endpoint} failed with HTTP ${handle.response.status}`,
          {
            statusCode: handle.response.status,
            responseBody: bodyText,
            retryable,
          },
        );
      }

      const retryAfterMs = parseRetryAfterMs(handle.response.headers, this.maxRetryDelayMs);
      const backoffMs = this.computeBackoffMs(attempt, retryAfterMs);
      attempt++;
      this.logger?.warn(
        { endpoint, status: handle.response.status, attempt, backoffMs },
        'Retrying verloc request after transient HTTP error',
      );
      await sleepWithSignal(backoffMs, signal);
    }
  }

  private async performFetchScoped(
    endpoint: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<ScopedFetchHandle> {
    if (externalSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const controller = new AbortController();
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timeoutId.unref?.();

    const onExternalAbort = () => {
      controller.abort();
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    };

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
        ...init,
        signal: controller.signal,
      });
      return {
        response,
        controller,
        isTimedOut: () => timedOut,
        cleanup,
      };
    } catch (err) {
      cleanup();
      if (timedOut) {
        throw new AIGatewayTimeoutError(endpoint, timeoutMs, err);
      }
      throw err;
    }
  }
}

export function createVerlocClientFromConfig(
  config: Pick<
    AppConfig,
    | 'VERLOC_BASE_URL'
    | 'VERLOC_API_KEY'
    | 'VERLOC_CLEF_MODEL'
    | 'VERLOC_LIVE_MODEL'
    | 'VERLOC_SYNTHESIS_MODEL'
    | 'VERLOC_EMBEDDING_MODEL'
  >,
  overrides: Omit<VerlocClientConfig, 'baseUrl' | 'apiKey' | 'models'> = {},
): VerlocClient {
  return new VerlocClient({
    ...overrides,
    baseUrl: config.VERLOC_BASE_URL,
    apiKey: config.VERLOC_API_KEY,
    models: {
      clef: config.VERLOC_CLEF_MODEL,
      live: config.VERLOC_LIVE_MODEL,
      synthesis: config.VERLOC_SYNTHESIS_MODEL,
      embedding: config.VERLOC_EMBEDDING_MODEL,
    },
  });
}

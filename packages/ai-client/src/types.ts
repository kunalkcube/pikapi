import type { ClefDecision } from '@pikapi/core';

export interface SystemOneNoulQuestion {
  type: 'noul';
  instructions: string | Record<string, unknown>;
  criteria?: {
    true?: string | null;
    false?: string | null;
  };
}

export interface SystemOneChoiceQuestion {
  type: 'choice';
  instructions: string | Record<string, unknown>;
  criteria: Record<string, string | { description: string } | null>;
}

export interface SystemOneScoreQuestion {
  type: 'score';
  instructions: string | Record<string, unknown>;
  criteria: Array<string | { description: string }>;
}

export type SystemOneQuestion =
  | SystemOneNoulQuestion
  | SystemOneChoiceQuestion
  | SystemOneScoreQuestion;

export type SystemOneQuestions = Record<string, SystemOneQuestion>;

export interface SystemOneNoulAnswer {
  type?: 'noul';
  noul: number;
}

export interface SystemOneChoiceAnswer {
  type?: 'choice';
  choice: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface SystemOneScoreAnswer {
  type?: 'score';
  score: number;
  probabilities?: number[] | Record<string, number>;
  confidence?: number;
  legend?: Record<string, unknown>;
}

export type SystemOneAnswer =
  | SystemOneNoulAnswer
  | SystemOneChoiceAnswer
  | SystemOneScoreAnswer;

export interface SystemOneRequest {
  model?: string;
  state: string | Record<string, unknown>;
  questions: SystemOneQuestions | string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SystemOneUsage {
  input_tokens?: number;
  output_tokens?: number;
}

export interface SystemOneResponse {
  model: string;
  answers: Record<string, SystemOneAnswer> | string[];
  probabilities?: number[] | Record<string, number>;
  confidence?: number;
  legend?: Record<string, unknown>;
  usage?: SystemOneUsage;
  raw: unknown;
}

export interface SystemOneEvaluatedResult {
  decision: ClefDecision;
  raw: SystemOneResponse | null;
  fallbackReason?: string;
}

export interface SystemOneClient {
  ask(request: SystemOneRequest): Promise<SystemOneResponse>;
  evaluateClef(request: SystemOneRequest): Promise<SystemOneEvaluatedResult>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionRequest {
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  responseFormat?: { type: 'json_object' | 'text' };
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ChatCompletionResponse {
  id?: string;
  model: string;
  content: string;
  reasoningContent?: string;
  finishReason?: string | null;
  usage?: ChatUsage;
}

export type ChatStreamChunk =
  | { type: 'token'; token: string }
  | { type: 'sentence'; sentence: string }
  | { type: 'done'; fullText: string; finishReason?: string | null };

export interface ChatClient {
  completeChat(request: ChatCompletionRequest): Promise<ChatCompletionResponse>;
  streamChat(request: ChatCompletionRequest): AsyncGenerator<ChatStreamChunk, void, undefined>;
}

export interface EmbedOptions {
  model?: string;
  batchSize?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EmbeddingsClient {
  embed(inputs: string[], options?: EmbedOptions): Promise<number[][]>;
}

export interface AIProviderModels {
  clef: string;
  live: string;
  synthesis: string;
  embedding: string;
}

export interface AIProvider extends SystemOneClient, ChatClient, EmbeddingsClient {
  readonly name: string;
  readonly models: AIProviderModels;
}

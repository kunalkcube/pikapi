import { PikapiError, type Logger } from '@pikapi/core';

export interface SpeechStartedEvent {
  timestampMs: number;
}

export interface InterimTranscriptEvent {
  text: string;
  speakerIndex: number | null;
  startedAtMs: number;
  confidence: number;
}

export interface TranscriptWord {
  word: string;
  speaker?: number;
  start: number;
  end: number;
}

export interface FinalUtteranceEvent {
  text: string;
  speakerIndex: number | null;
  startedAtMs: number;
  endedAtMs: number;
  confidence: number;
  words?: TranscriptWord[];
}

export interface UtteranceEndEvent {
  lastWordEndMs: number;
}

export interface STTDisconnectedEvent {
  code?: number;
  reason?: string;
  clean: boolean;
}

export interface STTReconnectingEvent {
  attempt: number;
  delayMs: number;
  reason?: string;
}

export interface STTProviderEventMap {
  speech_started: [event: SpeechStartedEvent];
  interim_transcript: [event: InterimTranscriptEvent];
  final_utterance: [event: FinalUtteranceEvent];
  utterance_end: [event: UtteranceEndEvent];
  connected: [];
  disconnected: [event: STTDisconnectedEvent];
  reconnecting: [event: STTReconnectingEvent];
  error: [error: Error];
}

export interface STTProvider {
  connect(): Promise<void>;
  sendAudio(pcm16k: Buffer): void;
  keepAlive(): void;
  close(): Promise<void>;
  on<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this;
  once<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this;
  off<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this;
}

export interface TTSSynthesizeOptions {
  signal?: AbortSignal;
  referenceId?: string;
  voiceId?: string;
  model?: string;
  sampleRate?: number;
  latency?: 'normal' | 'balanced';
  turnId?: string;
  meetingId?: string;
}

export interface TTSProvider {
  readonly name: string;
  synthesizeStream(
    textChunks: AsyncIterable<string>,
    options?: TTSSynthesizeOptions,
  ): AsyncIterable<Buffer>;
  healthCheck?(): Promise<boolean>;
}

export type VoiceMetricsEvent =
  | {
      type: 'tts_ttfa';
      provider: string;
      ttfaMs: number;
      turnId?: string;
      meetingId?: string;
      timestampMs: number;
    }
  | {
      type: 'tts_fallback';
      fromProvider: string;
      toProvider: string;
      reason: 'timeout' | 'rate_limit' | 'error';
      statusCode?: number;
      elapsedMs: number;
      errorMessage?: string;
      turnId?: string;
      meetingId?: string;
      timestampMs: number;
    }
  | {
      type: 'barge_in';
      abortLatencyMs: number;
      flushedFrames: number;
      speechDurationMs: number;
      turnId?: string;
      meetingId?: string;
      timestampMs: number;
    }
  | {
      type: 'stt_reconnect';
      provider: string;
      attempt: number;
      delayMs: number;
      reason?: string;
      meetingId?: string;
      timestampMs: number;
    }
  | {
      type: 'tts_session_cycled';
      provider: string;
      sessionAgeMs: number;
      timestampMs: number;
    };

export type VoiceMetricsCallback = (event: VoiceMetricsEvent) => void;

export interface ProviderErrorOptions extends ErrorOptions {
  provider: string;
  statusCode?: number;
  retryable: boolean;
  message: string;
}

export class TTSProviderError extends PikapiError {
  public readonly provider: string;
  public readonly statusCode?: number;
  public readonly retryable: boolean;

  constructor(options: ProviderErrorOptions) {
    super('TTS_PROVIDER_ERROR', options.message, { cause: options.cause });
    this.provider = options.provider;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
  }
}

export class STTProviderError extends PikapiError {
  public readonly provider: string;
  public readonly statusCode?: number;
  public readonly retryable: boolean;

  constructor(options: ProviderErrorOptions) {
    super('STT_PROVIDER_ERROR', options.message, { cause: options.cause });
    this.provider = options.provider;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
  }
}

export type { Logger };

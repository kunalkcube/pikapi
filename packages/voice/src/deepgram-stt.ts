import { EventEmitter } from 'node:events';
import { createLogger, type Logger } from '@pikapi/core';
import WebSocket, { type RawData } from 'ws';
import {
  STTProviderError,
  type FinalUtteranceEvent,
  type InterimTranscriptEvent,
  type STTProvider,
  type STTProviderEventMap,
  type TranscriptWord,
  type VoiceMetricsCallback,
} from './types.js';

export const DEEPGRAM_STT_DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEEPGRAM_STT_DEFAULT_MAX_BUFFERED_BYTES = 256 * 1024;

export interface DeepgramSTTAdapterOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  encoding?: string;
  sampleRate?: number;
  channels?: number;
  diarize?: boolean;
  interimResults?: boolean;
  utteranceEndMs?: number;
  endpointingMs?: number;
  vadEvents?: boolean;
  punctuate?: boolean;
  smartFormat?: boolean;
  keepAliveIntervalMs?: number;
  connectTimeoutMs?: number;
  maxBufferedBytes?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  maxReconnectAttempts?: number;
  random?: () => number;
  meetingId?: string;
  onMetrics?: VoiceMetricsCallback;
  logger?: Logger;
}

interface DeepgramWordRaw {
  word?: unknown;
  punctuated_word?: unknown;
  start?: unknown;
  end?: unknown;
  confidence?: unknown;
  speaker?: unknown;
}

interface DeepgramAlternativeRaw {
  transcript?: unknown;
  confidence?: unknown;
  words?: unknown;
}

interface DeepgramMessageRaw {
  type?: unknown;
  timestamp?: unknown;
  last_word_end?: unknown;
  start?: unknown;
  duration?: unknown;
  is_final?: unknown;
  speech_final?: unknown;
  channel?: {
    alternatives?: unknown;
  };
  description?: unknown;
  message?: unknown;
}

function rawDataToUtf8(data: RawData): string {
  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.from(data).toString('utf8');
}

function extractDominantSpeaker(words: readonly TranscriptWord[] | undefined): number | null {
  if (!words || words.length === 0) {
    return null;
  }
  const counts = new Map<number, number>();
  for (const w of words) {
    if (typeof w.speaker === 'number' && Number.isFinite(w.speaker)) {
      counts.set(w.speaker, (counts.get(w.speaker) ?? 0) + 1);
    }
  }
  if (counts.size === 0) {
    return null;
  }
  let dominant: number | null = null;
  let maxCount = -1;
  for (const [speaker, count] of counts) {
    if (count > maxCount) {
      maxCount = count;
      dominant = speaker;
    }
  }
  return dominant;
}

function parseWords(rawWords: unknown): TranscriptWord[] | undefined {
  if (!Array.isArray(rawWords)) {
    return undefined;
  }
  const words: TranscriptWord[] = [];
  for (const item of rawWords) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const w = item as DeepgramWordRaw;
    const wordText =
      typeof w.word === 'string'
        ? w.word
        : typeof w.punctuated_word === 'string'
          ? w.punctuated_word
          : '';
    const start = typeof w.start === 'number' && Number.isFinite(w.start) ? w.start : 0;
    const end = typeof w.end === 'number' && Number.isFinite(w.end) ? w.end : start;
    const parsed: TranscriptWord = {
      word: wordText,
      start,
      end,
    };
    if (typeof w.speaker === 'number' && Number.isFinite(w.speaker)) {
      parsed.speaker = w.speaker;
    }
    words.push(parsed);
  }
  return words.length > 0 ? words : undefined;
}

export class DeepgramSTTAdapter implements STTProvider {
  public readonly name = 'deepgram-stt';

  private readonly emitter = new EventEmitter();
  private readonly options: {
    apiKey: string;
    baseUrl: string;
    model: string;
    encoding: string;
    sampleRate: number;
    channels: number;
    diarize: boolean;
    interimResults: boolean;
    utteranceEndMs: number;
    endpointingMs?: number;
    vadEvents: boolean;
    punctuate: boolean;
    smartFormat: boolean;
    keepAliveIntervalMs: number;
    connectTimeoutMs: number;
    maxBufferedBytes: number;
    reconnectBaseDelayMs: number;
    reconnectMaxDelayMs: number;
    maxReconnectAttempts: number;
    random: () => number;
    meetingId?: string;
    onMetrics?: VoiceMetricsCallback;
  };
  private readonly logger: Logger;

  private ws: WebSocket | null = null;
  private socketGeneration = 0;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private activeConnectCancel: ((err?: Error) => void) | null = null;
  private lastSentAtMs = 0;
  private lastBackpressureWarnAtMs = 0;
  private droppedAudioFrames = 0;
  private closedManually = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;

  constructor(options: DeepgramSTTAdapterOptions) {
    this.options = {
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? 'wss://api.deepgram.com/v1/listen',
      model: options.model ?? 'nova-3',
      encoding: options.encoding ?? 'linear16',
      sampleRate: options.sampleRate ?? 16000,
      channels: options.channels ?? 1,
      diarize: options.diarize ?? true,
      interimResults: options.interimResults ?? true,
      utteranceEndMs: options.utteranceEndMs ?? 1000,
      endpointingMs: options.endpointingMs,
      vadEvents: options.vadEvents ?? true,
      punctuate: options.punctuate ?? true,
      smartFormat: options.smartFormat ?? true,
      keepAliveIntervalMs: options.keepAliveIntervalMs ?? 8000,
      connectTimeoutMs: options.connectTimeoutMs ?? DEEPGRAM_STT_DEFAULT_CONNECT_TIMEOUT_MS,
      maxBufferedBytes: options.maxBufferedBytes ?? DEEPGRAM_STT_DEFAULT_MAX_BUFFERED_BYTES,
      reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? 250,
      reconnectMaxDelayMs: options.reconnectMaxDelayMs ?? 15000,
      maxReconnectAttempts: options.maxReconnectAttempts ?? Number.POSITIVE_INFINITY,
      random: options.random ?? Math.random,
      meetingId: options.meetingId,
      onMetrics: options.onMetrics,
    };
    this.logger = options.logger ?? createLogger({ name: 'deepgram-stt' });
  }

  public on<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public once<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public off<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public buildUrl(): string {
    const url = new URL(this.options.baseUrl);
    url.searchParams.set('model', this.options.model);
    url.searchParams.set('encoding', this.options.encoding);
    url.searchParams.set('sample_rate', String(this.options.sampleRate));
    url.searchParams.set('channels', String(this.options.channels));
    url.searchParams.set('diarize', String(this.options.diarize));
    url.searchParams.set('interim_results', String(this.options.interimResults));
    url.searchParams.set('utterance_end_ms', String(this.options.utteranceEndMs));
    if (this.options.endpointingMs !== undefined) {
      url.searchParams.set('endpointing', String(this.options.endpointingMs));
    }
    url.searchParams.set('vad_events', String(this.options.vadEvents));
    url.searchParams.set('punctuate', String(this.options.punctuate));
    url.searchParams.set('smart_format', String(this.options.smartFormat));
    return url.toString();
  }

  public async connect(): Promise<void> {
    this.closedManually = false;
    this.clearReconnectTimer();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }
    await this.openSocket(false);
  }

  public sendAudio(pcm16k: Buffer): void {
    if (
      this.closedManually ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN ||
      pcm16k.length === 0
    ) {
      return;
    }

    if (this.options.maxBufferedBytes > 0 && this.ws.bufferedAmount > this.options.maxBufferedBytes) {
      this.droppedAudioFrames += 1;
      const now = Date.now();
      if (now - this.lastBackpressureWarnAtMs >= 5_000) {
        this.lastBackpressureWarnAtMs = now;
        this.logger.warn(
          {
            bufferedAmount: this.ws.bufferedAmount,
            maxBufferedBytes: this.options.maxBufferedBytes,
            droppedAudioFrames: this.droppedAudioFrames,
            meetingId: this.options.meetingId,
          },
          'Deepgram STT WebSocket backpressure: dropping audio frame',
        );
      }
      return;
    }

    const socket = this.ws;
    try {
      socket.send(pcm16k, (err) => {
        if (err && !this.closedManually && this.ws === socket) {
          this.emitErrorSafely(
            new STTProviderError({
              provider: this.name,
              retryable: true,
              message: err.message || 'Failed to send audio frame to Deepgram STT',
              cause: err,
            }),
          );
        }
      });
      this.lastSentAtMs = Date.now();
      if (!this.keepAliveTimer && this.options.keepAliveIntervalMs > 0) {
        this.scheduleKeepAliveTimer(this.options.keepAliveIntervalMs);
      }
    } catch (err) {
      if (!this.closedManually) {
        this.emitErrorSafely(
          new STTProviderError({
            provider: this.name,
            retryable: true,
            message: err instanceof Error ? err.message : String(err),
            cause: err,
          }),
        );
      }
    }
  }

  public keepAlive(): void {
    if (this.closedManually || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const socket = this.ws;
    try {
      socket.send(JSON.stringify({ type: 'KeepAlive' }), (err) => {
        if (err && !this.closedManually && this.ws === socket) {
          this.emitErrorSafely(
            new STTProviderError({
              provider: this.name,
              retryable: true,
              message: err.message || 'Failed to send KeepAlive to Deepgram STT',
              cause: err,
            }),
          );
        }
      });
      this.lastSentAtMs = Date.now();
    } catch (err) {
      if (!this.closedManually) {
        this.emitErrorSafely(
          new STTProviderError({
            provider: this.name,
            retryable: true,
            message: err instanceof Error ? err.message : String(err),
            cause: err,
          }),
        );
      }
    }
  }

  public async close(): Promise<void> {
    this.closedManually = true;
    this.socketGeneration += 1;
    this.clearKeepAliveTimer();
    this.clearReconnectTimer();

    if (this.activeConnectCancel) {
      const cancel = this.activeConnectCancel;
      this.activeConnectCancel = null;
      cancel(
        new STTProviderError({
          provider: this.name,
          retryable: false,
          message: 'Deepgram STT closed before connection opened',
        }),
      );
    }

    const socket = this.ws;
    this.ws = null;
    if (!socket) {
      return;
    }

    if (socket.readyState === WebSocket.CLOSED) {
      this.detachSocketListeners(socket);
      return;
    }

    if (socket.readyState === WebSocket.CONNECTING) {
      this.detachSocketListeners(socket);
      try {
        socket.terminate();
      } catch {
        // ignore
      }
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.detachSocketListeners(socket);
        resolve();
      };

      const timeout = setTimeout(() => {
        try {
          socket.terminate();
        } catch {
          // ignore
        }
        finish();
      }, 1000);
      timeout.unref?.();

      socket.once('close', () => {
        finish();
      });

      try {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'CloseStream' }), () => undefined);
        }
        socket.close(1000, 'Client closed');
      } catch {
        try {
          socket.terminate();
        } catch {
          // ignore
        }
        finish();
      }
    });
  }

  private detachSocketListeners(socket: WebSocket): void {
    socket.removeAllListeners();
    // Keep a no-op error listener so late socket errors never trigger uncaught exceptions
    socket.on('error', () => undefined);
  }

  private async openSocket(_isReconnect: boolean): Promise<void> {
    if (this.activeConnectCancel) {
      const cancel = this.activeConnectCancel;
      this.activeConnectCancel = null;
      cancel();
    }

    const generation = ++this.socketGeneration;
    const prevSocket = this.ws;
    if (prevSocket) {
      this.ws = null;
      this.detachSocketListeners(prevSocket);
      try {
        prevSocket.terminate();
      } catch {
        // ignore
      }
    }

    const url = this.buildUrl();
    const socket = new WebSocket(url, {
      headers: {
        Authorization: `Token ${this.options.apiKey}`,
      },
    });
    this.ws = socket;

    return new Promise<void>((resolve, reject) => {
      let opened = false;
      let settled = false;
      let nonRetryableFailure = false;
      let connectTimer: NodeJS.Timeout | null = null;

      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      const clearActiveCancel = () => {
        if (this.activeConnectCancel === cancelConnect) {
          this.activeConnectCancel = null;
        }
      };

      const resolveConnect = () => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        clearActiveCancel();
        resolve();
      };

      const rejectConnect = (err: Error) => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        clearActiveCancel();
        reject(err);
      };

      const cancelConnect = (err?: Error) => {
        clearConnectTimer();
        clearActiveCancel();
        if (settled) return;
        if (err) {
          rejectConnect(err);
        } else {
          resolveConnect();
        }
      };

      this.activeConnectCancel = cancelConnect;

      if (this.options.connectTimeoutMs > 0) {
        connectTimer = setTimeout(() => {
          connectTimer = null;
          if (settled || generation !== this.socketGeneration) {
            return;
          }
          const err = new STTProviderError({
            provider: this.name,
            retryable: true,
            message: `Deepgram STT WebSocket connect timed out after ${this.options.connectTimeoutMs}ms`,
          });
          this.emitErrorSafely(err);
          rejectConnect(err);
          try {
            socket.terminate();
          } catch {
            // ignore
          }
        }, this.options.connectTimeoutMs);
        connectTimer.unref?.();
      }

      socket.once('unexpected-response', (_req, res) => {
        clearConnectTimer();
        const statusCode = res.statusCode;
        res.resume();
        res.destroy();
        const retryable = statusCode === 429 || (statusCode !== undefined && statusCode >= 500);
        if (!retryable) {
          nonRetryableFailure = true;
        }
        const err = new STTProviderError({
          provider: this.name,
          statusCode,
          retryable,
          message: `Deepgram STT handshake failed with HTTP ${statusCode ?? 'unknown'}`,
        });
        if (generation === this.socketGeneration) {
          this.emitErrorSafely(err);
        }
        if (!opened) {
          rejectConnect(err);
        }
        try {
          socket.terminate();
        } catch {
          // ignore
        }
      });

      socket.once('open', () => {
        clearConnectTimer();
        if (this.closedManually || generation !== this.socketGeneration) {
          try {
            socket.close(1000, 'Closed during connect');
          } catch {
            // ignore
          }
          resolveConnect();
          return;
        }
        opened = true;
        this.hasConnectedOnce = true;
        this.reconnectAttempt = 0;
        this.lastSentAtMs = Date.now();
        this.droppedAudioFrames = 0;
        this.resetKeepAliveTimer();
        this.emitEvent('connected');
        resolveConnect();
      });

      socket.on('message', (data: RawData) => {
        if (this.closedManually || generation !== this.socketGeneration) {
          return;
        }
        this.handleMessage(data);
      });

      socket.on('error', (rawErr: Error) => {
        if (generation !== this.socketGeneration) {
          return;
        }
        const err =
          rawErr instanceof STTProviderError
            ? rawErr
            : new STTProviderError({
                provider: this.name,
                retryable: !nonRetryableFailure,
                message: rawErr.message || 'Deepgram WebSocket error',
                cause: rawErr,
              });
        this.emitErrorSafely(err);
        if (!opened) {
          rejectConnect(err);
        }
      });

      socket.once('close', (code: number, reasonBuf: Buffer) => {
        clearConnectTimer();
        const reason = reasonBuf.toString('utf8') || undefined;
        const isCurrent = generation === this.socketGeneration;
        if (this.ws === socket) {
          this.ws = null;
        }
        if (isCurrent) {
          this.clearKeepAliveTimer();
        }
        this.detachSocketListeners(socket);

        if (!opened) {
          const err = new STTProviderError({
            provider: this.name,
            retryable: !nonRetryableFailure,
            message: `Deepgram WebSocket closed before open (code=${code}${reason ? `, reason=${reason}` : ''})`,
          });
          rejectConnect(err);
        }

        if (!isCurrent) {
          return;
        }

        const clean = this.closedManually || code === 1000;
        this.emitEvent('disconnected', { code, reason, clean });

        if (!this.closedManually && this.hasConnectedOnce && !nonRetryableFailure) {
          this.scheduleReconnect(reason ?? `WebSocket closed (${code})`);
        }
      });
    });
  }

  private handleMessage(data: RawData): void {
    let parsed: DeepgramMessageRaw;
    try {
      parsed = JSON.parse(rawDataToUtf8(data)) as DeepgramMessageRaw;
    } catch (err) {
      this.logger.warn({ err }, 'Failed to parse Deepgram message JSON');
      return;
    }

    if (typeof parsed !== 'object' || parsed === null || typeof parsed.type !== 'string') {
      return;
    }

    switch (parsed.type) {
      case 'SpeechStarted': {
        const timestampMs =
          typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)
            ? Math.round(parsed.timestamp * 1000)
            : Date.now();
        this.emitEvent('speech_started', { timestampMs });
        break;
      }

      case 'Results': {
        const alternatives = Array.isArray(parsed.channel?.alternatives)
          ? (parsed.channel.alternatives as DeepgramAlternativeRaw[])
          : [];
        const alt = alternatives[0];
        if (!alt) {
          return;
        }
        const rawTranscript = typeof alt.transcript === 'string' ? alt.transcript : '';
        const text = rawTranscript.trim();
        if (text.length === 0) {
          return;
        }

        const words = parseWords(alt.words);
        const speakerIndex = extractDominantSpeaker(words);
        const confidence =
          typeof alt.confidence === 'number' && Number.isFinite(alt.confidence)
            ? alt.confidence
            : 0;

        const firstWordStart = words?.[0]?.start;
        const lastWordEnd = words?.[words.length - 1]?.end;

        const startedAtMs =
          typeof firstWordStart === 'number'
            ? Math.round(firstWordStart * 1000)
            : typeof parsed.start === 'number' && Number.isFinite(parsed.start)
              ? Math.round(parsed.start * 1000)
              : Date.now();

        const endedAtMs =
          typeof lastWordEnd === 'number'
            ? Math.round(lastWordEnd * 1000)
            : typeof parsed.start === 'number' &&
                typeof parsed.duration === 'number' &&
                Number.isFinite(parsed.start) &&
                Number.isFinite(parsed.duration)
              ? Math.round((parsed.start + parsed.duration) * 1000)
              : startedAtMs;

        const isFinal = parsed.is_final === true || parsed.speech_final === true;
        if (isFinal) {
          const finalPayload: FinalUtteranceEvent = {
            text,
            speakerIndex,
            startedAtMs,
            endedAtMs,
            confidence,
            ...(words ? { words } : {}),
          };
          this.emitEvent('final_utterance', finalPayload);
        } else {
          const interimPayload: InterimTranscriptEvent = {
            text,
            speakerIndex,
            startedAtMs,
            confidence,
          };
          this.emitEvent('interim_transcript', interimPayload);
        }
        break;
      }

      case 'UtteranceEnd': {
        const lastWordEndMs =
          typeof parsed.last_word_end === 'number' && Number.isFinite(parsed.last_word_end)
            ? Math.round(parsed.last_word_end * 1000)
            : Date.now();
        this.emitEvent('utterance_end', { lastWordEndMs });
        break;
      }

      case 'Error': {
        const msg =
          typeof parsed.description === 'string'
            ? parsed.description
            : typeof parsed.message === 'string'
              ? parsed.message
              : 'Deepgram server error';
        this.emitErrorSafely(
          new STTProviderError({
            provider: this.name,
            retryable: true,
            message: msg,
          }),
        );
        break;
      }

      default:
        break;
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.closedManually || this.reconnectTimer) {
      return;
    }
    const nextAttempt = this.reconnectAttempt + 1;
    if (nextAttempt > this.options.maxReconnectAttempts) {
      this.emitErrorSafely(
        new STTProviderError({
          provider: this.name,
          retryable: false,
          message: `Exceeded max Deepgram STT reconnect attempts (${this.options.maxReconnectAttempts})`,
        }),
      );
      return;
    }
    this.reconnectAttempt = nextAttempt;

    const expDelay = Math.min(
      this.options.reconnectMaxDelayMs,
      this.options.reconnectBaseDelayMs * 2 ** (nextAttempt - 1),
    );
    const jitterFactor = 0.75 + 0.5 * Math.min(1, Math.max(0, this.options.random()));
    const delayMs = Math.max(1, Math.round(expDelay * jitterFactor));

    this.emitEvent('reconnecting', {
      attempt: nextAttempt,
      delayMs,
      reason,
    });
    this.options.onMetrics?.({
      type: 'stt_reconnect',
      provider: this.name,
      attempt: nextAttempt,
      delayMs,
      reason,
      meetingId: this.options.meetingId,
      timestampMs: Date.now(),
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedManually) {
        return;
      }
      this.openSocket(true).catch((err: unknown) => {
        if (this.closedManually) {
          return;
        }
        if (err instanceof STTProviderError && !err.retryable) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        this.scheduleReconnect(message);
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private resetKeepAliveTimer(): void {
    this.clearKeepAliveTimer();
    if (this.options.keepAliveIntervalMs <= 0 || this.closedManually) {
      return;
    }
    this.scheduleKeepAliveTimer(this.options.keepAliveIntervalMs);
  }

  private scheduleKeepAliveTimer(delayMs: number): void {
    this.clearKeepAliveTimer();
    if (this.options.keepAliveIntervalMs <= 0 || this.closedManually) {
      return;
    }
    this.keepAliveTimer = setTimeout(() => {
      this.keepAliveTimer = null;
      if (this.closedManually || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const idleMs = Date.now() - this.lastSentAtMs;
      if (idleMs >= this.options.keepAliveIntervalMs) {
        this.keepAlive();
        this.scheduleKeepAliveTimer(this.options.keepAliveIntervalMs);
      } else {
        this.scheduleKeepAliveTimer(Math.max(1, this.options.keepAliveIntervalMs - idleMs));
      }
    }, Math.max(1, delayMs));
    this.keepAliveTimer.unref?.();
  }

  private clearKeepAliveTimer(): void {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private emitEvent<K extends keyof STTProviderEventMap>(
    event: K,
    ...args: STTProviderEventMap[K]
  ): void {
    this.emitter.emit(event, ...args);
  }

  private emitErrorSafely(error: Error): void {
    if (this.emitter.listenerCount('error') > 0) {
      this.emitter.emit('error', error);
    } else {
      this.logger.warn({ err: error }, 'Deepgram STT error (no error listener attached)');
    }
  }
}

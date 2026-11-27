import { decode, encode } from '@msgpack/msgpack';
import { createLogger, type Logger } from '@pikapi/core';
import WebSocket, { type RawData } from 'ws';
import { PCM_BYTES_PER_SAMPLE, PCM_SAMPLE_RATE, resamplePcm16 } from './pcm.js';
import {
  TTSProviderError,
  type TTSProvider,
  type TTSSynthesizeOptions,
  type VoiceMetricsCallback,
} from './types.js';

export const FISH_AUDIO_DEFAULT_WS_URL = 'wss://api.fish.audio/v1/tts/live';
export const FISH_AUDIO_DEFAULT_MODEL = 's2.1-pro';
export const FISH_AUDIO_DEFAULT_MAX_SESSION_AGE_MS = 3300 * 1000;
export const FISH_AUDIO_DEFAULT_STREAM_IDLE_TIMEOUT_MS = 15_000;

export interface FishAudioTTSAdapterOptions {
  apiKey: string;
  wsUrl?: string;
  model?: string;
  referenceId?: string;
  latency?: 'normal' | 'balanced';
  sampleRate?: number;
  upstreamSampleRate?: number;
  normalize?: boolean;
  flushBeforeStop?: boolean;
  maxSessionAgeMs?: number;
  connectTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  now?: () => number;
  onMetrics?: VoiceMetricsCallback;
  logger?: Logger;
}

interface FishAudioFrameRaw {
  event?: unknown;
  audio?: unknown;
  sample_rate?: unknown;
  status_code?: unknown;
  message?: unknown;
  reason?: unknown;
}

class AsyncPushQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T, undefined>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private ended = false;
  private failure: unknown = null;
  private hasFailure = false;

  public push(item: T): void {
    if (this.ended || this.hasFailure) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    this.items.push(item);
  }

  public end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.resolve({ value: undefined, done: true });
    }
  }

  public fail(err: unknown): void {
    if (this.ended || this.hasFailure) {
      return;
    }
    this.hasFailure = true;
    this.failure = err;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.reject(err);
    }
  }

  public async next(): Promise<IteratorResult<T, undefined>> {
    if (this.items.length > 0) {
      const item = this.items.shift()!;
      return { value: item, done: false };
    }
    if (this.hasFailure) {
      throw this.failure;
    }
    if (this.ended) {
      return { value: undefined, done: true };
    }
    return new Promise<IteratorResult<T, undefined>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  if (typeof data === 'string') {
    return Buffer.from(data, 'utf8');
  }
  return new Uint8Array(data);
}

function parseStatusCodeFromError(err: unknown): number | undefined {
  if (!(err instanceof Error)) {
    return undefined;
  }
  const match = /\b(401|402|403|404|429|500|502|503|504)\b/.exec(err.message);
  if (!match?.[1]) {
    return undefined;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isAuthOrBillingStatus(statusCode?: number): boolean {
  return statusCode === 401 || statusCode === 402 || statusCode === 403;
}

function toFishProviderError(provider: string, err: unknown): TTSProviderError {
  if (err instanceof TTSProviderError) {
    return err;
  }
  const statusCode = parseStatusCodeFromError(err);
  const message = err instanceof Error ? err.message : String(err);
  const retryable =
    !isAuthOrBillingStatus(statusCode) &&
    (statusCode === 429 ||
      (statusCode !== undefined && statusCode >= 500) ||
      statusCode === undefined);
  return new TTSProviderError({
    provider,
    statusCode,
    retryable,
    message,
    cause: err,
  });
}

export class FishAudioTTSAdapter implements TTSProvider {
  public readonly name = 'fish-audio';

  private readonly options: {
    apiKey: string;
    wsUrl: string;
    model: string;
    referenceId?: string;
    latency: 'normal' | 'balanced';
    sampleRate: number;
    upstreamSampleRate: number;
    normalize: boolean;
    flushBeforeStop: boolean;
    maxSessionAgeMs: number;
    connectTimeoutMs: number;
    streamIdleTimeoutMs: number;
    now: () => number;
    onMetrics?: VoiceMetricsCallback;
  };
  private readonly logger: Logger;

  private sessionStartedAtMs: number | null = null;
  private sessionCycleCount = 0;

  constructor(options: FishAudioTTSAdapterOptions) {
    const sampleRate = options.sampleRate ?? PCM_SAMPLE_RATE;
    this.options = {
      apiKey: options.apiKey,
      wsUrl: options.wsUrl ?? FISH_AUDIO_DEFAULT_WS_URL,
      model: options.model ?? FISH_AUDIO_DEFAULT_MODEL,
      referenceId: options.referenceId,
      latency: options.latency ?? 'balanced',
      sampleRate,
      upstreamSampleRate: options.upstreamSampleRate ?? sampleRate,
      normalize: options.normalize ?? true,
      flushBeforeStop: options.flushBeforeStop ?? false,
      maxSessionAgeMs: options.maxSessionAgeMs ?? FISH_AUDIO_DEFAULT_MAX_SESSION_AGE_MS,
      connectTimeoutMs: options.connectTimeoutMs ?? 10000,
      streamIdleTimeoutMs:
        options.streamIdleTimeoutMs ?? FISH_AUDIO_DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      now: options.now ?? Date.now,
      onMetrics: options.onMetrics,
    };
    this.logger = options.logger ?? createLogger({ name: 'fish-audio-tts' });
  }

  public getSessionAgeMs(): number | null {
    if (this.sessionStartedAtMs === null) {
      return null;
    }
    return Math.max(0, this.options.now() - this.sessionStartedAtMs);
  }

  public getSessionCycleCount(): number {
    return this.sessionCycleCount;
  }

  public isSessionExpired(): boolean {
    const age = this.getSessionAgeMs();
    return age !== null && age >= this.options.maxSessionAgeMs;
  }

  public resetSessionTracking(): void {
    this.sessionStartedAtMs = null;
  }

  public async healthCheck(): Promise<boolean> {
    return this.options.apiKey.trim().length > 0;
  }

  public async *synthesizeStream(
    textChunks: AsyncIterable<string>,
    options?: TTSSynthesizeOptions,
  ): AsyncIterable<Buffer> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return;
    }

    // Enforce clean session cycling before Fish Audio's 3600s WebSocket cap
    if (this.isSessionExpired()) {
      const ageMs = this.getSessionAgeMs() ?? this.options.maxSessionAgeMs;
      this.cycleSession(ageMs);
    }

    const model = options?.model ?? this.options.model;
    const referenceId = options?.referenceId ?? options?.voiceId ?? this.options.referenceId;
    const latency = options?.latency ?? this.options.latency;
    const targetSampleRate = options?.sampleRate ?? this.options.sampleRate;
    const requestSampleRate = this.options.upstreamSampleRate;

    const textIterator = textChunks[Symbol.asyncIterator]();
    let textExhausted = false;
    const carryState: { text: string | null } = { text: null };
    let aborted = false;
    let completedNormally = false;
    let iteratorClosed = false;

    const closeTextIterator = async () => {
      if (iteratorClosed) {
        return;
      }
      iteratorClosed = true;
      try {
        await textIterator.return?.();
      } catch {
        // ignore cleanup error
      }
    };

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.apiKey}`,
    };
    if (model) {
      headers['model'] = model;
    }

    try {
      while ((!textExhausted || carryState.text !== null) && !aborted && !signal?.aborted) {
        const ws = new WebSocket(this.options.wsUrl, { headers });
        const queue = new AsyncPushQueue<Buffer>();
        let finishReceived = false;
        let cycleRequested = false;
        let sessionAgeTimer: NodeJS.Timeout | null = null;
        let connectTimeoutTimer: NodeJS.Timeout | null = null;
        let streamIdleTimer: NodeJS.Timeout | null = null;
        let onAbortHandler: (() => void) | null = null;
        let pumpTextPromise: Promise<void> | null = null;
        let carryByte: Buffer | null = null;
        let lastIncomingRate: number | null = null;

        const clearTimers = () => {
          if (sessionAgeTimer) {
            clearTimeout(sessionAgeTimer);
            sessionAgeTimer = null;
          }
          if (connectTimeoutTimer) {
            clearTimeout(connectTimeoutTimer);
            connectTimeoutTimer = null;
          }
          if (streamIdleTimer) {
            clearTimeout(streamIdleTimer);
            streamIdleTimer = null;
          }
        };

        const closeSocketPromptly = (terminate = false) => {
          try {
            if (terminate) {
              ws.terminate();
            } else if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close(1000, 'Done');
            }
          } catch {
            // ignore close errors
          }
        };

        const armStreamIdleTimer = () => {
          if (streamIdleTimer) {
            clearTimeout(streamIdleTimer);
            streamIdleTimer = null;
          }
          if (
            this.options.streamIdleTimeoutMs <= 0 ||
            aborted ||
            finishReceived ||
            signal?.aborted
          ) {
            return;
          }
          streamIdleTimer = setTimeout(() => {
            if (aborted || finishReceived || signal?.aborted) {
              return;
            }
            closeSocketPromptly(true);
            queue.fail(
              new TTSProviderError({
                provider: this.name,
                retryable: true,
                message: `Fish Audio stream idle timed out after ${this.options.streamIdleTimeoutMs}ms`,
              }),
            );
          }, this.options.streamIdleTimeoutMs);
          streamIdleTimer.unref?.();
        };

        const safeSend = (payload: Uint8Array): boolean => {
          if (aborted || signal?.aborted || ws.readyState !== WebSocket.OPEN) {
            return false;
          }
          try {
            ws.send(payload, (err) => {
              if (err && !aborted && !finishReceived) {
                queue.fail(toFishProviderError(this.name, err));
              }
            });
            return true;
          } catch (err) {
            if (!aborted && !finishReceived) {
              queue.fail(toFishProviderError(this.name, err));
            }
            return false;
          }
        };

        const onStreamError = (err: Error) => {
          clearTimers();
          if (!aborted) {
            queue.fail(toFishProviderError(this.name, err));
          }
        };

        try {
          await new Promise<void>((resolve, reject) => {
            let settled = false;

            const detachHandshakeListeners = () => {
              ws.off('unexpected-response', onUnexpectedResponse);
              ws.off('open', onOpen);
              ws.off('error', onHandshakeError);
              ws.off('close', onHandshakeClose);
            };

            const finishReject = (err: unknown) => {
              if (settled) return;
              settled = true;
              detachHandshakeListeners();
              clearTimers();
              // Ensure an async socket error emitted during teardown never crashes the process
              ws.on('error', () => undefined);
              reject(toFishProviderError(this.name, err));
            };

            const finishResolve = (attachStreamError: boolean) => {
              if (settled) return;
              settled = true;
              if (attachStreamError) {
                ws.on('error', onStreamError);
              } else {
                ws.on('error', () => undefined);
              }
              detachHandshakeListeners();
              if (connectTimeoutTimer) {
                clearTimeout(connectTimeoutTimer);
                connectTimeoutTimer = null;
              }
              resolve();
            };

            const onUnexpectedResponse = (
              _req: unknown,
              res: { statusCode?: number; resume: () => void; destroy: () => void },
            ) => {
              const statusCode = res.statusCode ?? 500;
              res.resume();
              res.destroy();
              const retryable =
                !isAuthOrBillingStatus(statusCode) && (statusCode === 429 || statusCode >= 500);
              finishReject(
                new TTSProviderError({
                  provider: this.name,
                  statusCode,
                  retryable,
                  message: `Fish Audio WebSocket rejected with HTTP ${statusCode}`,
                }),
              );
              closeSocketPromptly(true);
            };

            const onHandshakeError = (err: Error) => {
              finishReject(err);
            };

            const onHandshakeClose = (code: number) => {
              finishReject(
                new TTSProviderError({
                  provider: this.name,
                  retryable: true,
                  message: `Fish Audio WebSocket closed before open (code=${code})`,
                }),
              );
            };

            const onOpen = () => {
              if (aborted || signal?.aborted) {
                aborted = true;
                finishResolve(false);
                closeSocketPromptly(true);
                return;
              }

              if (this.sessionStartedAtMs === null) {
                this.sessionStartedAtMs = this.options.now();
              }

              const remainingAgeMs = Math.max(
                1,
                this.options.maxSessionAgeMs - (this.options.now() - this.sessionStartedAtMs),
              );
              sessionAgeTimer = setTimeout(() => {
                if (aborted || finishReceived || cycleRequested) {
                  return;
                }
                cycleRequested = true;
                if (ws.readyState === WebSocket.OPEN) {
                  if (this.options.flushBeforeStop) {
                    safeSend(encode({ event: 'flush' }));
                  }
                  safeSend(encode({ event: 'stop' }));
                }
              }, remainingAgeMs);
              sessionAgeTimer.unref?.();

              const startPayload: Record<string, unknown> = {
                event: 'start',
                request: {
                  text: '',
                  ...(referenceId ? { reference_id: referenceId } : {}),
                  latency,
                  format: 'pcm',
                  sample_rate: requestSampleRate,
                  normalize: this.options.normalize,
                },
                ...(model ? { model } : {}),
              };
              safeSend(encode(startPayload, { ignoreUndefined: true }));
              finishResolve(true);
            };

            if (signal?.aborted) {
              aborted = true;
              finishResolve(false);
              closeSocketPromptly(true);
              return;
            }

            onAbortHandler = () => {
              aborted = true;
              clearTimers();
              queue.end();
              finishResolve(false);
              closeSocketPromptly(true);
            };
            signal?.addEventListener('abort', onAbortHandler, { once: true });

            connectTimeoutTimer = setTimeout(() => {
              finishReject(
                new TTSProviderError({
                  provider: this.name,
                  retryable: true,
                  message: `Fish Audio WebSocket connect timed out after ${this.options.connectTimeoutMs}ms`,
                }),
              );
              closeSocketPromptly(true);
            }, this.options.connectTimeoutMs);
            connectTimeoutTimer.unref?.();

            ws.once('unexpected-response', onUnexpectedResponse);
            ws.once('open', onOpen);
            ws.once('error', onHandshakeError);
            ws.once('close', onHandshakeClose);
          });

          if (aborted || signal?.aborted) {
            break;
          }

          armStreamIdleTimer();

          ws.on('message', (data: RawData) => {
            if (aborted) return;
            try {
              const decoded = decode(rawDataToUint8Array(data)) as FishAudioFrameRaw;
              if (typeof decoded !== 'object' || decoded === null) {
                return;
              }
              const event = decoded.event;
              if (event === 'audio' && decoded.audio instanceof Uint8Array) {
                armStreamIdleTimer();
                const rawBuf = Buffer.from(
                  decoded.audio.buffer,
                  decoded.audio.byteOffset,
                  decoded.audio.byteLength,
                );
                const incomingRate =
                  typeof decoded.sample_rate === 'number' && Number.isFinite(decoded.sample_rate)
                    ? decoded.sample_rate
                    : requestSampleRate;
                if (lastIncomingRate !== null && lastIncomingRate !== incomingRate) {
                  carryByte = null;
                }
                lastIncomingRate = incomingRate;

                const combined: Buffer = carryByte ? Buffer.concat([carryByte, rawBuf]) : rawBuf;
                const remainderBytes = combined.length % PCM_BYTES_PER_SAMPLE;
                const alignedLength = combined.length - remainderBytes;
                carryByte =
                  remainderBytes > 0 ? Buffer.from(combined.subarray(alignedLength)) : null;

                if (alignedLength > 0) {
                  const aligned = combined.subarray(0, alignedLength);
                  const normalized =
                    incomingRate !== targetSampleRate
                      ? resamplePcm16(aligned, incomingRate, targetSampleRate)
                      : Buffer.from(aligned);
                  if (normalized.length > 0) {
                    queue.push(normalized);
                  }
                }
              } else if (event === 'finish') {
                finishReceived = true;
                clearTimers();
                queue.end();
              } else if (event === 'error') {
                clearTimers();
                const statusCode =
                  typeof decoded.status_code === 'number' ? decoded.status_code : undefined;
                const message =
                  typeof decoded.message === 'string'
                    ? decoded.message
                    : typeof decoded.reason === 'string'
                      ? decoded.reason
                      : 'Fish Audio TTS synthesis error';
                const parsedCode = statusCode ?? parseStatusCodeFromError(new Error(message));
                const retryable =
                  !isAuthOrBillingStatus(parsedCode) &&
                  (parsedCode === 429 || (parsedCode !== undefined && parsedCode >= 500));
                queue.fail(
                  new TTSProviderError({
                    provider: this.name,
                    statusCode: parsedCode,
                    retryable,
                    message,
                  }),
                );
              }
            } catch (err) {
              queue.fail(toFishProviderError(this.name, err));
            }
          });

          ws.on('close', (code: number, reasonBuf: Buffer) => {
            clearTimers();
            if (aborted || finishReceived) {
              queue.end();
              return;
            }
            const reason = reasonBuf.toString('utf8');
            const statusCode = code === 4029 ? 429 : undefined;
            queue.fail(
              new TTSProviderError({
                provider: this.name,
                statusCode,
                retryable: true,
                message: `Fish Audio WebSocket closed unexpectedly (code=${code}${reason ? `, reason=${reason}` : ''})`,
              }),
            );
          });

          pumpTextPromise = (async () => {
            try {
              const carry = carryState.text;
              if (carry !== null && !aborted && !cycleRequested && !signal?.aborted) {
                carryState.text = null;
                if (carry.length > 0 && ws.readyState === WebSocket.OPEN) {
                  armStreamIdleTimer();
                  safeSend(encode({ event: 'text', text: carry }));
                }
              }

              while (!aborted && !cycleRequested && !signal?.aborted) {
                const nextChunk = await textIterator.next();
                if (nextChunk.done) {
                  textExhausted = true;
                  break;
                }
                if (aborted || signal?.aborted) {
                  break;
                }
                if (cycleRequested) {
                  carryState.text = nextChunk.value;
                  break;
                }
                const chunk = nextChunk.value;
                if (chunk.length > 0 && ws.readyState === WebSocket.OPEN) {
                  armStreamIdleTimer();
                  safeSend(encode({ event: 'text', text: chunk }));
                }
              }

              if (
                !aborted &&
                !cycleRequested &&
                !signal?.aborted &&
                ws.readyState === WebSocket.OPEN
              ) {
                armStreamIdleTimer();
                if (this.options.flushBeforeStop) {
                  safeSend(encode({ event: 'flush' }));
                }
                safeSend(encode({ event: 'stop' }));
              }
            } catch (err) {
              if (!aborted) {
                queue.fail(err);
              }
            }
          })();

          while (true) {
            const item = await queue.next();
            if (item.done) {
              break;
            }
            if (aborted || signal?.aborted) {
              break;
            }
            yield item.value;
          }

          if (!aborted && !signal?.aborted) {
            await pumpTextPromise;
          }

          if (
            cycleRequested &&
            (!textExhausted || carryState.text !== null) &&
            !aborted &&
            !signal?.aborted
          ) {
            const ageMs = this.getSessionAgeMs() ?? this.options.maxSessionAgeMs;
            this.cycleSession(ageMs);
          }
        } finally {
          clearTimers();
          if (onAbortHandler && signal) {
            signal.removeEventListener('abort', onAbortHandler);
          }
          const isAbortingOrEarlyExit = aborted || Boolean(signal?.aborted) || !finishReceived;
          if (!finishReceived && !aborted) {
            // Consumer exited early (e.g. break) or error occurred
            aborted = true;
            queue.end();
          }
          closeSocketPromptly(isAbortingOrEarlyExit);
          if (isAbortingOrEarlyExit) {
            // Close the upstream text iterator BEFORE awaiting pumpTextPromise so a blocked
            // textIterator.next() unblocks promptly instead of deadlocking barge-in teardown.
            void closeTextIterator();
          }
          if (pumpTextPromise) {
            if (isAbortingOrEarlyExit) {
              let bailTimer: NodeJS.Timeout | null = null;
              await Promise.race([
                pumpTextPromise.catch(() => undefined),
                new Promise<void>((resolve) => {
                  bailTimer = setTimeout(resolve, 25);
                  bailTimer.unref?.();
                }),
              ]);
              if (bailTimer) {
                clearTimeout(bailTimer);
              }
            } else {
              await pumpTextPromise.catch(() => undefined);
            }
          }
        }
      }

      completedNormally = true;
    } finally {
      if (!completedNormally || aborted || signal?.aborted) {
        aborted = true;
        await closeTextIterator();
      }
    }
  }

  private cycleSession(sessionAgeMs: number): void {
    this.sessionCycleCount += 1;
    this.sessionStartedAtMs = this.options.now();
    this.logger.info(
      { sessionAgeMs, cycleCount: this.sessionCycleCount },
      'Cycled Fish Audio TTS session before WS age limit',
    );
    this.options.onMetrics?.({
      type: 'tts_session_cycled',
      provider: this.name,
      sessionAgeMs,
      timestampMs: this.options.now(),
    });
  }
}

import { createLogger, type Logger } from '@pikapi/core';
import { PCM_BYTES_PER_SAMPLE, PCM_SAMPLE_RATE } from './pcm.js';
import { TTSProviderError, type TTSProvider, type TTSSynthesizeOptions } from './types.js';

export const DEEPGRAM_AURA_DEFAULT_BASE_URL = 'https://api.deepgram.com';
export const DEEPGRAM_AURA_DEFAULT_MODEL = 'aura-2-thalia-en';
export const DEEPGRAM_AURA_DEFAULT_RETRY_DELAY_MS = 150;
export const DEEPGRAM_AURA_DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEEPGRAM_AURA_DEFAULT_STREAM_IDLE_TIMEOUT_MS = 10_000;

export interface DeepgramAuraTTSAdapterOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  sampleRate?: number;
  maxSegmentChars?: number;
  retryDelayMs?: number;
  requestTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  fetchFn?: typeof fetch;
  logger?: Logger;
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function nextTextWithAbort(
  iterator: AsyncIterator<string>,
  signal?: AbortSignal,
): Promise<IteratorResult<string>> {
  if (signal?.aborted) {
    return { value: undefined, done: true };
  }
  const nextPromise = iterator.next();
  if (!signal) {
    return nextPromise;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<IteratorResult<string>>((resolve) => {
    onAbort = () => {
      void nextPromise.catch(() => undefined);
      resolve({ value: undefined, done: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([nextPromise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export function extractSpeakableSegments(
  buffer: string,
  maxSegmentChars: number,
  flushAll: boolean,
): { segments: string[]; remainder: string } {
  const segments: string[] = [];
  let remaining = buffer;

  while (remaining.length > 0) {
    const boundaryMatch = /([.!?]+(?:\s+|$)|\n+)/.exec(remaining);
    if (boundaryMatch && boundaryMatch.index !== undefined) {
      const endIdx = boundaryMatch.index + boundaryMatch[0].length;
      const candidate = remaining.slice(0, endIdx).trim();
      remaining = remaining.slice(endIdx);
      if (candidate.length > 0) {
        segments.push(candidate);
      }
      continue;
    }

    if (remaining.length >= maxSegmentChars) {
      const slice = remaining.slice(0, maxSegmentChars);
      const lastSpace = slice.lastIndexOf(' ');
      const splitIdx =
        lastSpace > Math.floor(maxSegmentChars * 0.4) ? lastSpace + 1 : maxSegmentChars;
      const candidate = remaining.slice(0, splitIdx).trim();
      remaining = remaining.slice(splitIdx);
      if (candidate.length > 0) {
        segments.push(candidate);
      }
      continue;
    }

    break;
  }

  if (flushAll) {
    const tail = remaining.trim();
    if (tail.length > 0) {
      segments.push(tail);
    }
    remaining = '';
  }

  return { segments, remainder: remaining };
}

export class DeepgramAuraTTSAdapter implements TTSProvider {
  public readonly name = 'deepgram-aura';

  private readonly options: {
    apiKey: string;
    baseUrl: string;
    model: string;
    sampleRate: number;
    maxSegmentChars: number;
    retryDelayMs: number;
    requestTimeoutMs: number;
    streamIdleTimeoutMs: number;
    fetchFn: typeof fetch;
  };
  private readonly logger: Logger;

  constructor(options: DeepgramAuraTTSAdapterOptions) {
    this.options = {
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? DEEPGRAM_AURA_DEFAULT_BASE_URL,
      model: options.model ?? DEEPGRAM_AURA_DEFAULT_MODEL,
      sampleRate: options.sampleRate ?? PCM_SAMPLE_RATE,
      maxSegmentChars: options.maxSegmentChars ?? 240,
      retryDelayMs: options.retryDelayMs ?? DEEPGRAM_AURA_DEFAULT_RETRY_DELAY_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? DEEPGRAM_AURA_DEFAULT_REQUEST_TIMEOUT_MS,
      streamIdleTimeoutMs:
        options.streamIdleTimeoutMs ?? DEEPGRAM_AURA_DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      fetchFn: options.fetchFn ?? globalThis.fetch,
    };
    this.logger = options.logger ?? createLogger({ name: 'deepgram-aura-tts' });
  }

  public buildSpeakUrl(model?: string, sampleRate?: number): string {
    const trimmedBase = this.options.baseUrl.replace(/\/+$/, '');
    const url = new URL(`${trimmedBase}/v1/speak`);
    url.searchParams.set('model', model ?? this.options.model);
    url.searchParams.set('encoding', 'linear16');
    url.searchParams.set('sample_rate', String(sampleRate ?? this.options.sampleRate));
    url.searchParams.set('container', 'none');
    return url.toString();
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

    const model = options?.model ?? this.options.model;
    const targetSampleRate = options?.sampleRate ?? this.options.sampleRate;
    const url = this.buildSpeakUrl(model, targetSampleRate);

    let textBuffer = '';
    const iterator = textChunks[Symbol.asyncIterator]();
    let completed = false;

    try {
      while (!signal?.aborted) {
        const next = await nextTextWithAbort(iterator, signal);
        if (signal?.aborted) {
          return;
        }
        if (next.done) {
          const { segments } = extractSpeakableSegments(
            textBuffer,
            this.options.maxSegmentChars,
            true,
          );
          textBuffer = '';
          for (const segment of segments) {
            if (signal?.aborted) {
              return;
            }
            yield* this.streamSegment(url, segment, signal);
          }
          completed = true;
          break;
        }

        textBuffer += next.value;
        const extracted = extractSpeakableSegments(textBuffer, this.options.maxSegmentChars, false);
        textBuffer = extracted.remainder;

        for (const segment of extracted.segments) {
          if (signal?.aborted) {
            return;
          }
          yield* this.streamSegment(url, segment, signal);
        }
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        return;
      }
      throw err;
    } finally {
      if (!completed || signal?.aborted) {
        try {
          await iterator.return?.();
        } catch {
          // ignore
        }
      }
    }
  }

  private async *streamSegment(
    url: string,
    text: string,
    signal?: AbortSignal,
  ): AsyncIterable<Buffer> {
    if (signal?.aborted || text.length === 0) {
      return;
    }

    let response: Response | undefined;
    let activeAbortController: AbortController | null = null;
    let activeOnCallerAbort: (() => void) | null = null;

    const cleanupAttemptAbort = () => {
      if (activeOnCallerAbort && signal) {
        signal.removeEventListener('abort', activeOnCallerAbort);
      }
      activeOnCallerAbort = null;
      activeAbortController = null;
    };

    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        cleanupAttemptAbort();

        const attemptAbort = new AbortController();
        activeAbortController = attemptAbort;
        let requestTimedOut = false;

        const onCallerAbort = () => {
          attemptAbort.abort(signal?.reason);
        };
        activeOnCallerAbort = onCallerAbort;
        signal?.addEventListener('abort', onCallerAbort, { once: true });

        let requestTimer: NodeJS.Timeout | null = null;
        if (this.options.requestTimeoutMs > 0) {
          requestTimer = setTimeout(() => {
            requestTimedOut = true;
            attemptAbort.abort(
              new Error(`Deepgram Aura request timed out after ${this.options.requestTimeoutMs}ms`),
            );
          }, this.options.requestTimeoutMs);
          requestTimer.unref?.();
        }

        try {
          response = await this.options.fetchFn(url, {
            method: 'POST',
            headers: {
              Authorization: `Token ${this.options.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ text }),
            signal: attemptAbort.signal,
          });
        } catch (err) {
          if (requestTimer) {
            clearTimeout(requestTimer);
            requestTimer = null;
          }
          if (signal?.aborted) {
            return;
          }
          if (!requestTimedOut && isAbortError(err)) {
            return;
          }
          const reasonMessage = requestTimedOut
            ? `Deepgram Aura request timed out after ${this.options.requestTimeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err);

          if (attempt === 0) {
            this.logger.warn(
              { err: reasonMessage, timedOut: requestTimedOut },
              'Deepgram Aura transient fetch error; retrying once',
            );
            await abortableDelay(this.options.retryDelayMs, signal);
            if (signal?.aborted) {
              return;
            }
            continue;
          }
          throw new TTSProviderError({
            provider: this.name,
            retryable: true,
            message: `Deepgram Aura request failed: ${reasonMessage}`,
            cause: err,
          });
        } finally {
          if (requestTimer) {
            clearTimeout(requestTimer);
            requestTimer = null;
          }
        }

        if (!response.ok) {
          let bodyText = '';
          try {
            bodyText = (await response.text()).slice(0, 500);
          } catch {
            // ignore
          }
          const statusCode = response.status;
          const isAuthOrBilling = statusCode === 401 || statusCode === 402 || statusCode === 403;
          const isServerError = statusCode >= 500;
          const retryable = !isAuthOrBilling && (statusCode === 429 || isServerError);

          if (isServerError && attempt === 0 && !signal?.aborted) {
            this.logger.warn(
              { statusCode },
              'Deepgram Aura transient 5xx HTTP response; retrying once',
            );
            await abortableDelay(this.options.retryDelayMs, signal);
            if (signal?.aborted) {
              return;
            }
            continue;
          }

          throw new TTSProviderError({
            provider: this.name,
            statusCode,
            retryable,
            message: `Deepgram Aura HTTP ${statusCode}${bodyText ? `: ${bodyText}` : ''}`,
          });
        }

        break;
      }

      if (!response) {
        return;
      }

      if (!response.body) {
        this.logger.warn('Deepgram Aura response had no body');
        return;
      }

      const bodyStream = response.body as unknown as {
        getReader: () => {
          read: () => Promise<{ done: boolean; value?: Uint8Array }>;
          cancel: () => Promise<void>;
          releaseLock?: () => void;
        };
      };
      const reader = bodyStream.getReader();
      let carryByte: Buffer | null = null;
      let streamTimedOut = false;

      const readWithIdleTimeout = async (): Promise<{ done: boolean; value?: Uint8Array }> => {
        if (this.options.streamIdleTimeoutMs <= 0) {
          return reader.read();
        }
        const readPromise = reader.read();
        let idleTimer: NodeJS.Timeout | null = null;
        try {
          return await Promise.race([
            readPromise,
            new Promise<never>((_, reject) => {
              idleTimer = setTimeout(() => {
                streamTimedOut = true;
                void readPromise.catch(() => undefined);
                activeAbortController?.abort(
                  new Error(
                    `Deepgram Aura stream idle timeout after ${this.options.streamIdleTimeoutMs}ms`,
                  ),
                );
                void reader.cancel().catch(() => undefined);
                reject(
                  new Error(
                    `Deepgram Aura stream idle timeout after ${this.options.streamIdleTimeoutMs}ms`,
                  ),
                );
              }, this.options.streamIdleTimeoutMs);
              idleTimer.unref?.();
            }),
          ]);
        } finally {
          if (idleTimer) {
            clearTimeout(idleTimer);
          }
        }
      };

      try {
        while (!signal?.aborted) {
          const result = await readWithIdleTimeout();
          if (result.done) {
            break;
          }
          const value = result.value;
          if (!value || value.byteLength === 0) {
            continue;
          }

          const chunkBuf: Buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          const combined: Buffer = carryByte ? Buffer.concat([carryByte, chunkBuf]) : chunkBuf;
          const remainderBytes: number = combined.length % PCM_BYTES_PER_SAMPLE;
          const alignedLength: number = combined.length - remainderBytes;

          carryByte = remainderBytes > 0 ? Buffer.from(combined.subarray(alignedLength)) : null;

          if (alignedLength > 0) {
            // Deepgram /v1/speak already synthesizes at the requested sample_rate;
            // emit 16-bit LE aligned PCM directly without double-resampling.
            yield Buffer.from(combined.subarray(0, alignedLength));
          }
        }
      } catch (err) {
        if (signal?.aborted) {
          return;
        }
        if (!streamTimedOut && isAbortError(err)) {
          return;
        }
        throw new TTSProviderError({
          provider: this.name,
          retryable: true,
          message: `Deepgram Aura stream error: ${err instanceof Error ? err.message : String(err)}`,
          cause: err,
        });
      } finally {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          reader.releaseLock?.();
        } catch {
          // ignore
        }
      }
    } finally {
      cleanupAttemptAbort();
    }
  }
}

import { createLogger, type Logger } from '@pikapi/core';
import {
  TTSProviderError,
  type TTSProvider,
  type TTSSynthesizeOptions,
  type VoiceMetricsCallback,
} from './types.js';

export const DEFAULT_TTFA_TIMEOUT_MS = 1500;
export const DEFAULT_AUTH_BILLING_COOLDOWN_MS = 15 * 60 * 1000;

export interface ResilientTTSRouterOptions {
  primary: TTSProvider;
  fallback: TTSProvider;
  ttfaTimeoutMs?: number;
  authBillingCooldownMs?: number;
  now?: () => number;
  onMetrics?: VoiceMetricsCallback;
  logger?: Logger;
}

class TtfaTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Primary TTS exceeded TTFA timeout of ${timeoutMs}ms`);
    this.name = 'TtfaTimeoutError';
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isPrimaryAuthOrBillingError(statusCode?: number, errorMessage?: string): boolean {
  if (statusCode !== undefined) {
    return statusCode === 401 || statusCode === 402 || statusCode === 403;
  }
  if (errorMessage && /\b(?:401|402|403)\b/.test(errorMessage)) {
    return true;
  }
  return false;
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  abortedValue: T,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return abortedValue;
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<T>((resolve) => {
    onAbort = () => {
      void promise.catch(() => undefined);
      resolve(abortedValue);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export class ResilientTTSRouter implements TTSProvider {
  public readonly name = 'resilient-tts';
  public readonly primary: TTSProvider;
  public readonly fallback: TTSProvider;

  private readonly ttfaTimeoutMs: number;
  private readonly authBillingCooldownMs: number;
  private readonly now: () => number;
  private readonly onMetrics?: VoiceMetricsCallback;
  private readonly logger: Logger;

  private primaryBypassUntilMs = 0;

  constructor(options: ResilientTTSRouterOptions) {
    this.primary = options.primary;
    this.fallback = options.fallback;
    this.ttfaTimeoutMs = options.ttfaTimeoutMs ?? DEFAULT_TTFA_TIMEOUT_MS;
    this.authBillingCooldownMs =
      options.authBillingCooldownMs ?? DEFAULT_AUTH_BILLING_COOLDOWN_MS;
    this.now = options.now ?? (() => performance.now());
    this.onMetrics = options.onMetrics;
    this.logger = options.logger ?? createLogger({ name: 'resilient-tts' });
  }

  public isPrimaryInCooldown(): boolean {
    return this.primaryBypassUntilMs > this.now();
  }

  public async healthCheck(): Promise<boolean> {
    const primaryOk = this.primary.healthCheck ? await this.primary.healthCheck() : true;
    const fallbackOk = this.fallback.healthCheck ? await this.fallback.healthCheck() : true;
    return primaryOk || fallbackOk;
  }

  public async *synthesizeStream(
    textChunks: AsyncIterable<string>,
    options?: TTSSynthesizeOptions,
  ): AsyncIterable<Buffer> {
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      return;
    }

    // Fast-path directly to fallback if primary recently returned 401/402/403 (auth/billing)
    const turnStartMs = this.now();
    if (this.primaryBypassUntilMs > turnStartMs) {
      let fallbackFirstAudio = false;
      try {
        for await (const chunk of this.fallback.synthesizeStream(textChunks, options)) {
          if (callerSignal?.aborted) {
            return;
          }
          if (chunk.length > 0) {
            if (!fallbackFirstAudio) {
              fallbackFirstAudio = true;
              this.onMetrics?.({
                type: 'tts_ttfa',
                provider: this.fallback.name,
                ttfaMs: Math.max(0, this.now() - turnStartMs),
                turnId: options?.turnId,
                meetingId: options?.meetingId,
                timestampMs: Date.now(),
              });
            }
            yield chunk;
          }
        }
      } catch (err) {
        if (callerSignal?.aborted || isAbortError(err)) {
          return;
        }
        throw err;
      }
      return;
    }

    const rawIterator = textChunks[Symbol.asyncIterator]();
    const bufferedChunks: string[] = [];
    let sourceExhausted = false;
    let sourcePullPromise: Promise<IteratorResult<string>> | null = null;
    let primaryHandedOff = false;
    let hasSourceError = false;
    let sourceError: unknown = null;

    const pullNextFromSource = async (): Promise<IteratorResult<string>> => {
      if (hasSourceError) {
        throw sourceError;
      }
      if (sourceExhausted) {
        return { value: undefined, done: true };
      }
      if (!sourcePullPromise) {
        sourcePullPromise = rawIterator.next().then(
          (res) => {
            sourcePullPromise = null;
            if (res.done) {
              sourceExhausted = true;
            } else {
              bufferedChunks.push(res.value);
            }
            return res;
          },
          (err) => {
            sourcePullPromise = null;
            hasSourceError = true;
            sourceError = err;
            throw err;
          },
        );
      }
      return sourcePullPromise;
    };

    const primaryAbort = new AbortController();
    const onCallerAbort = () => {
      primaryAbort.abort(callerSignal?.reason);
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    const primaryTextStream: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        let cursor = 0;
        return {
          async next(): Promise<IteratorResult<string>> {
            if (primaryHandedOff || primaryAbort.signal.aborted) {
              return { value: undefined, done: true };
            }
            if (cursor < bufferedChunks.length) {
              const value = bufferedChunks[cursor++]!;
              return { value, done: false };
            }
            const res = await raceWithAbort(
              pullNextFromSource(),
              primaryAbort.signal,
              { value: undefined, done: true } as IteratorResult<string>,
            );
            if (res.done || primaryHandedOff || primaryAbort.signal.aborted) {
              return { value: undefined, done: true };
            }
            if (cursor < bufferedChunks.length) {
              const value = bufferedChunks[cursor++]!;
              return { value, done: false };
            }
            return { value: res.value, done: false };
          },
          async return(): Promise<IteratorResult<string>> {
            return { value: undefined, done: true };
          },
        };
      },
    };

    const replayTextStream: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        let cursor = 0;
        return {
          async next(): Promise<IteratorResult<string>> {
            if (callerSignal?.aborted) {
              return { value: undefined, done: true };
            }
            if (cursor < bufferedChunks.length) {
              const value = bufferedChunks[cursor++]!;
              return { value, done: false };
            }
            const res = await raceWithAbort(
              pullNextFromSource(),
              callerSignal,
              { value: undefined, done: true } as IteratorResult<string>,
            );
            if (res.done || callerSignal?.aborted) {
              return { value: undefined, done: true };
            }
            if (cursor < bufferedChunks.length) {
              const value = bufferedChunks[cursor++]!;
              return { value, done: false };
            }
            return { value: res.value, done: false };
          },
          async return(): Promise<IteratorResult<string>> {
            await rawIterator.return?.();
            return { value: undefined, done: true };
          },
        };
      },
    };

    let emittedFirstAudio = false;
    let fallbackReason: {
      reason: 'timeout' | 'rate_limit' | 'error';
      statusCode?: number;
      errorMessage?: string;
    } | null = null;

    const primaryStream = this.primary.synthesizeStream(primaryTextStream, {
      ...options,
      signal: primaryAbort.signal,
    });
    const primaryIter = primaryStream[Symbol.asyncIterator]();
    let completed = false;

    const recordCooldownIfAuthOrBilling = (err: unknown): void => {
      if (this.authBillingCooldownMs <= 0) {
        return;
      }
      if (err instanceof TTSProviderError) {
        if (isPrimaryAuthOrBillingError(err.statusCode, err.message)) {
          this.primaryBypassUntilMs = this.now() + this.authBillingCooldownMs;
        }
        return;
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (isPrimaryAuthOrBillingError(undefined, errorMessage)) {
        this.primaryBypassUntilMs = this.now() + this.authBillingCooldownMs;
      }
    };

    try {
      while (!callerSignal?.aborted) {
        let nextResult: IteratorResult<Buffer>;

        if (!emittedFirstAudio) {
          const elapsed = this.now() - turnStartMs;
          const remainingMs = Math.max(0, this.ttfaTimeoutMs - elapsed);
          const pendingNext = primaryIter.next();

          let timer: NodeJS.Timeout | null = null;
          let onRaceAbort: (() => void) | null = null;
          try {
            const racePromises: Array<Promise<IteratorResult<Buffer>>> = [
              pendingNext,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  reject(new TtfaTimeoutError(this.ttfaTimeoutMs));
                }, remainingMs);
                timer.unref?.();
              }),
            ];
            if (callerSignal) {
              racePromises.push(
                new Promise<IteratorResult<Buffer>>((resolve) => {
                  onRaceAbort = () => {
                    void pendingNext.catch(() => undefined);
                    resolve({ value: undefined, done: true });
                  };
                  callerSignal.addEventListener('abort', onRaceAbort, { once: true });
                }),
              );
            }
            nextResult = await Promise.race(racePromises);
          } catch (err) {
            if (callerSignal?.aborted) {
              return;
            }
            primaryHandedOff = true;
            primaryAbort.abort(err);
            pendingNext.catch(() => undefined);
            void primaryIter.return?.().catch(() => undefined);

            // Upstream text stream failure (e.g. LLM error) is NOT a primary TTS failure;
            // rethrow immediately instead of failing over or tripping TTS cooldown.
            if (hasSourceError) {
              throw sourceError;
            }

            if (err instanceof TtfaTimeoutError) {
              fallbackReason = {
                reason: 'timeout',
                errorMessage: err.message,
              };
            } else if (err instanceof TTSProviderError) {
              fallbackReason = {
                reason: err.statusCode === 429 ? 'rate_limit' : 'error',
                statusCode: err.statusCode,
                errorMessage: err.message,
              };
              recordCooldownIfAuthOrBilling(err);
            } else {
              const errorMessage = err instanceof Error ? err.message : String(err);
              fallbackReason = {
                reason: 'error',
                errorMessage,
              };
              recordCooldownIfAuthOrBilling(err);
            }
            break;
          } finally {
            if (timer) {
              clearTimeout(timer);
            }
            if (onRaceAbort && callerSignal) {
              callerSignal.removeEventListener('abort', onRaceAbort);
            }
          }
        } else {
          try {
            nextResult = await raceWithAbort(
              primaryIter.next(),
              callerSignal,
              { value: undefined, done: true } as IteratorResult<Buffer>,
            );
          } catch (err) {
            if (callerSignal?.aborted || isAbortError(err)) {
              return;
            }
            if (hasSourceError) {
              throw sourceError;
            }
            // If primary emits 401/402/403 mid-stream, still engage cooldown for subsequent turns.
            recordCooldownIfAuthOrBilling(err);
            throw err;
          }
        }

        if (callerSignal?.aborted) {
          return;
        }

        if (nextResult.done) {
          if (hasSourceError) {
            throw sourceError;
          }
          if (
            !emittedFirstAudio &&
            !callerSignal?.aborted &&
            bufferedChunks.some((c) => c.trim().length > 0)
          ) {
            // Primary ended with zero audio frames despite non-empty text
            primaryHandedOff = true;
            fallbackReason = {
              reason: 'error',
              errorMessage: `Primary TTS (${this.primary.name}) completed without emitting audio`,
            };
          } else {
            completed = true;
          }
          break;
        }

        if (nextResult.value.length > 0) {
          if (!emittedFirstAudio) {
            emittedFirstAudio = true;
            this.onMetrics?.({
              type: 'tts_ttfa',
              provider: this.primary.name,
              ttfaMs: Math.max(0, this.now() - turnStartMs),
              turnId: options?.turnId,
              meetingId: options?.meetingId,
              timestampMs: Date.now(),
            });
          }
          yield nextResult.value;
        }
      }

      if (fallbackReason && !callerSignal?.aborted) {
        const elapsedMs = Math.max(0, this.now() - turnStartMs);
        this.logger.warn(
          {
            fromProvider: this.primary.name,
            toProvider: this.fallback.name,
            reason: fallbackReason.reason,
            statusCode: fallbackReason.statusCode,
            elapsedMs,
            turnId: options?.turnId,
            meetingId: options?.meetingId,
          },
          'TTS failover activated',
        );

        this.onMetrics?.({
          type: 'tts_fallback',
          fromProvider: this.primary.name,
          toProvider: this.fallback.name,
          reason: fallbackReason.reason,
          statusCode: fallbackReason.statusCode,
          elapsedMs,
          errorMessage: fallbackReason.errorMessage,
          turnId: options?.turnId,
          meetingId: options?.meetingId,
          timestampMs: Date.now(),
        });

        const fallbackStartMs = this.now();
        let fallbackFirstAudio = false;
        try {
          for await (const chunk of this.fallback.synthesizeStream(replayTextStream, options)) {
            if (callerSignal?.aborted) {
              return;
            }
            if (chunk.length > 0) {
              if (!fallbackFirstAudio) {
                fallbackFirstAudio = true;
                this.onMetrics?.({
                  type: 'tts_ttfa',
                  provider: this.fallback.name,
                  ttfaMs: Math.max(0, this.now() - fallbackStartMs),
                  turnId: options?.turnId,
                  meetingId: options?.meetingId,
                  timestampMs: Date.now(),
                });
              }
              yield chunk;
            }
          }
        } catch (err) {
          if (callerSignal?.aborted || isAbortError(err)) {
            return;
          }
          throw err;
        }
        completed = true;
      }
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      if (!primaryHandedOff && !completed) {
        primaryAbort.abort();
        void primaryIter.return?.().catch(() => undefined);
      }
      if (!completed || callerSignal?.aborted) {
        if (callerSignal?.aborted || sourcePullPromise !== null) {
          void rawIterator.return?.().catch(() => undefined);
        } else {
          try {
            await rawIterator.return?.();
          } catch {
            // ignore
          }
        }
      }
    }
  }
}

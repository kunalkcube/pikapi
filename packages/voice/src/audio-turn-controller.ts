import { createLogger, PikapiError, type Logger } from '@pikapi/core';
import {
  PCM_FRAME_BYTES,
  PCM_FRAME_DURATION_MS,
  PCM_SAMPLE_RATE,
  PcmFramer,
  applyLinearFadeOutPcm16,
  createFadeOutTailFrame,
  readLastSamplePcm16,
} from './pcm.js';
import type {
  InterimTranscriptEvent,
  STTProvider,
  TTSProvider,
  TTSSynthesizeOptions,
  VoiceMetricsCallback,
} from './types.js';

export const DEFAULT_BARGE_IN_THRESHOLD_MS = 350;
export const DEFAULT_MAX_QUEUED_FRAMES = 1500;

export type AudioTurnControllerState = 'idle' | 'speaking';

export interface AudioPlaybackSink {
  writeFrame(frame: Buffer): void | Promise<void>;
  flush(): void | Promise<void>;
}

export interface BargeInEvent {
  abortLatencyMs: number;
  flushedFrames: number;
  speechDurationMs: number;
  turnId?: string;
}

export interface AudioTurnControllerOptions {
  sink: AudioPlaybackSink;
  bargeInThresholdMs?: number;
  frameIntervalMs?: number;
  frameBytes?: number;
  /**
   * Number of zero-PCM silence frames to write at the end of a non-interrupted turn
   * so downstream audio pipelines (PipeWire/PulseAudio + WebRTC Opus) flush the final
   * spoken words cleanly before the meeting mic is muted. Defaults to 0.
   */
  trailingSilenceFrames?: number;
  /**
   * Short linear fade-out duration in milliseconds applied to final non-zero PCM samples
   * on clean completion and as a short ramp-to-zero tail on abrupt barge-in to eliminate
   * audible clicks/pops. Defaults to 0 (disabled) unless configured.
   */
  fadeOutMs?: number;
  /**
   * Maximum number of PCM frames buffered ahead of real-time playback before applying
   * producer backpressure. Defaults to 1500 (~30s at 20ms/frame).
   */
  maxQueuedFrames?: number;
  enableSpeechWatchdog?: boolean;
  /**
   * When true, `attachToSTT` ignores bare VAD `speech_started` events and only tracks
   * human speech / triggers barge-in once Deepgram emits an `interim_transcript` with
   * at least 3 trimmed characters. Prevents acoustic echo or brief residual VAD pulses
   * from falsely aborting bot speech.
   */
  requireTranscriptForBargeIn?: boolean;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onBargeIn?: (event: BargeInEvent) => void | Promise<void>;
  onMetrics?: VoiceMetricsCallback;
  meetingId?: string;
  logger?: Logger;
}

export interface PlayTurnResult {
  interrupted: boolean;
  framesPlayed: number;
  bargeInEvent?: BargeInEvent;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export class AudioTurnController {
  private readonly sink: AudioPlaybackSink;
  private readonly bargeInThresholdMs: number;
  private readonly frameIntervalMs: number;
  private readonly frameBytes: number;
  private readonly trailingSilenceFrames: number;
  private readonly fadeOutSamples: number;
  private readonly maxQueuedFrames: number;
  private readonly enableSpeechWatchdog: boolean;
  private readonly requireTranscriptForBargeIn: boolean;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onBargeIn?: (event: BargeInEvent) => void | Promise<void>;
  private readonly onMetrics?: VoiceMetricsCallback;
  private readonly meetingId?: string;
  private readonly logger: Logger;

  private _state: AudioTurnControllerState = 'idle';
  private readonly frameQueue: Buffer[] = [];
  private readonly framer: PcmFramer;

  private activeTurnToken = 0;
  private activeTurnAbort: AbortController | null = null;
  private activeTurnId?: string;
  private activeBargeInPromise: Promise<void> | null = null;
  private interruptedCurrentTurn = false;
  private lastBargeInEvent?: BargeInEvent;
  private framesPlayedInCurrentTurn = 0;
  private lastPlayedSample = 0;
  private consumerWakeResolve: (() => void) | null = null;
  private producerWakeResolve: (() => void) | null = null;

  private humanSpeechActive = false;
  private humanSpeechStartMs: number | null = null;
  private speechWatchdogTimer: NodeJS.Timeout | null = null;

  constructor(options: AudioTurnControllerOptions) {
    this.sink = options.sink;
    this.bargeInThresholdMs = options.bargeInThresholdMs ?? DEFAULT_BARGE_IN_THRESHOLD_MS;
    this.frameIntervalMs = options.frameIntervalMs ?? PCM_FRAME_DURATION_MS;
    this.frameBytes = options.frameBytes ?? PCM_FRAME_BYTES;
    this.trailingSilenceFrames = Math.max(0, options.trailingSilenceFrames ?? 0);
    const fadeOutMs = Math.max(0, options.fadeOutMs ?? 0);
    this.fadeOutSamples =
      fadeOutMs > 0 ? Math.max(1, Math.round((PCM_SAMPLE_RATE * fadeOutMs) / 1000)) : 0;
    this.maxQueuedFrames = Math.max(1, options.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES);
    this.enableSpeechWatchdog = options.enableSpeechWatchdog ?? true;
    this.requireTranscriptForBargeIn = options.requireTranscriptForBargeIn ?? false;
    this.now = options.now ?? (() => performance.now());
    this.sleepFn = options.sleep ?? defaultAbortableSleep;
    this.onBargeIn = options.onBargeIn;
    this.onMetrics = options.onMetrics;
    this.meetingId = options.meetingId;
    this.logger = options.logger ?? createLogger({ name: 'audio-turn-controller' });
    this.framer = new PcmFramer(this.frameBytes);
  }

  public get state(): AudioTurnControllerState {
    return this._state;
  }

  public get queuedFrames(): number {
    return this.frameQueue.length;
  }

  public get isHumanSpeechActive(): boolean {
    return this.humanSpeechActive;
  }

  /**
   * Wires an STTProvider's VAD/transcript events directly into this controller's barge-in monitor.
   * Returns an unsubscribe function.
   */
  public attachToSTT(stt: STTProvider): () => void {
    const onSpeechStarted = () => {
      if (this.requireTranscriptForBargeIn) {
        return;
      }
      this.notifyHumanSpeechStart(this.now());
    };
    const onInterim = (event: InterimTranscriptEvent) => {
      if (this.requireTranscriptForBargeIn && event.text.trim().length < 3) {
        return;
      }
      this.notifyHumanSpeechActivity(this.now());
    };
    const onUtteranceEnd = () => {
      this.notifyHumanSpeechEnd(this.now());
    };
    const onFinalUtterance = () => {
      if (this._state !== 'speaking') {
        this.notifyHumanSpeechEnd(this.now());
      }
    };

    stt.on('speech_started', onSpeechStarted);
    stt.on('interim_transcript', onInterim);
    stt.on('utterance_end', onUtteranceEnd);
    stt.on('final_utterance', onFinalUtterance);

    return () => {
      stt.off('speech_started', onSpeechStarted);
      stt.off('interim_transcript', onInterim);
      stt.off('utterance_end', onUtteranceEnd);
      stt.off('final_utterance', onFinalUtterance);
    };
  }

  public notifyHumanSpeechStart(nowMs = this.now()): void {
    if (!this.humanSpeechActive) {
      this.humanSpeechActive = true;
      this.humanSpeechStartMs = nowMs;
    }
    this.scheduleSpeechWatchdog();
  }

  public notifyHumanSpeechActivity(nowMs = this.now()): void {
    if (!this.humanSpeechActive || this.humanSpeechStartMs === null) {
      this.notifyHumanSpeechStart(nowMs);
      return;
    }

    if (
      this._state === 'speaking' &&
      !this.interruptedCurrentTurn &&
      this.framesPlayedInCurrentTurn > 0
    ) {
      const speechDurationMs = Math.max(0, nowMs - this.humanSpeechStartMs);
      if (speechDurationMs > this.bargeInThresholdMs) {
        void this.triggerBargeIn(speechDurationMs);
      }
    }
  }

  public notifyHumanSpeechEnd(nowMs = this.now()): void {
    if (
      this._state === 'speaking' &&
      !this.interruptedCurrentTurn &&
      this.framesPlayedInCurrentTurn > 0 &&
      this.humanSpeechActive &&
      this.humanSpeechStartMs !== null
    ) {
      const speechDurationMs = Math.max(0, nowMs - this.humanSpeechStartMs);
      if (speechDurationMs > this.bargeInThresholdMs) {
        void this.triggerBargeIn(speechDurationMs);
      }
    }
    this.humanSpeechActive = false;
    this.humanSpeechStartMs = null;
    this.clearSpeechWatchdog();
  }

  public interrupt(reason = 'manual_interrupt'): void {
    if (this._state !== 'speaking' || this.interruptedCurrentTurn) {
      return;
    }
    const speechDurationMs =
      this.humanSpeechActive && this.humanSpeechStartMs !== null
        ? Math.max(0, this.now() - this.humanSpeechStartMs)
        : 0;
    this.logger.info({ reason }, 'Interrupting active audio turn');
    void this.triggerBargeIn(speechDurationMs);
  }

  public async playTurn(
    ttsProvider: TTSProvider,
    textChunks: AsyncIterable<string>,
    options?: TTSSynthesizeOptions,
  ): Promise<PlayTurnResult> {
    if (this._state === 'speaking') {
      throw new PikapiError(
        'AUDIO_TURN_ACTIVE',
        'AudioTurnController is already speaking; interrupt or await current turn first',
      );
    }

    const turnAbort = new AbortController();
    const callerSignal = options?.signal;
    const onCallerAbort = () => {
      turnAbort.abort(callerSignal?.reason);
      this.wakeConsumer();
      this.wakeProducer();
    };
    if (callerSignal?.aborted) {
      return { interrupted: true, framesPlayed: 0 };
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const audioStream = ttsProvider.synthesizeStream(textChunks, {
        ...options,
        signal: turnAbort.signal,
      });
      return await this.playPcmStreamInternal(audioStream, turnAbort, options?.turnId);
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  public async playPcmStream(
    pcmStream: AsyncIterable<Buffer>,
    options?: { signal?: AbortSignal; turnId?: string },
  ): Promise<PlayTurnResult> {
    if (this._state === 'speaking') {
      throw new PikapiError(
        'AUDIO_TURN_ACTIVE',
        'AudioTurnController is already speaking; interrupt or await current turn first',
      );
    }

    const turnAbort = new AbortController();
    const callerSignal = options?.signal;
    const onCallerAbort = () => {
      turnAbort.abort(callerSignal?.reason);
      this.wakeConsumer();
      this.wakeProducer();
    };
    if (callerSignal?.aborted) {
      return { interrupted: true, framesPlayed: 0 };
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      return await this.playPcmStreamInternal(pcmStream, turnAbort, options?.turnId);
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private async playPcmStreamInternal(
    pcmStream: AsyncIterable<Buffer>,
    turnAbort: AbortController,
    turnId?: string,
  ): Promise<PlayTurnResult> {
    const turnToken = ++this.activeTurnToken;
    this._state = 'speaking';
    this.activeTurnAbort = turnAbort;
    this.activeTurnId = turnId;
    this.activeBargeInPromise = null;
    this.interruptedCurrentTurn = false;
    this.lastBargeInEvent = undefined;
    this.framesPlayedInCurrentTurn = 0;
    this.lastPlayedSample = 0;
    this.frameQueue.length = 0;
    this.framer.reset();

    // Clear stale VAD state left over from the triggering utterance before this turn begins.
    // Barge-in only applies to human speech occurring while the bot is actually playing audio.
    this.humanSpeechActive = false;
    this.humanSpeechStartMs = null;
    this.clearSpeechWatchdog();

    let producerDone = false;
    const producerState: { error: Error | null } = { error: null };
    let framesPlayed = 0;

    const producerPromise = (async () => {
      try {
        for await (const chunk of pcmStream) {
          if (turnAbort.signal.aborted) {
            break;
          }
          if (chunk.length === 0) {
            continue;
          }
          const frames = this.framer.push(chunk);
          if (frames.length > 0 && !turnAbort.signal.aborted) {
            for (const frame of frames) {
              while (
                this.frameQueue.length >= this.maxQueuedFrames &&
                !turnAbort.signal.aborted
              ) {
                await this.waitForProducerSlot();
              }
              if (turnAbort.signal.aborted) {
                break;
              }
              this.frameQueue.push(frame);
            }
            this.wakeConsumer();
          }
        }

        if (!turnAbort.signal.aborted) {
          const finalFrame = this.framer.flush(true);
          if (finalFrame) {
            this.frameQueue.push(finalFrame);
          }
        }
      } catch (err) {
        if (!turnAbort.signal.aborted) {
          producerState.error = err instanceof Error ? err : new Error(String(err));
          turnAbort.abort(producerState.error);
        }
      } finally {
        producerDone = true;
        this.wakeConsumer();
      }
    })();

    const useDriftCorrectedPacing =
      this.frameIntervalMs > 0 && this.sleepFn === defaultAbortableSleep;
    let nextFrameTargetPerfMs: number | null = null;

    const paceNextFrame = async (): Promise<void> => {
      if (this.frameIntervalMs <= 0 || turnAbort.signal.aborted) {
        return;
      }
      if (!useDriftCorrectedPacing) {
        await this.sleepFn(this.frameIntervalMs, turnAbort.signal);
        return;
      }
      const nowPerf = performance.now();
      if (nextFrameTargetPerfMs === null) {
        nextFrameTargetPerfMs = nowPerf + this.frameIntervalMs;
      } else {
        nextFrameTargetPerfMs += this.frameIntervalMs;
        if (nowPerf - nextFrameTargetPerfMs > this.frameIntervalMs * 4) {
          nextFrameTargetPerfMs = nowPerf;
        }
      }
      const delayMs = Math.max(0, nextFrameTargetPerfMs - nowPerf);
      if (delayMs > 0) {
        await this.sleepFn(delayMs, turnAbort.signal);
      }
    };

    try {
      while (!turnAbort.signal.aborted) {
        const nextFrame = this.frameQueue.shift();
        if (nextFrame) {
          if (this.frameQueue.length < this.maxQueuedFrames) {
            this.wakeProducer();
          }
          if (useDriftCorrectedPacing && nextFrameTargetPerfMs === null) {
            nextFrameTargetPerfMs = performance.now();
          }
          const isConfirmedFinalFrame = producerDone && this.frameQueue.length === 0;
          const frameToWrite =
            isConfirmedFinalFrame && this.fadeOutSamples > 0
              ? applyLinearFadeOutPcm16(nextFrame, this.fadeOutSamples)
              : nextFrame;

          await this.sink.writeFrame(frameToWrite);
          this.lastPlayedSample = readLastSamplePcm16(frameToWrite);
          framesPlayed += 1;
          this.framesPlayedInCurrentTurn = framesPlayed;
          if (framesPlayed === 1 && this.humanSpeechActive) {
            this.humanSpeechStartMs = this.now();
            this.scheduleSpeechWatchdog();
          }
          await paceNextFrame();
          continue;
        }

        if (producerDone) {
          break;
        }

        nextFrameTargetPerfMs = null;
        await this.waitForProducer(turnAbort.signal);
      }

      await producerPromise;

      await this.waitForActiveBargeIn();

      if (producerState.error !== null && !this.interruptedCurrentTurn) {
        throw producerState.error;
      }

      // If the final PCM frame was written before producerDone became true, apply a short
      // ramp-to-zero tail before silence so sentence endings never produce DC step clicks/pops.
      if (
        !this.interruptedCurrentTurn &&
        !turnAbort.signal.aborted &&
        framesPlayed > 0 &&
        this.fadeOutSamples > 0 &&
        this.lastPlayedSample !== 0
      ) {
        const tailRampFrame = createFadeOutTailFrame(
          this.lastPlayedSample,
          this.fadeOutSamples,
          this.frameBytes,
        );
        await this.sink.writeFrame(tailRampFrame);
        this.lastPlayedSample = 0;
        await paceNextFrame();
      }

      // Write trailing silence frames on clean completion so PipeWire + WebRTC Opus
      // flush every last spoken syllable before the caller mutes the Meet microphone.
      if (
        !this.interruptedCurrentTurn &&
        !turnAbort.signal.aborted &&
        framesPlayed > 0 &&
        this.trailingSilenceFrames > 0
      ) {
        const silenceFrame = Buffer.alloc(this.frameBytes);
        for (let i = 0; i < this.trailingSilenceFrames && !turnAbort.signal.aborted; i += 1) {
          await this.sink.writeFrame(silenceFrame);
          this.lastPlayedSample = 0;
          await paceNextFrame();
        }
      }

      await this.waitForActiveBargeIn();

      return {
        interrupted: this.interruptedCurrentTurn || turnAbort.signal.aborted,
        framesPlayed,
        ...(this.lastBargeInEvent ? { bargeInEvent: this.lastBargeInEvent } : {}),
      };
    } catch (err) {
      if (!turnAbort.signal.aborted) {
        turnAbort.abort(err);
      }
      this.wakeProducer();
      await producerPromise.catch(() => undefined);
      await this.waitForActiveBargeIn();
      throw err;
    } finally {
      if (!producerDone && !turnAbort.signal.aborted) {
        turnAbort.abort();
      }
      if (this.activeTurnToken === turnToken) {
        this.clearSpeechWatchdog();
        this._state = 'idle';
        this.framesPlayedInCurrentTurn = 0;
        this.lastPlayedSample = 0;
        this.activeTurnAbort = null;
        this.activeTurnId = undefined;
        this.activeBargeInPromise = null;
        this.frameQueue.length = 0;
        this.framer.reset();
        this.wakeConsumer();
        this.wakeProducer();
      }
    }
  }

  private triggerBargeIn(speechDurationMs: number): Promise<void> {
    if (this._state !== 'speaking' || this.interruptedCurrentTurn) {
      return this.activeBargeInPromise ?? Promise.resolve();
    }

    const startPerf = performance.now();
    this.interruptedCurrentTurn = true;
    this.clearSpeechWatchdog();

    const flushedFrames = this.frameQueue.length;
    const sampleBeforeAbort = this.lastPlayedSample;
    this.lastPlayedSample = 0;
    this.frameQueue.length = 0;
    this.framer.reset();

    const turnId = this.activeTurnId;
    const abortCtrl = this.activeTurnAbort;
    this.activeTurnAbort = null;
    abortCtrl?.abort();
    this.wakeConsumer();
    this.wakeProducer();

    const bargeInOp = (async () => {
      try {
        await Promise.resolve(this.sink.flush());
        if (this.fadeOutSamples > 0 && sampleBeforeAbort !== 0) {
          const rampFrame = createFadeOutTailFrame(
            sampleBeforeAbort,
            this.fadeOutSamples,
            this.frameBytes,
          );
          await Promise.resolve(this.sink.writeFrame(rampFrame));
        }
      } catch (err) {
        this.logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            turnId,
            meetingId: this.meetingId,
          },
          'Audio sink flush/fade-out failed during barge-in',
        );
      }

      const abortLatencyMs = Math.max(0, performance.now() - startPerf);
      const event: BargeInEvent = {
        abortLatencyMs,
        flushedFrames,
        speechDurationMs,
        ...(turnId !== undefined ? { turnId } : {}),
      };
      this.lastBargeInEvent = event;

      this.logger.info(
        {
          abortLatencyMs,
          flushedFrames,
          speechDurationMs,
          turnId,
          meetingId: this.meetingId,
        },
        'Barge-in triggered: aborted TTS and flushed playback queue',
      );

      this.onMetrics?.({
        type: 'barge_in',
        abortLatencyMs,
        flushedFrames,
        speechDurationMs,
        turnId,
        meetingId: this.meetingId,
        timestampMs: Date.now(),
      });

      if (this.onBargeIn) {
        try {
          await Promise.resolve(this.onBargeIn(event));
        } catch (err) {
          this.logger.warn(
            {
              err: err instanceof Error ? err.message : String(err),
              turnId,
              meetingId: this.meetingId,
            },
            'onBargeIn callback failed',
          );
        }
      }
    })();

    this.activeBargeInPromise = bargeInOp;
    return bargeInOp;
  }

  private scheduleSpeechWatchdog(): void {
    this.clearSpeechWatchdog();
    if (
      !this.enableSpeechWatchdog ||
      this._state !== 'speaking' ||
      this.interruptedCurrentTurn ||
      this.framesPlayedInCurrentTurn <= 0 ||
      !this.humanSpeechActive
    ) {
      return;
    }
    const startMs = this.humanSpeechStartMs;
    if (startMs === null) {
      return;
    }
    const delayMs = this.bargeInThresholdMs + 5;
    this.speechWatchdogTimer = setTimeout(() => {
      this.speechWatchdogTimer = null;
      if (
        this._state === 'speaking' &&
        !this.interruptedCurrentTurn &&
        this.humanSpeechActive &&
        this.humanSpeechStartMs !== null
      ) {
        const durationMs = Math.max(
          this.bargeInThresholdMs + 1,
          this.now() - this.humanSpeechStartMs,
        );
        void this.triggerBargeIn(durationMs);
      }
    }, delayMs);
    this.speechWatchdogTimer.unref?.();
  }

  private clearSpeechWatchdog(): void {
    if (this.speechWatchdogTimer) {
      clearTimeout(this.speechWatchdogTimer);
      this.speechWatchdogTimer = null;
    }
  }

  private waitForProducer(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.consumerWakeResolve = resolve;
    });
  }

  private wakeConsumer(): void {
    const resolve = this.consumerWakeResolve;
    if (resolve) {
      this.consumerWakeResolve = null;
      resolve();
    }
  }

  private waitForProducerSlot(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.producerWakeResolve = resolve;
    });
  }

  private async waitForActiveBargeIn(): Promise<void> {
    const pending: Promise<void> | null = this.activeBargeInPromise;
    if (pending) {
      await pending.catch(() => undefined);
    }
  }

  private wakeProducer(): void {
    const resolve = this.producerWakeResolve;
    if (resolve) {
      this.producerWakeResolve = null;
      resolve();
    }
  }
}

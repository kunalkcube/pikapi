import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  AudioTurnController,
  type AudioPlaybackSink,
  type BargeInEvent,
} from '../src/audio-turn-controller.js';
import { PCM_FRAME_BYTES } from '../src/pcm.js';
import type {
  STTProvider,
  STTProviderEventMap,
  TTSProvider,
  TTSSynthesizeOptions,
  VoiceMetricsEvent,
} from '../src/types.js';

class MockAudioSink implements AudioPlaybackSink {
  public readonly frames: Buffer[] = [];
  public flushCount = 0;

  public writeFrame(frame: Buffer): void {
    this.frames.push(frame);
  }

  public flush(): void {
    this.flushCount += 1;
  }
}

class MockSTT extends EventEmitter implements STTProvider {
  public async connect(): Promise<void> {}
  public sendAudio(_pcm16k: Buffer): void {}
  public keepAlive(): void {}
  public async close(): Promise<void> {}

  public override on<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  public override once<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  public override off<K extends keyof STTProviderEventMap>(
    event: K,
    listener: (...args: STTProviderEventMap[K]) => void,
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }
}

describe('AudioTurnController', () => {
  it('chunks TTS output into fixed 640-byte 20ms frames and zero-pads the final frame', async () => {
    const sink = new MockAudioSink();
    const controller = new AudioTurnController({
      sink,
      frameIntervalMs: 0,
      enableSpeechWatchdog: false,
    });

    const tts: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(): AsyncIterable<Buffer> {
        yield Buffer.alloc(1000, 0x33); // 1000 + 300 = 1300 bytes -> 640, 640, 640 (20 bytes + 620 zeros)
        yield Buffer.alloc(300, 0x44);
      },
    };

    const result = await controller.playTurn(
      tts,
      (async function* () {
        yield 'Hi';
      })(),
    );

    expect(result.interrupted).toBe(false);
    expect(result.framesPlayed).toBe(3);
    expect(controller.state).toBe('idle');
    expect(sink.frames).toHaveLength(3);
    for (const f of sink.frames) {
      expect(f.length).toBe(PCM_FRAME_BYTES);
    }
    expect(sink.frames[2]!.subarray(0, 20).every((b) => b === 0x44)).toBe(true);
    expect(sink.frames[2]!.subarray(20).every((b) => b === 0)).toBe(true);
  });

  it('does NOT trigger barge-in on brief human speech/noise under 350ms', async () => {
    const sink = new MockAudioSink();
    const bargeInEvents: BargeInEvent[] = [];

    const controller = new AudioTurnController({
      sink,
      bargeInThresholdMs: 350,
      frameIntervalMs: 5,
      enableSpeechWatchdog: false,
      onBargeIn: (e) => {
        bargeInEvents.push(e);
      },
    });

    let aborted = false;
    const tts: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(_text, opts): AsyncIterable<Buffer> {
        opts?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        for (let i = 0; i < 4; i++) {
          if (opts?.signal?.aborted) return;
          yield Buffer.alloc(640, i + 1);
          await new Promise((r) => setTimeout(r, 5));
        }
      },
    };

    const turnPromise = controller.playTurn(
      tts,
      (async function* () {
        yield 'Test.';
      })(),
    );

    // Simulate brief 280ms speech burst while speaking
    await new Promise((r) => setTimeout(r, 5));
    controller.notifyHumanSpeechStart(1000);
    controller.notifyHumanSpeechActivity(1200);
    controller.notifyHumanSpeechEnd(1280);

    const result = await turnPromise;
    expect(aborted).toBe(false);
    expect(result.interrupted).toBe(false);
    expect(result.framesPlayed).toBe(4);
    expect(bargeInEvents).toHaveLength(0);
    expect(sink.flushCount).toBe(0);
  });

  it('immediately aborts TTS, flushes queued PCM frames, fires onBargeIn, and completes within <50ms when human speech exceeds 350ms', async () => {
    const sink = new MockAudioSink();
    const bargeInEvents: BargeInEvent[] = [];
    const metrics: VoiceMetricsEvent[] = [];

    const controller = new AudioTurnController({
      sink,
      bargeInThresholdMs: 350,
      frameIntervalMs: 20,
      enableSpeechWatchdog: false,
      meetingId: 'mtg-barge',
      onBargeIn: (e) => {
        bargeInEvents.push(e);
      },
      onMetrics: (m) => metrics.push(m),
    });

    let ttsAborted = false;
    let abortObservedAtMs = 0;

    const tts: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(_text, opts?: TTSSynthesizeOptions): AsyncIterable<Buffer> {
        opts?.signal?.addEventListener('abort', () => {
          ttsAborted = true;
          abortObservedAtMs = performance.now();
        });
        // Emit 10 frames (6400 bytes) immediately so queue has buffered frames waiting to play
        yield Buffer.alloc(640 * 10, 0x77);
        // Stay open waiting for abort
        await new Promise<void>((resolve) => {
          if (opts?.signal?.aborted) {
            resolve();
            return;
          }
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };

    const turnPromise = controller.playTurn(
      tts,
      (async function* () {
        yield 'Long agent response.';
      })(),
      { turnId: 'turn-barge-1' },
    );

    // Wait until at least 1 frame was written and remaining frames are queued
    await new Promise((r) => setTimeout(r, 15));
    expect(controller.state).toBe('speaking');
    expect(controller.queuedFrames).toBeGreaterThan(0);

    const triggerStartPerf = performance.now();
    controller.notifyHumanSpeechStart(5000);
    controller.notifyHumanSpeechActivity(5200); // 200ms - not yet
    expect(controller.state).toBe('speaking');
    expect(ttsAborted).toBe(false);

    controller.notifyHumanSpeechActivity(5380); // 380ms > 350ms -> BARGE-IN!

    const result = await turnPromise;
    const totalElapsedMs = performance.now() - triggerStartPerf;

    expect(ttsAborted).toBe(true);
    expect(abortObservedAtMs - triggerStartPerf).toBeLessThan(50);
    expect(totalElapsedMs).toBeLessThan(50);
    expect(controller.state).toBe('idle');
    expect(controller.queuedFrames).toBe(0);
    expect(sink.flushCount).toBe(1);
    expect(result.interrupted).toBe(true);
    expect(result.framesPlayed).toBeLessThan(10);

    expect(bargeInEvents).toHaveLength(1);
    expect(bargeInEvents[0]!.abortLatencyMs).toBeLessThan(50);
    expect(bargeInEvents[0]!.flushedFrames).toBeGreaterThan(0);
    expect(bargeInEvents[0]!.speechDurationMs).toBe(380);
    expect(bargeInEvents[0]!.turnId).toBe('turn-barge-1');

    const metric = metrics.find((m) => m.type === 'barge_in');
    expect(metric).toMatchObject({
      type: 'barge_in',
      meetingId: 'mtg-barge',
      turnId: 'turn-barge-1',
    });
  });

  it('attaches directly to STTProvider VAD/interim events for automatic barge-in', async () => {
    const sink = new MockAudioSink();
    let fakeNow = 1000;
    const bargeInEvents: BargeInEvent[] = [];

    const controller = new AudioTurnController({
      sink,
      bargeInThresholdMs: 350,
      frameIntervalMs: 20,
      enableSpeechWatchdog: false,
      now: () => fakeNow,
      onBargeIn: (e) => {
        bargeInEvents.push(e);
      },
    });

    const stt = new MockSTT();
    const detach = controller.attachToSTT(stt);

    const tts: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(_text, opts): AsyncIterable<Buffer> {
        yield Buffer.alloc(640 * 8, 0x55);
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };

    const turnPromise = controller.playTurn(
      tts,
      (async function* () {
        yield 'Speaking';
      })(),
    );
    await new Promise((r) => setTimeout(r, 10));

    stt.emit('speech_started', { timestampMs: 1 });
    fakeNow = 1200;
    stt.emit('interim_transcript', {
      text: 'Wait',
      speakerIndex: 0,
      startedAtMs: 1,
      confidence: 0.9,
    });
    expect(bargeInEvents).toHaveLength(0);

    fakeNow = 1400; // 400ms since speech_started
    stt.emit('interim_transcript', {
      text: 'Wait a second',
      speakerIndex: 0,
      startedAtMs: 1,
      confidence: 0.95,
    });

    const result = await turnPromise;
    expect(result.interrupted).toBe(true);
    expect(bargeInEvents).toHaveLength(1);
    expect(bargeInEvents[0]!.speechDurationMs).toBe(400);

    detach();
    stt.emit('utterance_end', { lastWordEndMs: 500 });
  });

  it('clears stale pre-turn VAD state and does not trigger premature barge-in while waiting for first audio frame', async () => {
    const sink = new MockAudioSink();
    const bargeInEvents: BargeInEvent[] = [];

    const controller = new AudioTurnController({
      sink,
      bargeInThresholdMs: 40,
      frameIntervalMs: 5,
      enableSpeechWatchdog: true,
      onBargeIn: (e) => {
        bargeInEvents.push(e);
      },
    });

    const stt = new MockSTT();
    const detach = controller.attachToSTT(stt);

    // Simulate triggering utterance that emitted speech_started WITHOUT utterance_end
    stt.emit('speech_started', { timestampMs: 1 });
    expect(controller.isHumanSpeechActive).toBe(true);

    // Final utterance clears idle speech state so waitForTurnPause does not stall
    stt.emit('final_utterance', {
      text: 'Hello, Kunal.',
      speakerIndex: 0,
      startedAtMs: 1,
      endedAtMs: 500,
      confidence: 0.99,
    });
    expect(controller.isHumanSpeechActive).toBe(false);

    // Even if another stale speech_started fired before playTurn, playTurn clears it and waits for first frame
    stt.emit('speech_started', { timestampMs: 600 });

    const tts: TTSProvider = {
      name: 'slow-first-frame-tts',
      async *synthesizeStream(): AsyncIterable<Buffer> {
        // Longer than bargeInThresholdMs (40ms) before emitting first audio frame
        await new Promise((r) => setTimeout(r, 90));
        yield Buffer.alloc(640 * 3, 0x22);
      },
    };

    const result = await controller.playTurn(
      tts,
      (async function* () {
        yield 'Hello, I can hear you clearly.';
      })(),
    );

    expect(result.interrupted).toBe(false);
    expect(result.framesPlayed).toBe(3);
    expect(bargeInEvents).toHaveLength(0);
    detach();
  });

  it('ignores bare speech_started VAD echo and only triggers barge-in on interim_transcript when requireTranscriptForBargeIn is true', async () => {
    const sink = new MockAudioSink();
    const bargeInEvents: BargeInEvent[] = [];

    const controller = new AudioTurnController({
      sink,
      bargeInThresholdMs: 40,
      frameIntervalMs: 15,
      enableSpeechWatchdog: true,
      requireTranscriptForBargeIn: true,
      onBargeIn: (e) => {
        bargeInEvents.push(e);
      },
    });

    const stt = new MockSTT();
    const detach = controller.attachToSTT(stt);

    // Part A: bare speech_started (residual echo) must NOT interrupt playback
    const ttsNoInterrupt: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(): AsyncIterable<Buffer> {
        yield Buffer.alloc(640 * 6, 0x11);
      },
    };

    const turn1 = controller.playTurn(
      ttsNoInterrupt,
      (async function* () {
        yield 'First full reply.';
      })(),
    );
    await new Promise((r) => setTimeout(r, 10));
    stt.emit('speech_started', { timestampMs: 100 });
    stt.emit('interim_transcript', {
      text: 'uh', // < 3 chars, ignored
      speakerIndex: 0,
      startedAtMs: 100,
      confidence: 0.5,
    });

    const res1 = await turn1;
    expect(res1.interrupted).toBe(false);
    expect(res1.framesPlayed).toBe(6);
    expect(bargeInEvents).toHaveLength(0);

    // Part B: real human words via interim_transcript DOES trigger barge-in
    const ttsInterruptible: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(_text, opts): AsyncIterable<Buffer> {
        yield Buffer.alloc(640 * 12, 0x22);
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };

    const turn2 = controller.playTurn(
      ttsInterruptible,
      (async function* () {
        yield 'Second long reply.';
      })(),
    );
    await new Promise((r) => setTimeout(r, 15));
    stt.emit('interim_transcript', {
      text: 'Hold on a second',
      speakerIndex: 0,
      startedAtMs: 500,
      confidence: 0.92,
    });

    const res2 = await turn2;
    expect(res2.interrupted).toBe(true);
    expect(bargeInEvents).toHaveLength(1);
    detach();
  });

  it('writes trailingSilenceFrames zero-PCM tail after clean playback without inflating framesPlayed', async () => {
    const sink = new MockAudioSink();
    const controller = new AudioTurnController({
      sink,
      frameIntervalMs: 0,
      trailingSilenceFrames: 4,
      enableSpeechWatchdog: false,
    });

    const tts: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(): AsyncIterable<Buffer> {
        yield Buffer.alloc(640 * 2, 0x55);
      },
    };

    const result = await controller.playTurn(
      tts,
      (async function* () {
        yield 'Done.';
      })(),
    );

    expect(result.interrupted).toBe(false);
    expect(result.framesPlayed).toBe(2);
    expect(sink.frames).toHaveLength(6); // 2 audio + 4 trailing silence
    expect(sink.frames[0]!.every((b) => b === 0x55)).toBe(true);
    expect(sink.frames[1]!.every((b) => b === 0x55)).toBe(true);
    for (let i = 2; i < 6; i++) {
      expect(sink.frames[i]!.length).toBe(PCM_FRAME_BYTES);
      expect(sink.frames[i]!.every((b) => b === 0)).toBe(true);
    }
  });

  it('emits a ramp-to-zero fade-out tail frame before silence when final PCM frame ends non-zero', async () => {
    const sink = new MockAudioSink();
    const controller = new AudioTurnController({
      sink,
      frameIntervalMs: 0,
      fadeOutMs: 5,
      trailingSilenceFrames: 2,
      enableSpeechWatchdog: false,
    });

    const constantFrame = Buffer.alloc(PCM_FRAME_BYTES);
    for (let i = 0; i < PCM_FRAME_BYTES; i += 2) {
      constantFrame.writeInt16LE(12_000, i);
    }

    const tts: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(): AsyncIterable<Buffer> {
        yield constantFrame;
        // Delay producer completion so consumer writes the frame before producerDone=true
        await new Promise((r) => setTimeout(r, 15));
      },
    };

    const result = await controller.playTurn(
      tts,
      (async function* () {
        yield 'Click free ending.';
      })(),
    );

    expect(result.interrupted).toBe(false);
    expect(result.framesPlayed).toBe(1);
    // 1 PCM frame + 1 fade-out tail frame + 2 trailing silence frames
    expect(sink.frames).toHaveLength(4);
    const tail = sink.frames[1]!;
    expect(tail.readInt16LE(0)).toBeGreaterThan(0);
    expect(tail.readInt16LE(0)).toBeLessThan(12_000);
    expect(tail.readInt16LE(PCM_FRAME_BYTES - 2)).toBe(0);
    expect(sink.frames[2]!.every((b) => b === 0)).toBe(true);
    expect(sink.frames[3]!.every((b) => b === 0)).toBe(true);
  });

  it('awaits async onBargeIn completion and populates bargeInEvent before playTurn resolves', async () => {
    const sink = new MockAudioSink();
    let onBargeInFinished = false;
    const controller = new AudioTurnController({
      sink,
      frameIntervalMs: 5,
      fadeOutMs: 5,
      enableSpeechWatchdog: false,
      onBargeIn: async () => {
        await new Promise((r) => setTimeout(r, 30));
        onBargeInFinished = true;
      },
    });

    const tts: TTSProvider = {
      name: 'mock-tts',
      async *synthesizeStream(_chunks, opts): AsyncIterable<Buffer> {
        const frame = Buffer.alloc(PCM_FRAME_BYTES, 0x20);
        yield frame;
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };

    const turnPromise = controller.playTurn(
      tts,
      (async function* () {
        yield 'Interruptible reply.';
      })(),
      { turnId: 'turn-barge-1' },
    );

    await new Promise((r) => setTimeout(r, 15));
    controller.interrupt('human_speech');

    const res = await turnPromise;
    expect(res.interrupted).toBe(true);
    expect(onBargeInFinished).toBe(true);
    expect(res.bargeInEvent?.turnId).toBe('turn-barge-1');
    expect(res.bargeInEvent?.abortLatencyMs).toBeGreaterThanOrEqual(0);
    expect(sink.flushCount).toBeGreaterThanOrEqual(1);
    expect(controller.state).toBe('idle');
  });
});

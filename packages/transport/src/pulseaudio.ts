import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { createLogger, type Logger } from '@pikapi/core';
import type { AudioPlaybackSink } from './types.js';

export const DEFAULT_MEET_OUT_SINK = 'meet_out_sink';
export const DEFAULT_AGENT_MIC_SOURCE = 'agent_mic_source';
export const DEFAULT_AGENT_MIC_PIPE_PATH = '/tmp/pikapi-agent-mic.fifo';
export const DEFAULT_PCM_SAMPLE_RATE = 16000;
export const DEFAULT_PCM_CHANNELS = 1;
export const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
export const DEFAULT_PIPE_WRITE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_WRITE_QUEUE_FRAMES = 500;
export const DEFAULT_MAX_AUDIO_IN_BUFFER_BYTES = 128 * 1024;

export interface SpawnedProcessLike extends EventEmitter {
  pid?: number;
  killed?: boolean;
  exitCode?: number | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options?: { stdio?: ['ignore', 'pipe', 'pipe']; env?: NodeJS.ProcessEnv },
) => SpawnedProcessLike;

export interface PulseAudioFsLike {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  createWriteStream(path: string, options?: { flags?: string }): Writable;
}

export interface PulseAudioBridgeOptions {
  meetOutSinkName?: string;
  agentMicSourceName?: string;
  agentMicPipePath?: string;
  sampleRate?: number;
  channels?: number;
  autoSetupModules?: boolean;
  ensurePipeExists?: boolean;
  stopGracePeriodMs?: number;
  commandTimeoutMs?: number;
  pipeWriteTimeoutMs?: number;
  maxWriteQueueFrames?: number;
  maxAudioInBufferBytes?: number;
  spawnFn?: SpawnFn;
  fsImpl?: PulseAudioFsLike;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
}

function isBrokenPipeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return (
    code === 'EPIPE' ||
    code === 'ERR_STREAM_WRITE_AFTER_END' ||
    code === 'ERR_STREAM_DESTROYED' ||
    code === 'ECONNRESET'
  );
}

export class PulseAudioBridge extends EventEmitter {
  public readonly meetOutSinkName: string;
  public readonly agentMicSourceName: string;
  public readonly agentMicPipePath: string;
  public readonly sampleRate: number;
  public readonly channels: number;

  public readonly audioOutSink: AudioPlaybackSink;

  private readonly autoSetupModules: boolean;
  private readonly ensurePipeExists: boolean;
  private readonly stopGracePeriodMs: number;
  private readonly commandTimeoutMs: number;
  private readonly pipeWriteTimeoutMs: number;
  private readonly maxWriteQueueFrames: number;
  private readonly maxAudioInBufferBytes: number;
  private readonly spawnFn: SpawnFn;
  private readonly fsImpl: PulseAudioFsLike;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly logger: Logger;

  private _audioInStream: PassThrough;
  private parecProcess: SpawnedProcessLike | null = null;
  private pipeWriter: Writable | null = null;
  private readonly childProcesses = new Set<SpawnedProcessLike>();
  private readonly loadedModuleIds: string[] = [];
  private readonly writeQueue: Buffer[] = [];

  private started = false;
  private stopping = false;
  private draining = false;
  private lastDropWarnAtMs = 0;
  private lastBackpressureWarnAtMs = 0;

  constructor(options: PulseAudioBridgeOptions = {}) {
    super();
    this.meetOutSinkName = options.meetOutSinkName ?? DEFAULT_MEET_OUT_SINK;
    this.agentMicSourceName = options.agentMicSourceName ?? DEFAULT_AGENT_MIC_SOURCE;
    this.agentMicPipePath = options.agentMicPipePath ?? DEFAULT_AGENT_MIC_PIPE_PATH;
    this.sampleRate = options.sampleRate ?? DEFAULT_PCM_SAMPLE_RATE;
    this.channels = options.channels ?? DEFAULT_PCM_CHANNELS;
    this.autoSetupModules = options.autoSetupModules ?? false;
    this.ensurePipeExists = options.ensurePipeExists ?? false;
    this.stopGracePeriodMs = options.stopGracePeriodMs ?? 500;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.pipeWriteTimeoutMs = options.pipeWriteTimeoutMs ?? DEFAULT_PIPE_WRITE_TIMEOUT_MS;
    this.maxWriteQueueFrames = Math.max(
      1,
      options.maxWriteQueueFrames ?? DEFAULT_MAX_WRITE_QUEUE_FRAMES,
    );
    this.maxAudioInBufferBytes = Math.max(
      1024,
      options.maxAudioInBufferBytes ?? DEFAULT_MAX_AUDIO_IN_BUFFER_BYTES,
    );
    this.spawnFn =
      options.spawnFn ??
      ((cmd, args, opts) => nodeSpawn(cmd, [...args], opts ?? {}));
    this.fsImpl = options.fsImpl ?? {
      existsSync: nodeFs.existsSync,
      mkdirSync: nodeFs.mkdirSync,
      createWriteStream: (filePath, opts) => nodeFs.createWriteStream(filePath, opts),
    };
    this.baseEnv = options.env ?? process.env;
    this.logger = options.logger ?? createLogger({ name: 'pulseaudio-bridge' });

    this._audioInStream = new PassThrough();
    this.audioOutSink = {
      writeFrame: (frame: Buffer) => this.writeAudioFrame(frame),
      flush: () => this.flush(),
    };
  }

  public get audioInStream(): Readable {
    return this._audioInStream;
  }

  public get isStarted(): boolean {
    return this.started;
  }

  public get pendingFrameCount(): number {
    return this.writeQueue.length;
  }

  public getChromiumEnv(): Record<string, string> {
    return {
      PULSE_SINK: this.meetOutSinkName,
      PULSE_SOURCE: this.agentMicSourceName,
    };
  }

  public getParecArgs(): string[] {
    return [
      `--device=${this.meetOutSinkName}.monitor`,
      '--format=s16le',
      `--rate=${this.sampleRate}`,
      `--channels=${this.channels}`,
      '--raw',
    ];
  }

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.stopping = false;

    if (this._audioInStream.destroyed || this._audioInStream.writableEnded) {
      this._audioInStream = new PassThrough();
    }

    try {
      if (this.autoSetupModules) {
        await this.setupPulseModules();
      }

      if (this.ensurePipeExists && !this.fsImpl.existsSync(this.agentMicPipePath)) {
        await this.createFifoPipe(this.agentMicPipePath);
      }

      // Open virtual mic pipe writer using r+ / non-truncate mode when available
      try {
        this.pipeWriter = this.fsImpl.createWriteStream(this.agentMicPipePath, {
          flags: 'r+',
        });
        this.pipeWriter.on('error', (err) => {
          if (!this.stopping) {
            this.logger.warn({ err: err.message }, 'PulseAudio agent mic pipe writer error');
            this.emitErrorSafely(err);
          }
        });
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err), path: this.agentMicPipePath },
          'Failed to open PulseAudio agent mic pipe writer',
        );
        throw err;
      }

      const parecArgs = this.getParecArgs();
      const parec = this.spawnFn('parec', parecArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.baseEnv,
      });
      this.parecProcess = parec;
      this.childProcesses.add(parec);

      parec.stdout?.on('data', (chunk: Buffer) => {
        if (this.stopping || this._audioInStream.destroyed || this._audioInStream.writableEnded) {
          return;
        }
        // Prevent unbounded PassThrough buffering while no consumer (e.g. STT) is attached yet
        if (
          this._audioInStream.listenerCount('data') === 0 &&
          this._audioInStream.readableLength >= this.maxAudioInBufferBytes
        ) {
          const excess =
            this._audioInStream.readableLength + chunk.length - this.maxAudioInBufferBytes;
          if (excess > 0) {
            this._audioInStream.read(Math.min(this._audioInStream.readableLength, excess));
          }
        }
        this._audioInStream.write(chunk);
      });

      parec.stderr?.on('data', (chunk: Buffer) => {
        const msg = chunk.toString('utf8').trim();
        if (msg.length > 0 && !this.stopping) {
          this.logger.debug({ stderr: msg }, 'parec stderr');
        }
      });

      parec.on('error', (err: Error) => {
        if (!this.stopping) {
          this.logger.error({ err: err.message }, 'parec process error');
          this.emitErrorSafely(err);
        }
      });

      parec.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        this.childProcesses.delete(parec);
        if (this.parecProcess === parec) {
          this.parecProcess = null;
        }
        if (!this.stopping && code !== 0) {
          this.logger.warn({ code, signal }, 'parec exited unexpectedly');
        }
      });

      this.started = true;
      this.logger.info(
        {
          meetOutSink: this.meetOutSinkName,
          agentMicSource: this.agentMicSourceName,
          agentMicPipePath: this.agentMicPipePath,
        },
        'PulseAudio bridge started',
      );
    } catch (err) {
      await this.cleanupPartialResources();
      throw err;
    }
  }

  public async writeAudioFrame(buf: Buffer): Promise<void> {
    if (!this.started || this.stopping || buf.length === 0) {
      return;
    }

    if (this.writeQueue.length >= this.maxWriteQueueFrames) {
      this.writeQueue.shift();
      const nowMs = Date.now();
      if (nowMs - this.lastDropWarnAtMs >= 5_000) {
        this.lastDropWarnAtMs = nowMs;
        this.logger.warn(
          { maxWriteQueueFrames: this.maxWriteQueueFrames },
          'PulseAudio virtual mic write queue saturated; dropping oldest frame',
        );
      }
    }

    this.writeQueue.push(buf);
    await this.drainWriteQueue();
  }

  public async flush(): Promise<void> {
    this.writeQueue.length = 0;
  }

  public async stop(): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.started = false;
    this.writeQueue.length = 0;

    await this.cleanupPartialResources();

    // End capture stream
    if (!this._audioInStream.destroyed && !this._audioInStream.writableEnded) {
      this._audioInStream.end();
    }

    this.logger.info('PulseAudio bridge stopped cleanly');
  }

  private async cleanupPartialResources(): Promise<void> {
    // 1. Terminate all child processes cleanly (SIGTERM -> SIGKILL fallback)
    const processes = [...this.childProcesses];
    await Promise.all(processes.map((proc) => this.terminateProcess(proc)));
    this.childProcesses.clear();
    this.parecProcess = null;

    // 2. Close pipe writer BEFORE unloading module-pipe-source so we don't trigger spurious EPIPE
    if (this.pipeWriter) {
      const writer = this.pipeWriter;
      this.pipeWriter = null;
      await new Promise<void>((resolve) => {
        let settled = false;
        let closeTimer: NodeJS.Timeout | null = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (closeTimer) {
            clearTimeout(closeTimer);
            closeTimer = null;
          }
          writer.off('close', done);
          writer.off('finish', done);
          writer.off('error', done);
          resolve();
        };
        writer.once('close', done);
        writer.once('finish', done);
        writer.once('error', done);
        try {
          writer.end();
          writer.destroy?.();
        } catch {
          done();
          return;
        }
        closeTimer = setTimeout(done, 100);
        closeTimer.unref?.();
      });
    }

    // 3. Unload any modules we dynamically loaded
    while (this.loadedModuleIds.length > 0) {
      const moduleId = this.loadedModuleIds.pop()!;
      try {
        await this.runPactl(['unload-module', moduleId]);
      } catch (err) {
        this.logger.debug(
          { moduleId, err: err instanceof Error ? err.message : String(err) },
          'Failed to unload PulseAudio module during cleanup',
        );
      }
    }
  }

  private async drainWriteQueue(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;

    try {
      // flush() synchronously empties writeQueue, so any frame present here was
      // either queued before flush or enqueued after flush (e.g., barge-in fade-out
      // ramp / next turn) and must not be stranded.
      while (this.writeQueue.length > 0 && this.started && !this.stopping) {
        const frame = this.writeQueue.shift();
        const writer = this.pipeWriter;
        if (!frame || !writer) {
          continue;
        }
        try {
          await this.writeBufferToPipe(writer, frame);
        } catch (err) {
          if (this.stopping || isBrokenPipeError(err)) {
            this.writeQueue.length = 0;
            if (!this.stopping) {
              this.logger.warn(
                { err: err instanceof Error ? err.message : String(err) },
                'PulseAudio virtual mic pipe closed/EPIPE; dropping queued audio frames',
              );
              this.emitErrorSafely(err instanceof Error ? err : new Error(String(err)));
            }
            return;
          }
          throw err;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private writeBufferToPipe(writer: Writable, buf: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.stopping || writer.destroyed || writer.writableEnded || writer.writableFinished) {
        resolve();
        return;
      }

      let settled = false;
      let writeCbDone = false;
      let drainNeeded = false;
      let drainDone = false;
      let backpressureTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (backpressureTimer) {
          clearTimeout(backpressureTimer);
          backpressureTimer = null;
        }
        writer.off('drain', onDrain);
        writer.off('error', onError);
        writer.off('close', onClose);
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.stopping) {
          resolve();
        } else {
          reject(err);
        }
      };

      const maybeFinish = () => {
        if (writeCbDone && (!drainNeeded || drainDone)) {
          finishResolve();
        }
      };

      const onDrain = () => {
        drainDone = true;
        maybeFinish();
      };

      const onError = (err: Error) => {
        finishReject(err);
      };

      const onClose = () => {
        finishResolve();
      };

      writer.once('error', onError);
      writer.once('close', onClose);

      try {
        const ok = writer.write(buf, (err) => {
          if (err) {
            finishReject(err);
            return;
          }
          writeCbDone = true;
          maybeFinish();
        });

        if (!ok && !settled) {
          drainNeeded = true;
          writer.once('drain', onDrain);
          if (this.pipeWriteTimeoutMs > 0) {
            backpressureTimer = setTimeout(() => {
              const nowMs = Date.now();
              if (!this.stopping && nowMs - this.lastBackpressureWarnAtMs >= 5_000) {
                this.lastBackpressureWarnAtMs = nowMs;
                this.logger.warn(
                  { pipeWriteTimeoutMs: this.pipeWriteTimeoutMs, pipePath: this.agentMicPipePath },
                  'PulseAudio virtual mic pipe backpressure wait timed out',
                );
              }
              finishResolve();
            }, this.pipeWriteTimeoutMs);
            backpressureTimer.unref?.();
          }
        } else if (writeCbDone && !settled) {
          finishResolve();
        }
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async setupPulseModules(): Promise<void> {
    const nullSinkId = await this.runPactl([
      'load-module',
      'module-null-sink',
      `sink_name=${this.meetOutSinkName}`,
      `sink_properties=device.description=${this.meetOutSinkName}`,
    ]);
    if (nullSinkId) {
      this.loadedModuleIds.push(nullSinkId);
    }

    const pipeSourceId = await this.runPactl([
      'load-module',
      'module-pipe-source',
      `source_name=${this.agentMicSourceName}`,
      `file=${this.agentMicPipePath}`,
      'format=s16le',
      `rate=${this.sampleRate}`,
      `channels=${this.channels}`,
    ]);
    if (pipeSourceId) {
      this.loadedModuleIds.push(pipeSourceId);
    }
  }

  private async createFifoPipe(pipePath: string): Promise<void> {
    const parentDir = path.dirname(pipePath);
    if (parentDir && !this.fsImpl.existsSync(parentDir)) {
      this.fsImpl.mkdirSync(parentDir, { recursive: true });
    }
    await this.runShortCommand('mkfifo', [pipePath], 'mkfifo');
  }

  private async runPactl(args: string[]): Promise<string> {
    return this.runShortCommand('pactl', args, `pactl ${args.join(' ')}`);
  }

  private async runShortCommand(
    cmd: string,
    args: string[],
    label: string,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const proc = this.spawnFn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.baseEnv,
      });
      this.childProcesses.add(proc);
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        proc.off('error', onError);
        proc.off('exit', onExit);
        this.childProcesses.delete(proc);
      };

      const onError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onExit = (code: number | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          reject(
            new Error(
              `${label} failed (${code ?? 'null'})${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
            ),
          );
        }
      };

      proc.stdout?.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
      });
      proc.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
      });
      proc.once('error', onError);
      proc.once('exit', onExit);

      if (this.commandTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          reject(new Error(`${label} timed out after ${this.commandTimeoutMs}ms`));
        }, this.commandTimeoutMs);
        timer.unref?.();
      }
    });
  }

  private async terminateProcess(proc: SpawnedProcessLike): Promise<void> {
    if (proc.exitCode !== null && proc.exitCode !== undefined) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        proc.off('exit', done);
        proc.off('close', done);
        resolve();
      };

      proc.once('exit', done);
      proc.once('close', done);

      killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, this.stopGracePeriodMs);
      killTimer.unref?.();

      try {
        proc.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }

  private emitErrorSafely(err: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    } else {
      this.logger.warn({ err: err.message }, 'PulseAudioBridge error (no listener attached)');
    }
  }
}

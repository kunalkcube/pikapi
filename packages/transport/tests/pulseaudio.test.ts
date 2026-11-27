import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PulseAudioBridge, type SpawnedProcessLike } from '../src/index.js';

class MockProcess extends EventEmitter implements SpawnedProcessLike {
  public pid = 4242;
  public killed = false;
  public exitCode: number | null = null;
  public stdout = new PassThrough();
  public stderr = new PassThrough();
  public signals: Array<NodeJS.Signals | number | undefined> = [];

  constructor(private readonly autoExitOnSigterm = true) {
    super();
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (signal === 'SIGTERM' && this.autoExitOnSigterm) {
      this.killed = true;
      this.exitCode = 0;
      this.emit('exit', 0, 'SIGTERM');
      this.emit('close');
    } else if (signal === 'SIGKILL') {
      this.killed = true;
      this.exitCode = 137;
      this.emit('exit', 137, 'SIGKILL');
      this.emit('close');
    }
    return true;
  }
}

describe('PulseAudioBridge', () => {
  it('captures 16kHz s16le PCM from parec, writes TTS frames to virtual mic pipe, flushes, and stops without orphans', async () => {
    const spawned: Array<{ cmd: string; args: readonly string[]; proc: MockProcess }> = [];
    const writtenBuffers: Buffer[] = [];
    let pipeDestroyed = false;

    const pipeStream = new PassThrough();
    const origWrite = pipeStream.write.bind(pipeStream);
    pipeStream.write = ((chunk: Buffer, cb?: (err?: Error | null) => void) => {
      writtenBuffers.push(Buffer.from(chunk));
      return origWrite(chunk, cb);
    }) as typeof pipeStream.write;
    pipeStream.on('close', () => {
      pipeDestroyed = true;
    });

    const bridge = new PulseAudioBridge({
      meetOutSinkName: 'meet_out_sink',
      agentMicSourceName: 'agent_mic_source',
      agentMicPipePath: '/tmp/test-agent-mic.fifo',
      stopGracePeriodMs: 30,
      spawnFn: (cmd, args) => {
        const proc = new MockProcess(true);
        spawned.push({ cmd, args, proc });
        return proc;
      },
      fsImpl: {
        existsSync: () => true,
        mkdirSync: () => undefined,
        createWriteStream: () => pipeStream,
      },
    });

    expect(bridge.getChromiumEnv()).toEqual({
      PULSE_SINK: 'meet_out_sink',
      PULSE_SOURCE: 'agent_mic_source',
    });

    await bridge.start();
    expect(bridge.isStarted).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.cmd).toBe('parec');
    expect(spawned[0]?.args).toEqual([
      '--device=meet_out_sink.monitor',
      '--format=s16le',
      '--rate=16000',
      '--channels=1',
      '--raw',
    ]);

    // Remote audio emitted from parec.stdout flows into audioInStream
    const captured: Buffer[] = [];
    bridge.audioInStream.on('data', (chunk: Buffer) => captured.push(chunk));
    const remotePcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    spawned[0]!.proc.stdout.write(remotePcm);
    await new Promise((r) => setTimeout(r, 10));
    expect(Buffer.concat(captured)).toEqual(remotePcm);

    // TTS frames written via audioOutSink reach virtual mic pipe
    const ttsFrame = Buffer.alloc(640, 0x2a);
    await bridge.audioOutSink.writeFrame(ttsFrame);
    expect(writtenBuffers).toHaveLength(1);
    expect(writtenBuffers[0]).toEqual(ttsFrame);

    // Flush clears queue cleanly
    await bridge.audioOutSink.flush();
    expect(bridge.pendingFrameCount).toBe(0);

    // Stop kills parec cleanly with zero orphans
    await bridge.stop();
    expect(bridge.isStarted).toBe(false);
    expect(spawned[0]!.proc.signals).toContain('SIGTERM');
    expect(pipeDestroyed).toBe(true);
  });

  it('escalates to SIGKILL if parec ignores SIGTERM and unloads dynamically loaded modules', async () => {
    const spawned: Array<{ cmd: string; args: readonly string[]; proc: MockProcess }> = [];
    const pipeStream = new PassThrough();

    const bridge = new PulseAudioBridge({
      autoSetupModules: true,
      stopGracePeriodMs: 25,
      spawnFn: (cmd, args) => {
        const isParec = cmd === 'parec';
        const proc = new MockProcess(!isParec);
        spawned.push({ cmd, args, proc });
        if (cmd === 'pactl' && args[0] === 'load-module') {
          queueMicrotask(() => {
            proc.stdout.write(args[1] === 'module-null-sink' ? '11\n' : '12\n');
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
          });
        } else if (cmd === 'pactl' && args[0] === 'unload-module') {
          queueMicrotask(() => {
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
          });
        }
        return proc;
      },
      fsImpl: {
        existsSync: () => true,
        mkdirSync: () => undefined,
        createWriteStream: () => pipeStream,
      },
    });

    await bridge.start();
    const parecEntry = spawned.find((s) => s.cmd === 'parec')!;
    expect(parecEntry).toBeDefined();

    await bridge.stop();
    expect(parecEntry.proc.signals).toEqual(['SIGTERM', 'SIGKILL']);

    const unloadCalls = spawned
      .filter((s) => s.cmd === 'pactl' && s.args[0] === 'unload-module')
      .map((s) => s.args[1]);
    expect(unloadCalls).toEqual(['12', '11']);
  });

  it('does not strand frames enqueued right after flush() while a prior pipe write is in-flight', async () => {
    const written: Buffer[] = [];
    let releaseFirstWrite: (() => void) | null = null;
    let writeCount = 0;

    const slowPipe = new Writable({
      write(chunk: Buffer, _enc, cb) {
        writeCount += 1;
        written.push(Buffer.from(chunk));
        if (writeCount === 1) {
          releaseFirstWrite = () => cb();
          return;
        }
        cb();
      },
    });

    const bridge = new PulseAudioBridge({
      spawnFn: () => new MockProcess(true),
      fsImpl: {
        existsSync: () => true,
        mkdirSync: () => undefined,
        createWriteStream: () => slowPipe,
      },
    });

    await bridge.start();

    const frame1 = Buffer.alloc(640, 0x11);
    const staleFrame = Buffer.alloc(640, 0x22);
    const fadeOutFrame = Buffer.alloc(640, 0x33);

    const p1 = bridge.audioOutSink.writeFrame(frame1);
    const p2 = bridge.audioOutSink.writeFrame(staleFrame);
    await bridge.audioOutSink.flush();
    // Enqueue post-flush frame while p1's writeBufferToPipe is still in-flight
    const p3 = bridge.audioOutSink.writeFrame(fadeOutFrame);

    expect(releaseFirstWrite).not.toBeNull();
    releaseFirstWrite!();
    await Promise.all([p1, p2, p3]);

    expect(written).toEqual([frame1, fadeOutFrame]);
    expect(bridge.pendingFrameCount).toBe(0);
    await bridge.stop();
  });

  it('closes pipeWriter before unloading PulseAudio modules and creates parent dir before mkfifo', async () => {
    const events: string[] = [];
    const pipeStream = new PassThrough();
    const origEnd = pipeStream.end.bind(pipeStream);
    pipeStream.end = ((...args: unknown[]) => {
      events.push('pipe_close');
      return origEnd(...(args as []));
    }) as typeof pipeStream.end;

    const mkdirCalls: string[] = [];

    const bridge = new PulseAudioBridge({
      autoSetupModules: true,
      ensurePipeExists: true,
      agentMicPipePath: '/tmp/pikapi-nested-dir/agent.fifo',
      spawnFn: (cmd, args) => {
        const proc = new MockProcess(true);
        if (cmd === 'mkfifo') {
          events.push(`mkfifo:${args[0]}`);
          queueMicrotask(() => {
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
          });
        } else if (cmd === 'pactl' && args[0] === 'load-module') {
          queueMicrotask(() => {
            proc.stdout.write(args[1] === 'module-null-sink' ? '21\n' : '22\n');
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
          });
        } else if (cmd === 'pactl' && args[0] === 'unload-module') {
          events.push(`unload:${args[1]}`);
          queueMicrotask(() => {
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
          });
        }
        return proc;
      },
      fsImpl: {
        existsSync: () => false,
        mkdirSync: (dirPath) => {
          mkdirCalls.push(dirPath);
          events.push(`mkdir:${dirPath}`);
        },
        createWriteStream: () => pipeStream,
      },
    });

    await bridge.start();
    await bridge.stop();

    expect(mkdirCalls).toEqual(['/tmp/pikapi-nested-dir']);
    expect(events.indexOf('mkdir:/tmp/pikapi-nested-dir')).toBeLessThan(
      events.indexOf('mkfifo:/tmp/pikapi-nested-dir/agent.fifo'),
    );
    expect(events.indexOf('pipe_close')).toBeLessThan(events.indexOf('unload:22'));
  });
});

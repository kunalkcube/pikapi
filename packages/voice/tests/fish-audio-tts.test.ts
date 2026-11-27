import type { IncomingMessage } from 'node:http';
import { decode, encode } from '@msgpack/msgpack';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { FishAudioTTSAdapter } from '../src/fish-audio-tts.js';
import { TTSProviderError, type VoiceMetricsEvent } from '../src/types.js';

interface DecodedClientFrame {
  event?: string;
  text?: string;
  model?: string;
  request?: {
    text?: string;
    reference_id?: string;
    latency?: string;
    format?: string;
    sample_rate?: number;
    normalize?: boolean;
  };
}

async function* chunksFromArray(items: readonly string[], delayMs = 0): AsyncIterable<string> {
  for (const item of items) {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    yield item;
  }
}

async function startMockFishServer(options?: {
  rejectStatusCode?: number;
  onConnection?: (socket: WebSocket, req: IncomingMessage) => void;
}): Promise<{
  wss: WebSocketServer;
  url: string;
  close: () => Promise<void>;
}> {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    ...(options?.rejectStatusCode
      ? {
          verifyClient: (_info, cb) => {
            cb(false, options.rejectStatusCode, 'Too Many Requests');
          },
        }
      : {}),
  });

  if (options?.onConnection) {
    wss.on('connection', options.onConnection);
  }

  await new Promise<void>((resolve) => {
    wss.once('listening', () => resolve());
  });

  const addr = wss.address();
  if (typeof addr !== 'object' || addr === null) {
    throw new Error('Expected address object');
  }

  return {
    wss,
    url: `ws://127.0.0.1:${addr.port}/v1/tts/live`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close(() => resolve());
      }),
  };
}

describe('FishAudioTTSAdapter', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('sends Bearer auth, model header, MessagePack start -> text -> stop frames and yields PCM audio', async () => {
    const receivedFrames: DecodedClientFrame[] = [];
    let authHeader: string | undefined;
    let modelHeader: string | string[] | undefined;

    const pcmChunk1 = Buffer.alloc(640, 0x12);
    const pcmChunk2 = Buffer.alloc(640, 0x34);

    const server = await startMockFishServer({
      onConnection: (socket, req) => {
        authHeader = req.headers.authorization;
        modelHeader = req.headers['model'];

        socket.on('message', (raw: Buffer) => {
          const decoded = decode(raw) as DecodedClientFrame;
          receivedFrames.push(decoded);

          if (decoded.event === 'text' && decoded.text === 'Hello ') {
            socket.send(encode({ event: 'audio', audio: new Uint8Array(pcmChunk1) }));
          } else if (decoded.event === 'text' && decoded.text === 'world.') {
            socket.send(encode({ event: 'audio', audio: new Uint8Array(pcmChunk2) }));
          } else if (decoded.event === 'stop') {
            socket.send(encode({ event: 'finish', reason: 'stop' }));
            socket.close(1000);
          }
        });
      },
    });
    cleanups.push(server.close);

    const adapter = new FishAudioTTSAdapter({
      apiKey: 'fish-secret',
      wsUrl: server.url,
      model: 's2.1-pro',
      referenceId: 'kunal-voice-1',
    });

    const outChunks: Buffer[] = [];
    for await (const buf of adapter.synthesizeStream(chunksFromArray(['Hello ', 'world.']))) {
      outChunks.push(buf);
    }

    expect(authHeader).toBe('Bearer fish-secret');
    expect(modelHeader).toBe('s2.1-pro');
    expect(receivedFrames[0]).toEqual({
      event: 'start',
      request: {
        text: '',
        reference_id: 'kunal-voice-1',
        latency: 'balanced',
        format: 'pcm',
        sample_rate: 16000,
        normalize: true,
      },
      model: 's2.1-pro',
    });
    expect(receivedFrames[1]).toEqual({ event: 'text', text: 'Hello ' });
    expect(receivedFrames[2]).toEqual({ event: 'text', text: 'world.' });
    expect(receivedFrames[3]).toEqual({ event: 'stop' });

    expect(Buffer.concat(outChunks)).toEqual(Buffer.concat([pcmChunk1, pcmChunk2]));
  });

  it('resamples upstream 24kHz PCM audio cleanly to 16kHz', async () => {
    const server = await startMockFishServer({
      onConnection: (socket) => {
        socket.on('message', (raw: Buffer) => {
          const decoded = decode(raw) as DecodedClientFrame;
          if (decoded.event === 'stop') {
            // 240 samples at 24kHz (10ms) -> should become 160 samples (320 bytes) at 16kHz
            const pcm24k = Buffer.alloc(240 * 2);
            for (let i = 0; i < 240; i++) {
              pcm24k.writeInt16LE(500, i * 2);
            }
            socket.send(
              encode({ event: 'audio', audio: new Uint8Array(pcm24k), sample_rate: 24000 }),
            );
            socket.send(encode({ event: 'finish', reason: 'stop' }));
            socket.close(1000);
          }
        });
      },
    });
    cleanups.push(server.close);

    const adapter = new FishAudioTTSAdapter({
      apiKey: 'fish-secret',
      wsUrl: server.url,
      upstreamSampleRate: 24000,
      sampleRate: 16000,
    });

    const out: Buffer[] = [];
    for await (const buf of adapter.synthesizeStream(chunksFromArray(['Resample test.']))) {
      out.push(buf);
    }

    const total = Buffer.concat(out);
    expect(total.length).toBe(160 * 2);
    expect(total.readInt16LE(0)).toBe(500);
  });

  it('surfaces typed TTSProviderError with statusCode 429 on rate-limit rejection', async () => {
    const server = await startMockFishServer({ rejectStatusCode: 429 });
    cleanups.push(server.close);

    const adapter = new FishAudioTTSAdapter({
      apiKey: 'fish-secret',
      wsUrl: server.url,
    });

    let caught: unknown;
    try {
      for await (const _chunk of adapter.synthesizeStream(chunksFromArray(['Rate limited.']))) {
        // should not yield
      }
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TTSProviderError);
    const ttsErr = caught as TTSProviderError;
    expect(ttsErr.provider).toBe('fish-audio');
    expect(ttsErr.statusCode).toBe(429);
    expect(ttsErr.retryable).toBe(true);
  });

  it('closes WebSocket promptly on AbortSignal cancellation', async () => {
    let serverSocketClosed = false;
    let closeResolve: (() => void) | null = null;
    const closedPromise = new Promise<void>((resolve) => {
      closeResolve = resolve;
    });

    const server = await startMockFishServer({
      onConnection: (socket) => {
        socket.on('close', () => {
          serverSocketClosed = true;
          closeResolve?.();
        });
        socket.on('message', (raw: Buffer) => {
          const decoded = decode(raw) as DecodedClientFrame;
          if (decoded.event === 'text') {
            socket.send(encode({ event: 'audio', audio: new Uint8Array(640).fill(7) }));
          }
        });
      },
    });
    cleanups.push(server.close);

    const adapter = new FishAudioTTSAdapter({
      apiKey: 'fish-secret',
      wsUrl: server.url,
    });

    const ac = new AbortController();
    const received: Buffer[] = [];

    for await (const chunk of adapter.synthesizeStream(
      chunksFromArray(['First chunk ', 'Second chunk'], 15),
      { signal: ac.signal },
    )) {
      received.push(chunk);
      ac.abort();
    }

    await Promise.race([
      closedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('WS did not close on abort')), 500),
      ),
    ]);

    expect(received.length).toBe(1);
    expect(serverSocketClosed).toBe(true);
  });

  it('tracks session age and cycles session cleanly before maxSessionAgeMs', async () => {
    let connections = 0;
    const server = await startMockFishServer({
      onConnection: (socket) => {
        connections += 1;
        socket.on('message', (raw: Buffer) => {
          const decoded = decode(raw) as DecodedClientFrame;
          if (decoded.event === 'stop') {
            socket.send(encode({ event: 'audio', audio: new Uint8Array(320).fill(1) }));
            socket.send(encode({ event: 'finish', reason: 'stop' }));
            socket.close(1000);
          }
        });
      },
    });
    cleanups.push(server.close);

    let fakeNow = 1000;
    const metrics: VoiceMetricsEvent[] = [];
    const adapter = new FishAudioTTSAdapter({
      apiKey: 'fish-secret',
      wsUrl: server.url,
      maxSessionAgeMs: 3300_000,
      now: () => fakeNow,
      onMetrics: (m) => metrics.push(m),
    });

    for await (const _ of adapter.synthesizeStream(chunksFromArray(['Turn 1.']))) {
      // consume
    }
    expect(adapter.getSessionCycleCount()).toBe(0);
    expect(adapter.isSessionExpired()).toBe(false);

    // Advance past 3300s (before 3600s cap)
    fakeNow += 3350_000;
    expect(adapter.isSessionExpired()).toBe(true);

    for await (const _ of adapter.synthesizeStream(chunksFromArray(['Turn 2.']))) {
      // consume
    }

    expect(connections).toBe(2);
    expect(adapter.getSessionCycleCount()).toBe(1);
    expect(metrics.some((m) => m.type === 'tts_session_cycled')).toBe(true);
  });

  it('preserves in-flight text chunks across mid-stream maxSessionAgeMs cycling without dropping text', async () => {
    const receivedTextsPerConnection: string[][] = [];
    const server = await startMockFishServer({
      onConnection: (socket) => {
        const texts: string[] = [];
        receivedTextsPerConnection.push(texts);
        socket.on('message', (raw: Buffer) => {
          const decoded = decode(raw) as DecodedClientFrame;
          if (decoded.event === 'text' && decoded.text) {
            texts.push(decoded.text);
            socket.send(encode({ event: 'audio', audio: new Uint8Array(160).fill(7) }));
          }
          if (decoded.event === 'stop') {
            socket.send(encode({ event: 'finish', reason: 'stop' }));
            socket.close(1000);
          }
        });
      },
    });
    cleanups.push(server.close);

    const adapter = new FishAudioTTSAdapter({
      apiKey: 'fish-secret',
      wsUrl: server.url,
      maxSessionAgeMs: 40,
    });

    async function* slowChunks(): AsyncGenerator<string> {
      yield 'First sentence. ';
      await new Promise((r) => setTimeout(r, 70));
      yield 'Second sentence after cycle.';
    }

    const pcmChunks: Buffer[] = [];
    for await (const buf of adapter.synthesizeStream(slowChunks())) {
      pcmChunks.push(buf);
    }

    expect(pcmChunks.length).toBeGreaterThanOrEqual(2);
    expect(receivedTextsPerConnection.length).toBe(2);
    expect(receivedTextsPerConnection.flat()).toEqual([
      'First sentence. ',
      'Second sentence after cycle.',
    ]);
  });

  it('preserves HTTP 402 statusCode on unexpected-response without masking via synchronous terminate', async () => {
    const httpServer = await import('node:http').then((m) =>
      m.createServer((_req, res) => {
        res.statusCode = 402;
        res.end('Payment Required');
      }),
    );
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address() as { port: number };
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
        }),
    );

    const adapter = new FishAudioTTSAdapter({
      apiKey: 'fish-secret',
      wsUrl: `ws://127.0.0.1:${addr.port}/v1/tts/live`,
    });

    let caught: unknown;
    try {
      for await (const _ of adapter.synthesizeStream(chunksFromArray(['Hello.']))) {
        // consume
      }
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as { statusCode?: number }).statusCode).toBe(402);
  });
});

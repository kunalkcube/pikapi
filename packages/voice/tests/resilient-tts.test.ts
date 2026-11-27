import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { decode, encode } from '@msgpack/msgpack';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DeepgramAuraTTSAdapter } from '../src/deepgram-aura-tts.js';
import { FishAudioTTSAdapter } from '../src/fish-audio-tts.js';
import { ResilientTTSRouter } from '../src/resilient-tts.js';
import { TTSProviderError, type VoiceMetricsEvent } from '../src/types.js';

async function* chunksFromArray(items: readonly string[], delayMs = 0): AsyncIterable<string> {
  for (const item of items) {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    yield item;
  }
}

async function startMockAuraServer(
  handler?: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{
  baseUrl: string;
  requests: Array<{ url: string; auth?: string; body: { text: string } }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ url: string; auth?: string; body: { text: string } }> = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const parsedBody = JSON.parse(bodyStr) as { text: string };
      requests.push({
        url: req.url ?? '',
        auth: req.headers.authorization,
        body: parsedBody,
      });

      if (handler) {
        handler(req, res, bodyStr);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'audio/l16' });
      // Split across odd byte boundaries to verify s16le sample alignment
      const fullAudio = Buffer.alloc(640, 0x5a);
      res.write(fullAudio.subarray(0, 301));
      res.write(fullAudio.subarray(301));
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (typeof addr !== 'object' || addr === null) {
    throw new Error('Expected address object');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function startMockFishServer(options: {
  rejectStatusCode?: number;
  delayAudioMs?: number;
  audioByteFill?: number;
}): Promise<{
  wsUrl: string;
  receivedTextChunks: string[];
  close: () => Promise<void>;
}> {
  const receivedTextChunks: string[] = [];
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    ...(options.rejectStatusCode
      ? {
          verifyClient: (_info, cb) => {
            cb(false, options.rejectStatusCode, 'Rejected');
          },
        }
      : {}),
  });

  wss.on('connection', (socket) => {
    socket.on('message', (raw: Buffer) => {
      const decoded = decode(raw) as { event?: string; text?: string };
      if (decoded.event === 'text' && typeof decoded.text === 'string') {
        receivedTextChunks.push(decoded.text);
      } else if (decoded.event === 'stop') {
        const sendAudio = () => {
          if (socket.readyState !== socket.OPEN) return;
          socket.send(
            encode({
              event: 'audio',
              audio: new Uint8Array(640).fill(options.audioByteFill ?? 0x11),
            }),
          );
          socket.send(encode({ event: 'finish', reason: 'stop' }));
          socket.close(1000);
        };
        if (options.delayAudioMs && options.delayAudioMs > 0) {
          setTimeout(sendAudio, options.delayAudioMs);
        } else {
          sendAudio();
        }
      }
    });
  });

  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address();
  if (typeof addr !== 'object' || addr === null) {
    throw new Error('Expected address object');
  }

  return {
    wsUrl: `ws://127.0.0.1:${addr.port}/v1/tts/live`,
    receivedTextChunks,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close(() => resolve());
      }),
  };
}

describe('DeepgramAuraTTSAdapter & ResilientTTSRouter', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('streams sentence-chunked PCM from Deepgram Aura-2 REST endpoint with odd-byte alignment', async () => {
    const auraServer = await startMockAuraServer();
    cleanups.push(auraServer.close);

    const aura = new DeepgramAuraTTSAdapter({
      apiKey: 'dg-aura-key',
      baseUrl: auraServer.baseUrl,
    });

    const out: Buffer[] = [];
    for await (const chunk of aura.synthesizeStream(
      chunksFromArray(['First sentence. ', 'Second ', 'sentence!']),
    )) {
      expect(chunk.length % 2).toBe(0);
      out.push(chunk);
    }

    expect(auraServer.requests).toHaveLength(2);
    expect(auraServer.requests[0]!.auth).toBe('Token dg-aura-key');
    expect(auraServer.requests[0]!.url).toBe(
      '/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=16000&container=none',
    );
    expect(auraServer.requests[0]!.body).toEqual({ text: 'First sentence.' });
    expect(auraServer.requests[1]!.body).toEqual({ text: 'Second sentence!' });
    expect(Buffer.concat(out).length).toBe(1280);
  });

  it('surfaces typed TTSProviderError on Deepgram Aura HTTP 429', async () => {
    const auraServer = await startMockAuraServer((_req, res) => {
      res.writeHead(429, { 'Content-Type': 'text/plain' });
      res.end('Rate limit exceeded');
    });
    cleanups.push(auraServer.close);

    const aura = new DeepgramAuraTTSAdapter({
      apiKey: 'dg-aura-key',
      baseUrl: auraServer.baseUrl,
    });

    let caught: unknown;
    try {
      for await (const _ of aura.synthesizeStream(chunksFromArray(['Hello.']))) {
        // none
      }
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TTSProviderError);
    expect((caught as TTSProviderError).statusCode).toBe(429);
    expect((caught as TTSProviderError).retryable).toBe(true);
  });

  it('uses primary Fish Audio when healthy and emits tts_ttfa metric', async () => {
    const fishServer = await startMockFishServer({ audioByteFill: 0x22 });
    const auraServer = await startMockAuraServer();
    cleanups.push(fishServer.close, auraServer.close);

    const metrics: VoiceMetricsEvent[] = [];
    const router = new ResilientTTSRouter({
      primary: new FishAudioTTSAdapter({ apiKey: 'fish', wsUrl: fishServer.wsUrl }),
      fallback: new DeepgramAuraTTSAdapter({ apiKey: 'dg', baseUrl: auraServer.baseUrl }),
      ttfaTimeoutMs: 1000,
      onMetrics: (m) => metrics.push(m),
    });

    const out: Buffer[] = [];
    for await (const buf of router.synthesizeStream(chunksFromArray(['Primary works.']), {
      turnId: 'turn-1',
    })) {
      out.push(buf);
    }

    expect(Buffer.concat(out)).toEqual(Buffer.alloc(640, 0x22));
    expect(auraServer.requests).toHaveLength(0);
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      type: 'tts_ttfa',
      provider: 'fish-audio',
      turnId: 'turn-1',
    });
  });

  it('falls back seamlessly to Deepgram Aura-2 on Fish Audio 429 and replays all text chunks', async () => {
    const fishServer = await startMockFishServer({ rejectStatusCode: 429 });
    const auraServer = await startMockAuraServer();
    cleanups.push(fishServer.close, auraServer.close);

    const metrics: VoiceMetricsEvent[] = [];
    const router = new ResilientTTSRouter({
      primary: new FishAudioTTSAdapter({ apiKey: 'fish', wsUrl: fishServer.wsUrl }),
      fallback: new DeepgramAuraTTSAdapter({ apiKey: 'dg', baseUrl: auraServer.baseUrl }),
      ttfaTimeoutMs: 1000,
      onMetrics: (m) => metrics.push(m),
    });

    const out: Buffer[] = [];
    for await (const buf of router.synthesizeStream(
      chunksFromArray(['OAuth migration ', 'finished yesterday.']),
      { turnId: 'turn-429', meetingId: 'mtg-1' },
    )) {
      out.push(buf);
    }

    expect(Buffer.concat(out)).toEqual(Buffer.alloc(640, 0x5a));
    expect(auraServer.requests).toHaveLength(1);
    expect(auraServer.requests[0]!.body).toEqual({ text: 'OAuth migration finished yesterday.' });

    const fallbackMetric = metrics.find((m) => m.type === 'tts_fallback');
    expect(fallbackMetric).toMatchObject({
      type: 'tts_fallback',
      fromProvider: 'fish-audio',
      toProvider: 'deepgram-aura',
      reason: 'rate_limit',
      statusCode: 429,
      turnId: 'turn-429',
      meetingId: 'mtg-1',
    });
  });

  it('falls back seamlessly to Deepgram Aura-2 when Fish Audio exceeds ttfaTimeoutMs, replaying buffered + remaining chunks', async () => {
    const fishServer = await startMockFishServer({ delayAudioMs: 400 });
    const auraServer = await startMockAuraServer();
    cleanups.push(fishServer.close, auraServer.close);

    const metrics: VoiceMetricsEvent[] = [];
    const router = new ResilientTTSRouter({
      primary: new FishAudioTTSAdapter({ apiKey: 'fish', wsUrl: fishServer.wsUrl }),
      fallback: new DeepgramAuraTTSAdapter({ apiKey: 'dg', baseUrl: auraServer.baseUrl }),
      ttfaTimeoutMs: 100,
      onMetrics: (m) => metrics.push(m),
    });

    // Chunk 1 arrives immediately (buffered by primary), chunk 2 arrives after timeout (pulled by fallback)
    const out: Buffer[] = [];
    for await (const buf of router.synthesizeStream(
      chunksFromArray(['Hello team. ', 'All tests are green.'], 60),
      { turnId: 'turn-timeout' },
    )) {
      out.push(buf);
    }

    expect(auraServer.requests).toHaveLength(2);
    expect(auraServer.requests[0]!.body).toEqual({ text: 'Hello team.' });
    expect(auraServer.requests[1]!.body).toEqual({ text: 'All tests are green.' });
    expect(Buffer.concat(out).length).toBe(1280);

    const fallbackMetric = metrics.find((m) => m.type === 'tts_fallback');
    expect(fallbackMetric).toMatchObject({
      type: 'tts_fallback',
      fromProvider: 'fish-audio',
      toProvider: 'deepgram-aura',
      reason: 'timeout',
      turnId: 'turn-timeout',
    });
  });

  it('does NOT trigger fallback when caller aborts via AbortSignal', async () => {
    const fishServer = await startMockFishServer({ delayAudioMs: 300 });
    const auraServer = await startMockAuraServer();
    cleanups.push(fishServer.close, auraServer.close);

    const metrics: VoiceMetricsEvent[] = [];
    const router = new ResilientTTSRouter({
      primary: new FishAudioTTSAdapter({ apiKey: 'fish', wsUrl: fishServer.wsUrl }),
      fallback: new DeepgramAuraTTSAdapter({ apiKey: 'dg', baseUrl: auraServer.baseUrl }),
      ttfaTimeoutMs: 500,
      onMetrics: (m) => metrics.push(m),
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);

    const out: Buffer[] = [];
    for await (const buf of router.synthesizeStream(chunksFromArray(['Aborted turn.']), {
      signal: ac.signal,
    })) {
      out.push(buf);
    }

    expect(out).toHaveLength(0);
    expect(auraServer.requests).toHaveLength(0);
    expect(metrics.some((m) => m.type === 'tts_fallback')).toBe(false);
  });

  it('cools down primary provider after HTTP 402 billing failure and skips it on subsequent turns', async () => {
    const auraServer = await startMockAuraServer();
    cleanups.push(auraServer.close);

    let primaryAttempts = 0;
    const billingFailPrimary = {
      name: 'fish-audio',
      synthesizeStream(): AsyncIterable<Buffer> {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              primaryAttempts += 1;
              throw new Error('Unexpected server response: 402');
            },
          }),
        };
      },
    };

    const router = new ResilientTTSRouter({
      primary: billingFailPrimary,
      fallback: new DeepgramAuraTTSAdapter({ apiKey: 'dg', baseUrl: auraServer.baseUrl }),
      ttfaTimeoutMs: 500,
      authBillingCooldownMs: 60_000,
    });

    const out1: Buffer[] = [];
    for await (const buf of router.synthesizeStream(chunksFromArray(['First turn.']))) {
      out1.push(buf);
    }
    const out2: Buffer[] = [];
    for await (const buf of router.synthesizeStream(chunksFromArray(['Second turn.']))) {
      out2.push(buf);
    }

    expect(primaryAttempts).toBe(1);
    expect(out1.length).toBeGreaterThan(0);
    expect(out2.length).toBeGreaterThan(0);
    expect(auraServer.requests).toHaveLength(2);
  });

  it('does not trigger auth/billing cooldown when an explicit 500 error message happens to contain "402"', async () => {
    const auraServer = await startMockAuraServer();
    cleanups.push(auraServer.close);

    let primaryAttempts = 0;
    const transientPrimary = {
      name: 'fish-audio',
      synthesizeStream(): AsyncIterable<Buffer> {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              primaryAttempts += 1;
              const err = new Error('Internal server error on request 402123') as Error & {
                statusCode?: number;
              };
              err.statusCode = 500;
              throw err;
            },
          }),
        };
      },
    };

    const router = new ResilientTTSRouter({
      primary: transientPrimary,
      fallback: new DeepgramAuraTTSAdapter({ apiKey: 'dg', baseUrl: auraServer.baseUrl }),
      ttfaTimeoutMs: 500,
      authBillingCooldownMs: 60_000,
    });

    for await (const _ of router.synthesizeStream(chunksFromArray(['Turn 1.']))) {
      // consume
    }
    for await (const _ of router.synthesizeStream(chunksFromArray(['Turn 2.']))) {
      // consume
    }

    expect(primaryAttempts).toBe(2);
    expect(auraServer.requests).toHaveLength(2);
  });

  it('aborts promptly when signal fires while upstream textChunks iterator is stalled', async () => {
    const auraServer = await startMockAuraServer();
    cleanups.push(auraServer.close);

    const hangingPrimary = {
      name: 'fish-audio',
      async *synthesizeStream(textChunks: AsyncIterable<string>): AsyncIterable<Buffer> {
        for await (const _chunk of textChunks) {
          yield Buffer.alloc(640, 1);
        }
      },
    };

    const router = new ResilientTTSRouter({
      primary: hangingPrimary,
      fallback: new DeepgramAuraTTSAdapter({ apiKey: 'dg', baseUrl: auraServer.baseUrl }),
      ttfaTimeoutMs: 2_000,
    });

    function stalledText(): AsyncIterable<string> {
      return {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<string>>(() => {
              // intentionally never resolves
            }),
        }),
      };
    }

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const started = Date.now();

    const out: Buffer[] = [];
    for await (const buf of router.synthesizeStream(stalledText(), { signal: ac.signal })) {
      out.push(buf);
    }

    expect(Date.now() - started).toBeLessThan(500);
    expect(out).toHaveLength(0);
    expect(auraServer.requests).toHaveLength(0);
  });
});

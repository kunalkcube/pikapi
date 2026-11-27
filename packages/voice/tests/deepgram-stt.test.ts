import * as net from 'node:net';
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { DeepgramSTTAdapter } from '../src/deepgram-stt.js';
import type {
  FinalUtteranceEvent,
  InterimTranscriptEvent,
  SpeechStartedEvent,
  STTReconnectingEvent,
  UtteranceEndEvent,
  VoiceMetricsEvent,
} from '../src/types.js';

async function startMockDeepgramServer(): Promise<{
  wss: WebSocketServer;
  url: string;
  connections: Array<{ socket: WebSocket; req: IncomingMessage }>;
  close: () => Promise<void>;
}> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const connections: Array<{ socket: WebSocket; req: IncomingMessage }> = [];

  wss.on('connection', (socket, req) => {
    connections.push({ socket, req });
  });

  await new Promise<void>((resolve) => {
    wss.once('listening', () => resolve());
  });

  const addr = wss.address();
  if (typeof addr !== 'object' || addr === null) {
    throw new Error('Expected address object');
  }

  return {
    wss,
    url: `ws://127.0.0.1:${addr.port}/v1/listen`,
    connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close(() => resolve());
      }),
  };
}

describe('DeepgramSTTAdapter', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('connects with exact Deepgram query params and Token auth header, parses VAD/diarized transcripts, and sends audio + KeepAlive', async () => {
    const server = await startMockDeepgramServer();
    cleanups.push(server.close);

    const receivedFrames: Array<{ isBinary: boolean; data: Buffer | string }> = [];
    server.wss.on('connection', (socket) => {
      socket.on('message', (data, isBinary) => {
        receivedFrames.push({
          isBinary,
          data: isBinary ? Buffer.from(data as Buffer) : (data as Buffer).toString('utf8'),
        });
      });
    });

    const stt = new DeepgramSTTAdapter({
      apiKey: 'dg-secret-key',
      baseUrl: server.url,
      keepAliveIntervalMs: 40,
    });
    cleanups.push(() => stt.close());

    const speechStarted: SpeechStartedEvent[] = [];
    const interims: InterimTranscriptEvent[] = [];
    const finals: FinalUtteranceEvent[] = [];
    const utteranceEnds: UtteranceEndEvent[] = [];

    stt.on('speech_started', (e) => speechStarted.push(e));
    stt.on('interim_transcript', (e) => interims.push(e));
    stt.on('final_utterance', (e) => finals.push(e));
    stt.on('utterance_end', (e) => utteranceEnds.push(e));

    await stt.connect();

    expect(server.connections).toHaveLength(1);
    const { socket: serverSocket, req } = server.connections[0]!;

    expect(req.headers.authorization).toBe('Token dg-secret-key');
    const parsedUrl = new URL(req.url ?? '', 'http://127.0.0.1');
    expect(parsedUrl.pathname).toBe('/v1/listen');
    expect(parsedUrl.searchParams.get('model')).toBe('nova-3');
    expect(parsedUrl.searchParams.get('encoding')).toBe('linear16');
    expect(parsedUrl.searchParams.get('sample_rate')).toBe('16000');
    expect(parsedUrl.searchParams.get('channels')).toBe('1');
    expect(parsedUrl.searchParams.get('diarize')).toBe('true');
    expect(parsedUrl.searchParams.get('interim_results')).toBe('true');
    expect(parsedUrl.searchParams.get('utterance_end_ms')).toBe('1000');
    expect(parsedUrl.searchParams.get('vad_events')).toBe('true');
    expect(parsedUrl.searchParams.get('punctuate')).toBe('true');
    expect(parsedUrl.searchParams.get('smart_format')).toBe('true');

    // Send audio PCM buffer
    const pcm = Buffer.alloc(640, 0x11);
    stt.sendAudio(pcm);

    // Emit SpeechStarted, interim Results, final Results, UtteranceEnd from mock Deepgram
    serverSocket.send(JSON.stringify({ type: 'SpeechStarted', timestamp: 1.25 }));

    serverSocket.send(
      JSON.stringify({
        type: 'Results',
        start: 1.3,
        duration: 0.4,
        is_final: false,
        speech_final: false,
        channel: {
          alternatives: [
            {
              transcript: 'Kunal did the',
              confidence: 0.85,
              words: [
                { word: 'kunal', start: 1.3, end: 1.5, speaker: 1 },
                { word: 'did', start: 1.5, end: 1.6, speaker: 1 },
                { word: 'the', start: 1.6, end: 1.7, speaker: 0 },
              ],
            },
          ],
        },
      }),
    );

    serverSocket.send(
      JSON.stringify({
        type: 'Results',
        start: 1.3,
        duration: 1.1,
        is_final: true,
        speech_final: true,
        channel: {
          alternatives: [
            {
              transcript: 'Kunal, did the OAuth migration finish?',
              confidence: 0.97,
              words: [
                { word: 'Kunal,', start: 1.3, end: 1.55, speaker: 2 },
                { word: 'did', start: 1.55, end: 1.7, speaker: 2 },
                { word: 'the', start: 1.7, end: 1.8, speaker: 2 },
                { word: 'OAuth', start: 1.8, end: 2.05, speaker: 2 },
                { word: 'migration', start: 2.05, end: 2.25, speaker: 2 },
                { word: 'finish?', start: 2.25, end: 2.4, speaker: 2 },
              ],
            },
          ],
        },
      }),
    );

    serverSocket.send(JSON.stringify({ type: 'UtteranceEnd', last_word_end: 2.4 }));

    // Wait enough time for KeepAlive frame during silence
    await new Promise((r) => setTimeout(r, 90));

    expect(speechStarted).toEqual([{ timestampMs: 1250 }]);
    expect(interims).toEqual([
      {
        text: 'Kunal did the',
        speakerIndex: 1,
        startedAtMs: 1300,
        confidence: 0.85,
      },
    ]);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      text: 'Kunal, did the OAuth migration finish?',
      speakerIndex: 2,
      startedAtMs: 1300,
      endedAtMs: 2400,
      confidence: 0.97,
    });
    expect(finals[0]?.words).toHaveLength(6);
    expect(utteranceEnds).toEqual([{ lastWordEndMs: 2400 }]);

    const binaryFrames = receivedFrames.filter((f) => f.isBinary);
    expect(binaryFrames).toHaveLength(1);
    expect(binaryFrames[0]!.data).toEqual(pcm);

    const keepAliveFrames = receivedFrames.filter(
      (f) => !f.isBinary && f.data === JSON.stringify({ type: 'KeepAlive' }),
    );
    expect(keepAliveFrames.length).toBeGreaterThanOrEqual(1);
  });

  it('automatically reconnects with exponential backoff after forced unexpected disconnect, and stops after close()', async () => {
    const server = await startMockDeepgramServer();
    cleanups.push(server.close);

    const metrics: VoiceMetricsEvent[] = [];
    const reconnects: STTReconnectingEvent[] = [];
    let connectedCount = 0;

    const stt = new DeepgramSTTAdapter({
      apiKey: 'dg-secret-key',
      baseUrl: server.url,
      keepAliveIntervalMs: 0,
      reconnectBaseDelayMs: 25,
      reconnectMaxDelayMs: 100,
      random: () => 0.5,
      meetingId: 'meeting-123',
      onMetrics: (m) => metrics.push(m),
    });

    stt.on('connected', () => {
      connectedCount += 1;
    });
    stt.on('reconnecting', (ev) => reconnects.push(ev));

    await stt.connect();
    expect(connectedCount).toBe(1);
    expect(server.connections).toHaveLength(1);

    // Force unexpected server drop
    server.connections[0]!.socket.terminate();

    // Wait for reconnect
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for reconnect')), 2000);
      stt.once('connected', () => {
        clearTimeout(deadline);
        resolve();
      });
    });

    expect(connectedCount).toBe(2);
    expect(server.connections).toHaveLength(2);
    expect(reconnects).toHaveLength(1);
    expect(reconnects[0]!.attempt).toBe(1);
    expect(metrics.some((m) => m.type === 'stt_reconnect' && m.attempt === 1)).toBe(true);

    // Clean close must NOT trigger reconnect
    await stt.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(server.connections).toHaveLength(2);
    expect(reconnects).toHaveLength(1);
  });

  it('aborts an in-flight connect() promptly when close() is called before WebSocket handshake finishes', async () => {
    // Raw TCP server that accepts connections but never sends an HTTP upgrade response
    const sockets = new Set<net.Socket>();
    const tcpServer = net.createServer((sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = tcpServer.address() as net.AddressInfo;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const sock of sockets) {
            sock.destroy();
          }
          tcpServer.close(() => resolve());
        }),
    );

    const stt = new DeepgramSTTAdapter({
      apiKey: 'dg-secret-key',
      baseUrl: `ws://127.0.0.1:${addr.port}/v1/listen`,
      connectTimeoutMs: 10_000,
      keepAliveIntervalMs: 0,
    });

    const startedAt = Date.now();
    const connectPromise = stt.connect();
    await new Promise((r) => setTimeout(r, 40));
    await stt.close();

    await expect(connectPromise).rejects.toThrow(/closed before connection opened/i);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
  });
});

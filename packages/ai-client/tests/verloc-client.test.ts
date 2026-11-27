import { describe, expect, it } from 'vitest';
import {
  AIGatewayError,
  AIGatewayResponseError,
  FAIL_CLOSED_CLEF_DECISION,
  VerlocClient,
  type ChatStreamChunk,
} from '../src/index.js';

function createSseStream(chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

describe('VerlocClient', () => {
  it('POST /v1/systemone sends Content-Encoding: identity, omits stream, and parses structured JSON answers', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const client = new VerlocClient({
      baseUrl: 'http://192.168.31.142:8787/v1/',
      apiKey: 'test-verloc-key',
      fetch: async (input, init) => {
        capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        capturedInit = init;
        return new Response(
          JSON.stringify({
            model: 'cf/clef',
            answers: [
              '```json\n{"addressed":"yes","confidence":0.93,"tier":"tier1_grounded_fact","channel":"voice"}\n```',
            ],
            usage: { input_tokens: 120, output_tokens: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const result = await client.evaluateClef({
      state: { speaker: 'Priya', latest_utterance: 'Kunal, status on OAuth?' },
      questions: ['Addressed?', 'Tier?', 'Channel?'],
    });

    expect(capturedUrl).toBe('http://192.168.31.142:8787/v1/systemone');
    expect(capturedInit?.method).toBe('POST');

    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Content-Encoding']).toBe('identity');
    expect(headers['Authorization']).toBe('Bearer test-verloc-key');

    const body = JSON.parse(capturedInit?.body as string) as Record<string, unknown>;
    expect(body['model']).toBe('cf/clef');
    expect('stream' in body).toBe(false);

    expect(result.decision).toEqual({
      addressed: 'yes',
      confidence: 0.93,
      tier: 'tier1_grounded_fact',
      channel: 'voice',
    });
  });

  it('parses multi-question string answers and probabilities array cleanly', async () => {
    const client = new VerlocClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            model: 'cf/clef',
            answers: ['yes', 'tier2_commitment_or_approval', 'meet_chat'],
            probabilities: [0.89, 0.84, 0.91],
          }),
          { status: 200 },
        ),
    });

    const result = await client.evaluateClef({
      state: { latest_utterance: 'Can Kunal ship this by Friday?' },
      questions: ['Q1', 'Q2', 'Q3'],
    });

    expect(result.decision.addressed).toBe('yes');
    expect(result.decision.confidence).toBe(0.89);
    expect(result.decision.tier).toBe('tier2_commitment_or_approval');
    expect(result.decision.channel).toBe('meet_chat');
    expect(result.decision.probabilities).toEqual({ q0: 0.89, q1: 0.84, q2: 0.91 });
  });

  it('fails closed to silent on System One non-2xx, invalid JSON, ambiguous answer, addressed=no, and timeout', async () => {
    const http500Client = new VerlocClient({
      fetch: async () => new Response('upstream failure', { status: 502 }),
    });
    expect((await http500Client.evaluateClef({ state: {}, questions: ['Q1'] })).decision).toEqual(
      FAIL_CLOSED_CLEF_DECISION,
    );

    const invalidJsonClient = new VerlocClient({
      fetch: async () => new Response('not-json', { status: 200 }),
    });
    expect(
      (await invalidJsonClient.evaluateClef({ state: {}, questions: ['Q1'] })).decision,
    ).toEqual(FAIL_CLOSED_CLEF_DECISION);

    const ambiguousClient = new VerlocClient({
      fetch: async () =>
        new Response(
          JSON.stringify({ answers: ['maybe'], confidence: 0.99 }),
          { status: 200 },
        ),
    });
    expect(
      (await ambiguousClient.evaluateClef({ state: {}, questions: ['Q1'] })).decision,
    ).toEqual(FAIL_CLOSED_CLEF_DECISION);

    // addressed='no' must force channel='silent' even if channel answer says 'voice'
    const notAddressedVoiceClient = new VerlocClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            answers: ['no', 'tier1_grounded_fact', 'voice'],
            probabilities: [0.95, 0.9, 0.85],
          }),
          { status: 200 },
        ),
    });
    const notAddressedRes = await notAddressedVoiceClient.evaluateClef({
      state: {},
      questions: ['Q1', 'Q2', 'Q3'],
    });
    expect(notAddressedRes.decision.addressed).toBe('no');
    expect(notAddressedRes.decision.channel).toBe('silent');

    const timeoutClient = new VerlocClient({
      systemOneTimeoutMs: 15,
      fetch: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    });
    const timeoutResult = await timeoutClient.evaluateClef({ state: {}, questions: ['Q1'] });
    expect(timeoutResult.decision).toEqual(FAIL_CLOSED_CLEF_DECISION);
    expect(timeoutResult.fallbackReason).toContain('timed out');
  });

  it('streams SSE token deltas across arbitrary CRLF, multi-byte UTF-8 boundaries, and trailing EOF without newline', async () => {
    const encoder = new TextEncoder();
    const emojiPayload =
      'data: {"choices":[{"delta":{"content":"Dr. Patel reviewed 🚀 v1.5! "}}]}\r\n\r\n' +
      'data: {"choices":[{"delta":{"content":"Ready for demo."},"finish_reason":"stop"}]}'; // no trailing newline!
    const bytes = encoder.encode(emojiPayload);
    // Find the 4-byte UTF-8 rocket emoji and split directly through its middle byte!
    const rocketIdx = bytes.findIndex((b) => b === 0xf0);
    expect(rocketIdx).toBeGreaterThan(0);

    const chunk1 = bytes.slice(0, rocketIdx + 2);
    const chunk2 = bytes.slice(rocketIdx + 2);

    const client = new VerlocClient({
      apiKey: 'k',
      fetch: async () =>
        new Response(createSseStream([chunk1, chunk2]), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    });

    const events: ChatStreamChunk[] = [];
    for await (const item of client.streamChat({
      messages: [{ role: 'user', content: 'Update?' }],
    })) {
      events.push(item);
    }

    const sentences = events
      .filter((e): e is Extract<ChatStreamChunk, { type: 'sentence' }> => e.type === 'sentence')
      .map((e) => e.sentence);
    const done = events.find((e): e is Extract<ChatStreamChunk, { type: 'done' }> => e.type === 'done');

    expect(sentences).toEqual(['Dr. Patel reviewed 🚀 v1.5!', 'Ready for demo.']);
    expect(done?.fullText).toBe('Dr. Patel reviewed 🚀 v1.5! Ready for demo.');
    expect(done?.finishReason).toBe('stop');
  });

  it('throws AIGatewayError on SSE-embedded error events and aborts fetch when consumer breaks early', async () => {
    const errClient = new VerlocClient({
      fetch: async () =>
        new Response(
          createSseStream([
            'data: {"error":{"message":"upstream overloaded","code":503}}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
    });

    await expect(async () => {
      for await (const _ of errClient.streamChat({
        messages: [{ role: 'user', content: 'Hi' }],
      })) {
        // drain
      }
    }).rejects.toBeInstanceOf(AIGatewayError);

    let aborted = false;
    const cancelClient = new VerlocClient({
      fetch: async (_url, init) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(
              enc.encode('data: {"choices":[{"delta":{"content":"First sentence. "}}]}\n\n'),
            );
            controller.enqueue(
              enc.encode('data: {"choices":[{"delta":{"content":"Second sentence. "}}]}\n\n'),
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const received: string[] = [];
    for await (const chunk of cancelClient.streamChat({
      messages: [{ role: 'user', content: 'Stream' }],
    })) {
      if (chunk.type === 'sentence') {
        received.push(chunk.sentence);
        break;
      }
    }
    expect(received).toEqual(['First sentence.']);
    expect(aborted).toBe(true);
  });

  it('does NOT retry 400/401/403 or aborted calls, and retries 503 with capped Retry-After', async () => {
    for (const status of [400, 401, 403]) {
      let calls = 0;
      const client = new VerlocClient({
        maxRetries: 3,
        retryBaseDelayMs: 1,
        fetch: async () => {
          calls++;
          return new Response(`err ${status}`, { status });
        },
      });
      await expect(
        client.completeChat({ messages: [{ role: 'user', content: 'hi' }] }),
      ).rejects.toBeInstanceOf(AIGatewayError);
      expect(calls).toBe(1);
    }

    // Caller-aborted signal must not retry
    let abortCalls = 0;
    const controller = new AbortController();
    controller.abort();
    const abortClient = new VerlocClient({
      maxRetries: 3,
      retryBaseDelayMs: 1,
      fetch: async () => {
        abortCalls++;
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    await expect(
      abortClient.completeChat({
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(abortCalls).toBe(0);

    // 503 with huge Retry-After is capped to maxRetryDelayMs and retries cleanly
    let retryCalls = 0;
    const retryClient = new VerlocClient({
      maxRetries: 2,
      retryBaseDelayMs: 1,
      maxRetryDelayMs: 10,
      fetch: async () => {
        retryCalls++;
        if (retryCalls === 1) {
          return new Response('busy', { status: 503, headers: { 'Retry-After': '120' } });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        );
      },
    });
    const res = await retryClient.completeChat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(retryCalls).toBe(2);
    expect(res.content).toBe('recovered');
  });

  it('batches embeddings, sorts by index, retries on 429/5xx, and rejects duplicate/invalid embedding indices', async () => {
    const calls: Array<{ input: string[]; model: string }> = [];
    let attemptForFirstBatch = 0;

    const client = new VerlocClient({
      embeddingBatchSize: 2,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      fetch: async (_url, init) => {
        const body = JSON.parse(init?.body as string) as { input: string[]; model: string };
        calls.push(body);

        if (body.input[0] === 'chunk-0' && attemptForFirstBatch === 0) {
          attemptForFirstBatch++;
          return new Response('rate limited', { status: 429 });
        }

        const data = body.input
          .map((text, idx) => ({
            index: idx,
            embedding: Array.from({ length: 1024 }, () => Number(text.replace('chunk-', '')) + 0.5),
          }))
          .reverse();

        return new Response(JSON.stringify({ model: body.model, data }), { status: 200 });
      },
    });

    const vectors = await client.embed(['chunk-0', 'chunk-1', 'chunk-2']);
    expect(vectors).toHaveLength(3);
    expect(vectors[0]![0]).toBe(0.5);
    expect(vectors[1]![0]).toBe(1.5);
    expect(vectors[2]![0]).toBe(2.5);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.model).toBe('vl/voyage/voyage-4-large');
    expect(await client.embed([])).toEqual([]);

    const duplicateIndexClient = new VerlocClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: [
              { index: 0, embedding: [0.1, 0.2] },
              { index: 0, embedding: [0.3, 0.4] },
            ],
          }),
          { status: 200 },
        ),
    });
    await expect(duplicateIndexClient.embed(['a', 'b'])).rejects.toBeInstanceOf(
      AIGatewayResponseError,
    );
  });

  it('supports non-streaming completeChat with synthesis model override and captures reasoning_content', async () => {
    let capturedModel = '';
    const client = new VerlocClient({
      fetch: async (_url, init) => {
        const body = JSON.parse(init?.body as string) as { model: string; stream: boolean };
        capturedModel = body.model;
        expect(body.stream).toBe(false);
        return new Response(
          JSON.stringify({
            id: 'chat-1',
            model: body.model,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Summary text.',
                  reasoning_content: 'internal reasoning',
                },
                finish_reason: 'stop',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const res = await client.completeChat({
      model: client.models.synthesis,
      messages: [{ role: 'user', content: 'Summarize call' }],
    });
    expect(capturedModel).toBe('wb/zai-org/GLM-5.3');
    expect(res.content).toBe('Summary text.');
    expect(res.reasoningContent).toBe('internal reasoning');
  });

  it('parses native Cloudflare System One named object-map noul and choice answers', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const client = new VerlocClient({
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
        const state = capturedBody['state'] as Record<string, unknown>;
        const rawUtterance = state['latest_utterance'];
        const text = typeof rawUtterance === 'string' ? rawUtterance : '';
        if (text.includes('Kunal')) {
          return new Response(
            JSON.stringify({
              model: 'cf/clef',
              answers: {
                addressed: { type: 'noul', noul: 0.9571 },
                tier: {
                  type: 'choice',
                  choice: 'tier1_grounded_fact',
                  confidence: 0.9259,
                  probabilities: {
                    tier1_grounded_fact: 0.9259,
                    tier2_commitment_or_approval: 0.05,
                    tier3_sensitive_or_off_limits: 0.0241,
                  },
                },
                channel: {
                  type: 'choice',
                  choice: 'voice',
                  confidence: 0.9232,
                  probabilities: { voice: 0.9232, meet_chat: 0.05, silent: 0.0268 },
                },
              },
              usage: { input_tokens: 180, output_tokens: 0 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            model: 'cf/clef',
            answers: {
              addressed: { type: 'noul', noul: 0.0997 },
              tier: { type: 'choice', choice: 'tier1_grounded_fact', confidence: 0.7 },
              channel: { type: 'choice', choice: 'silent', confidence: 0.88 },
            },
          }),
          { status: 200 },
        );
      },
    });

    const questions = {
      addressed: { type: 'noul' as const, instructions: 'Is Kunal directly addressed?' },
      tier: {
        type: 'choice' as const,
        instructions: 'Select tier.',
        criteria: {
          tier1_grounded_fact: 'Grounded fact or greeting',
          tier2_commitment_or_approval: 'Commitment or approval',
          tier3_sensitive_or_off_limits: 'Sensitive',
        },
      },
      channel: {
        type: 'choice' as const,
        instructions: 'Select channel.',
        criteria: { voice: 'Speak', meet_chat: 'Chat', silent: 'Stay silent' },
      },
    };

    const addressedRes = await client.evaluateClef({
      state: { latest_utterance: 'Hello, Kunal.' },
      questions,
    });
    expect(capturedBody?.['questions']).toEqual(questions);
    expect(addressedRes.decision).toEqual({
      addressed: 'yes',
      confidence: 0.9571,
      tier: 'tier1_grounded_fact',
      channel: 'voice',
      probabilities: {
        addressed_yes: 0.9571,
        tier_tier1_grounded_fact: 0.9259,
        tier_tier2_commitment_or_approval: 0.05,
        tier_tier3_sensitive_or_off_limits: 0.0241,
        channel_voice: 0.9232,
        channel_meet_chat: 0.05,
        channel_silent: 0.0268,
      },
    });

    const unaddressedRes = await client.evaluateClef({
      state: { latest_utterance: 'Hello.' },
      questions,
    });
    expect(unaddressedRes.decision.addressed).toBe('no');
    expect(unaddressedRes.decision.confidence).toBeCloseTo(0.9003, 4);
    expect(unaddressedRes.decision.channel).toBe('silent');
  });

  it('forwards reasoningEffort as reasoning_effort in completeChat and streamChat', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const client = new VerlocClient({
      fetch: async (_url, init) => {
        const body = JSON.parse(init?.body as string) as Record<string, unknown>;
        bodies.push(body);
        if (body['stream']) {
          return new Response(
            createSseStream([
              'data: {"choices":[{"delta":{"content":"Hi there."},"finish_reason":"stop"}]}\n\n',
              'data: [DONE]\n\n',
            ]),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chat-2',
            model: body['model'],
            choices: [{ message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
          }),
          { status: 200 },
        );
      },
    });

    await client.completeChat({
      messages: [{ role: 'user', content: 'Hi' }],
      reasoningEffort: 'low',
    });
    for await (const _ of client.streamChat({
      messages: [{ role: 'user', content: 'Hi' }],
      reasoningEffort: 'low',
    })) {
      // drain
    }

    expect(bodies[0]?.['reasoning_effort']).toBe('low');
    expect(bodies[1]?.['reasoning_effort']).toBe('low');
  });
});

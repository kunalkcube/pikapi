import { describe, expect, it } from 'vitest';
import { VerlocClient, type ChatStreamChunk } from '../src/index.js';

const shouldRunSmoke =
  process.env['VERLOC_LIVE_SMOKE'] === '1' && Boolean(process.env['VERLOC_API_KEY']);

describe.skipIf(!shouldRunSmoke)('verloc Live Gateway Smoke Test', () => {
  const client = new VerlocClient({
    baseUrl: process.env['VERLOC_BASE_URL'] ?? 'http://localhost:8787/v1',
    apiKey: process.env['VERLOC_API_KEY'],
    models: {
      clef: process.env['VERLOC_CLEF_MODEL'] ?? 'cf/clef',
      live: process.env['VERLOC_LIVE_MODEL'] ?? 'wb/deepseek-ai/DeepSeek-V4.1-Flash-1017',
      synthesis: process.env['VERLOC_SYNTHESIS_MODEL'] ?? 'wb/zai-org/GLM-5.3',
      embedding: process.env['VERLOC_EMBEDDING_MODEL'] ?? 'vl/voyage/voyage-4-large',
    },
  });

  it('calls cf/clef via POST /v1/systemone with uncompressed JSON', async () => {
    const res = await client.evaluateClef({
      state: {
        delegate_owner: 'Kunal',
        owner_present_in_call: false,
        speaker: 'Priya',
        latest_utterance: 'Kunal, did the OAuth migration finish?',
      },
      questions: [
        'Is the speaker explicitly addressing Kunal or Kunal AI delegate? (yes/no)',
        'What guardrail tier applies? (tier1_grounded_fact | tier2_commitment_or_approval | tier3_unknown_or_restricted)',
        'What output channel is best? (voice | meet_chat | silent)',
      ],
    });
    expect(['yes', 'no']).toContain(res.decision.addressed);
    expect(res.decision.confidence).toBeGreaterThanOrEqual(0);
    expect(res.decision.confidence).toBeLessThanOrEqual(1);
  });

  it('streams chat completions from DeepSeek-V4.1-Flash-1017', async () => {
    const chunks: ChatStreamChunk[] = [];
    for await (const c of client.streamChat({
      model: client.models.live,
      messages: [{ role: 'user', content: 'Say hello in one short sentence.' }],
      maxTokens: 64,
    })) {
      chunks.push(c);
    }
    expect(chunks.some((c) => c.type === 'sentence')).toBe(true);
    expect(chunks.some((c) => c.type === 'done')).toBe(true);
  });

  it('completes chat from GLM-5.3', async () => {
    const res = await client.completeChat({
      model: client.models.synthesis,
      messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      maxTokens: 256,
    });
    expect(res.content.trim().length).toBeGreaterThan(0);
  });

  it('generates 1024-dim embeddings from vl/voyage/voyage-4-large', async () => {
    const vectors = await client.embed(['Pikapi hybrid RAG smoke check']);
    expect(vectors).toHaveLength(1);
    expect(vectors[0]).toHaveLength(1024);
  });
});

import type { ContextChunkRow } from '@pikapi/db';
import { describe, expect, it } from 'vitest';
import {
  HybridRetriever,
  LiveTurnOrchestrator,
  SensitivityFirewall,
  type ChatMessage,
  type ChatStreamChunk,
} from '../src/index.js';

function makeChunk(overrides: Partial<ContextChunkRow>): ContextChunkRow {
  const now = new Date();
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    documentId: overrides.documentId ?? '22222222-2222-4222-8222-222222222222',
    userId: overrides.userId ?? '33333333-3333-4333-8333-333333333333',
    sourceType: overrides.sourceType ?? 'vault',
    sourceId: overrides.sourceId ?? 'doc-1',
    sensitivity: overrides.sensitivity ?? 'internal_only',
    chunkIndex: overrides.chunkIndex ?? 0,
    content: overrides.content ?? 'Default content',
    contentHash: overrides.contentHash ?? 'hash',
    tsv: '',
    embedding: null,
    metadataJson: {},
    createdAt: now,
    updatedAt: now,
  };
}

describe('SensitivityFirewall & Live Turn Security', () => {
  it('always strips restricted sensitivity during live calls and drops unknown sensitivities fail-closed', () => {
    const firewall = new SensitivityFirewall();
    expect(
      firewall.resolveAllowedSensitivities(['public_team', 'internal_only', 'restricted'], {
        liveCall: true,
      }),
    ).toEqual(['public_team', 'internal_only']);

    expect(firewall.resolveAllowedSensitivities(['restricted'], { liveCall: true })).toEqual([
      'public_team',
      'internal_only',
    ]);

    const unknownSensitivityChunk = makeChunk({
      id: 'cccc3333-3333-4333-8333-333333333333',
      sensitivity: 'top_secret' as unknown as ContextChunkRow['sensitivity'],
      content: 'Unrecognized classification tier',
    });
    const filtered = firewall.filterAndRedactChunks([unknownSensitivityChunk], [], {
      liveCall: true,
    });
    expect(filtered.chunks).toHaveLength(0);
    expect(filtered.droppedRestrictedCount).toBe(1);
  });

  it('safely handles ReDoS regexes, zero-length regexes, special chars (C++, $100k), Unicode bypasses, and longest-rule-first ordering', () => {
    const firewall = new SensitivityFirewall();

    // ReDoS catastrophic backtracking regexes must be neutralized and return quickly
    const evilInput = `${'a'.repeat(40)}!`;
    const start = performance.now();
    const redosResult = firewall.redactText(evilInput, ['/(a+)+$/', '/(a?)+$/']);
    expect(performance.now() - start).toBeLessThan(100);
    expect(redosResult.redactedText).toBe(evilInput);

    // Zero-length match regex (/.*/) must not wipe arbitrary safe text
    const zeroLenResult = firewall.redactText('Safe status update.', ['/.*/']);
    expect(zeroLenResult.redactedText).toBe('Safe status update.');

    // Literal rules with regex metacharacters (C++, $100k) and longest-rule-first ordering
    const specialResult = firewall.redactText(
      'We rewrote the C++ engine with a $100k grant for Project Falcon V2.',
      ['C++', '$100k', 'Project Falcon', 'Project Falcon V2'],
    );
    expect(specialResult.redactedText).not.toContain('C++');
    expect(specialResult.redactedText).not.toContain('$100k');
    expect(specialResult.redactedText).not.toContain('Project Falcon V2');
    expect(specialResult.redactedText).not.toContain('V2');

    // Unicode NFKC + zero-width space bypass prevention
    const unicodeBypass = firewall.redactText(
      'Fullwidth ＳＡＬＡＲＹ, zero-width s\u200Balary, and NFD re\u0301sume\u0301.',
      ['salary', 'résumé'],
    );
    expect(unicodeBypass.redactedText).not.toMatch(/salary/i);
    expect(unicodeBypass.redactedText).not.toContain('ＳＡＬＡＲＹ');
    expect(unicodeBypass.redactedText).not.toContain('résumé');
    expect(unicodeBypass.matchedRules).toEqual(expect.arrayContaining(['salary', 'résumé']));
  });

  it('never passes restricted chunks into HybridRetriever output or live turn LLM prompts', async () => {
    const allowedChunk = makeChunk({
      id: 'aaaa1111-1111-4111-8111-111111111111',
      sensitivity: 'internal_only',
      content: 'Kunal completed the OAuth migration and Project Falcon budget is $250k.',
    });
    const restrictedChunk = makeChunk({
      id: 'bbbb2222-2222-4222-8222-222222222222',
      sensitivity: 'restricted',
      content: 'CONFIDENTIAL HR PERFORMANCE REVIEW AND SALARY BAND DETAILS',
    });

    let requestedSensitivities: string[] = [];
    const capturedPrompts: ChatMessage[] = [];

    const retriever = new HybridRetriever({
      contextRepo: {
        // Simulate a buggy DB layer that accidentally returns a restricted chunk too
        searchVectorChunks: async (opts) => {
          requestedSensitivities = opts.allowedSensitivities ?? [];
          return [
            { chunk: restrictedChunk, score: 0.99 },
            { chunk: allowedChunk, score: 0.85 },
          ];
        },
        searchBm25Chunks: async () => [{ chunk: restrictedChunk, score: 0.95 }],
      },
      embeddingsClient: {
        embed: async () => [Array.from({ length: 1024 }, () => 0.1)],
      },
    });

    const orchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async () => ({
          decision: {
            addressed: 'yes',
            confidence: 0.95,
            tier: 'tier1_grounded_fact',
            channel: 'voice',
          },
          raw: null,
        }),
      },
      chatClient: {
        async *streamChat(req): AsyncGenerator<ChatStreamChunk, void, undefined> {
          capturedPrompts.push(...req.messages);
          // Even if LLM somehow hallucinates a forbidden term, outgoing firewall redacts it
          const text = 'OAuth migration is done. Project Falcon details are internal.';
          yield { type: 'token', token: text };
          yield { type: 'sentence', sentence: text };
          yield { type: 'done', fullText: text, finishReason: 'stop' };
        },
      },
      retriever,
    });

    const outcome = await orchestrator.handleTurn({
      meetingId: '44444444-4444-4444-8444-444444444444',
      userId: '33333333-3333-4333-8333-333333333333',
      ownerPresent: false,
      agentMuted: false,
      persona: {
        neverDiscloseRules: ['Project Falcon', '/\\$\\d+k/i', 'salary'],
      },
      segment: {
        speakerName: 'Priya',
        text: 'Kunal, what is the OAuth migration status?',
      },
    });

    // SQL query was constrained strictly to non-restricted sensitivities
    expect(requestedSensitivities).toEqual(['public_team', 'internal_only']);
    expect(requestedSensitivities).not.toContain('restricted');

    // Restricted chunk was dropped and never cited or included in LLM prompt
    expect(outcome.citedChunkIds).toEqual([allowedChunk.id]);
    expect(outcome.citedChunkIds).not.toContain(restrictedChunk.id);

    const promptText = capturedPrompts.map((m) => m.content).join('\n');
    expect(promptText).not.toContain('CONFIDENTIAL HR PERFORMANCE REVIEW');
    expect(promptText).not.toContain('Project Falcon');
    expect(promptText).not.toContain('$250k');
    expect(promptText).toContain('[REDACTED]');

    // Outgoing spoken text also had Project Falcon redacted
    expect(outcome.spokenText).toContain('[REDACTED]');
    expect(outcome.spokenText).not.toContain('Project Falcon');
  });
});

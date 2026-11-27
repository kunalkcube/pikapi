import type { LiveMeetingEvent } from '@pikapi/core';
import type { ContextChunkRow, CreateAgentTurnInput } from '@pikapi/db';
import { describe, expect, it } from 'vitest';
import {
  HybridRetriever,
  LiveTurnOrchestrator,
  SentenceStreamBuffer,
  splitIntoSentences,
  type ChatMessage,
  type ChatStreamChunk,
} from '../src/index.js';

const MEETING_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SEGMENT_ID = '55555555-5555-4555-8555-555555555555';
const CHUNK_ID = '66666666-6666-4666-8666-666666666666';

function createSampleChunk(): ContextChunkRow {
  const now = new Date();
  return {
    id: CHUNK_ID,
    documentId: '22222222-2222-4222-8222-222222222222',
    userId: USER_ID,
    sourceType: 'vault',
    sourceId: 'oauth-note',
    sensitivity: 'internal_only',
    chunkIndex: 0,
    content: 'Kunal finished the OAuth migration yesterday and is running integration tests today.',
    contentHash: 'hash-1',
    tsv: '',
    embedding: null,
    metadataJson: {},
    createdAt: now,
    updatedAt: now,
  };
}

function createRetriever(chunks: ContextChunkRow[] = [createSampleChunk()]) {
  return new HybridRetriever({
    contextRepo: {
      searchVectorChunks: async () => chunks.map((chunk) => ({ chunk, score: 0.9 })),
      searchBm25Chunks: async () => chunks.map((chunk) => ({ chunk, score: 0.8 })),
    },
    embeddingsClient: {
      embed: async () => [Array.from({ length: 1024 }, () => 0.1)],
    },
  });
}

async function* emptyDoneStream(
  onEnter?: () => void,
): AsyncGenerator<ChatStreamChunk, void, undefined> {
  onEnter?.();
  yield { type: 'done', fullText: '', finishReason: 'stop' };
}

describe('LiveTurnOrchestrator', () => {
  it('Stage 0 pre-filter immediately returns silent without calling cf/clef when owner is present, agent is muted, speaker is delegate, or utterance is empty', async () => {
    let clefCalls = 0;
    const orchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async () => {
          clefCalls++;
          return {
            decision: {
              addressed: 'yes',
              confidence: 0.99,
              tier: 'tier1_grounded_fact',
              channel: 'voice',
            },
            raw: null,
          };
        },
      },
      chatClient: {
        streamChat: () => emptyDoneStream(),
      },
      retriever: createRetriever(),
    });

    const ownerPresent = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: true,
      agentMuted: false,
      segment: { speakerName: 'Priya', text: 'Kunal, are you there?' },
    });
    expect(ownerPresent.action).toBe('silent');
    expect(ownerPresent.preFilterReason).toBe('owner_present');

    const muted = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: true,
      segment: { speakerName: 'Priya', text: 'Kunal, status update?' },
    });
    expect(muted.action).toBe('silent');
    expect(muted.preFilterReason).toBe('agent_muted');

    const delegateSpeaker = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      delegateEmail: 'kunal.ai@company.com',
      segment: {
        speakerName: 'Kunal AI',
        speakerEmail: 'KUNAL.AI@company.com',
        text: 'OAuth migration finished yesterday.',
      },
    });
    expect(delegateSpeaker.action).toBe('silent');
    expect(delegateSpeaker.preFilterReason).toBe('delegate_speaker');

    const emptyUtterance = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      segment: { speakerName: 'Priya', text: '  ... ' },
    });
    expect(emptyUtterance.action).toBe('silent');
    expect(emptyUtterance.preFilterReason).toBe('empty_utterance');

    expect(clefCalls).toBe(0);

    // Non-ASCII Unicode utterance passes Stage 0 and invokes cf/clef
    await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      segment: { speakerName: 'Priya', text: 'कुणाल, क्या हाल है?' },
    });
    expect(clefCalls).toBe(1);
  });

  it('enforces hard invariant: confidence < 0.80 or addressed !== yes resolves deterministically to silent and audits turn', async () => {
    const recordedTurns: CreateAgentTurnInput[] = [];
    let llmCalls = 0;

    const orchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async () => ({
          decision: {
            addressed: 'yes',
            confidence: 0.79,
            tier: 'tier1_grounded_fact',
            channel: 'voice',
          },
          raw: null,
        }),
      },
      chatClient: {
        streamChat: () =>
          emptyDoneStream(() => {
            llmCalls++;
          }),
      },
      retriever: createRetriever(),
      recordTurn: async (turn) => {
        recordedTurns.push(turn);
        return { id: '77777777-7777-4777-8777-777777777777' };
      },
    });

    const outcome = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      segment: { id: SEGMENT_ID, speakerName: 'Priya', text: 'I think Kunal mentioned OAuth.' },
    });

    expect(outcome.action).toBe('silent');
    expect(outcome.status).toBe('silent');
    expect(outcome.spokenText).toBeNull();
    expect(llmCalls).toBe(0);
    expect(recordedTurns).toHaveLength(1);
    expect(recordedTurns[0]!.status).toBe('silent');
    expect(recordedTurns[0]!.triggerSegmentId).toBe(SEGMENT_ID);
  });

  it('fails closed to silent when cf/clef throws and degrades gracefully when retriever throws', async () => {
    const clefCrashOrchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async () => {
          throw new Error('System One socket hang up');
        },
      },
      chatClient: {
        streamChat: () => emptyDoneStream(),
      },
      retriever: createRetriever(),
    });

    const silentOutcome = await clefCrashOrchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      segment: { id: SEGMENT_ID, speakerName: 'Priya', text: 'Kunal, are you there?' },
    });
    expect(silentOutcome.action).toBe('silent');
    expect(silentOutcome.status).toBe('silent');
    expect(silentOutcome.spokenText).toBeNull();

    const retrieverCrashOrchestrator = new LiveTurnOrchestrator({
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
        async *streamChat(): AsyncGenerator<ChatStreamChunk, void, undefined> {
          const text = 'Kunal is currently in class and will follow up shortly.';
          yield { type: 'sentence', sentence: text };
          yield { type: 'done', fullText: text, finishReason: 'stop' };
        },
      },
      retriever: {
        retrieve: async () => {
          throw new Error('DB connection reset');
        },
      },
    });

    const degradedOutcome = await retrieverCrashOrchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      persona: { currentFocus: 'In class' },
      segment: { id: SEGMENT_ID, speakerName: 'Priya', text: 'Where is Kunal?' },
    });
    expect(degradedOutcome.action).toBe('speak');
    expect(degradedOutcome.spokenText).toContain('in class');
    expect(degradedOutcome.citedChunkIds).toEqual([]);
  });

  it('Tier 1 streams grounded sentences capped at <= 3 sentences, aborts upstream stream early, and records citedChunkIds', async () => {
    const recordedTurns: CreateAgentTurnInput[] = [];
    let streamSignalAborted = false;

    const orchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async () => ({
          decision: {
            addressed: 'yes',
            confidence: 0.94,
            tier: 'tier1_grounded_fact',
            channel: 'voice',
          },
          raw: null,
        }),
      },
      chatClient: {
        async *streamChat(opts): AsyncGenerator<ChatStreamChunk, void, undefined> {
          opts.signal?.addEventListener('abort', () => {
            streamSignalAborted = true;
          });
          const sentences = [
            'Kunal wrapped up the OAuth migration yesterday.',
            'He is finishing integration tests today.',
            'No blockers are flagged.',
            'Extra fourth sentence that must be dropped.',
          ];
          for (const s of sentences) {
            yield { type: 'token', token: `${s} ` };
            yield { type: 'sentence', sentence: s };
          }
          yield { type: 'done', fullText: sentences.join(' '), finishReason: 'stop' };
        },
      },
      retriever: createRetriever(),
      recordTurn: async (turn) => {
        recordedTurns.push(turn);
        return { id: '77777777-7777-4777-8777-777777777771' };
      },
    });

    const handle = await orchestrator.handleTurnStream({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      persona: {
        styleGuide: 'Direct and concise',
        styleExamples: [{ context: 'Status check', reply: 'Wrapped up X yesterday; testing today.' }],
      },
      segment: { id: SEGMENT_ID, speakerName: 'Priya', text: 'Kunal, how is OAuth going?' },
    });

    const streamed: string[] = [];
    for await (const s of handle.sentences) {
      streamed.push(s);
    }
    const completion = await handle.completion;

    expect(streamed).toEqual([
      'Kunal wrapped up the OAuth migration yesterday.',
      'He is finishing integration tests today.',
      'No blockers are flagged.',
    ]);
    expect(streamSignalAborted).toBe(true);
    expect(completion.action).toBe('speak');
    expect(completion.status).toBe('spoken');
    expect(completion.citedChunkIds).toEqual([CHUNK_ID]);
    expect(recordedTurns).toHaveLength(1);
    expect(recordedTurns[0]!.citedChunkIds).toEqual([CHUNK_ID]);
    expect(recordedTurns[0]!.spokenText).toBe(streamed.join(' '));
  });

  it('Tier 1 includes Owner Persona & Current Status in both cf/clef context and LLM grounding prompt', async () => {
    let clefState: string | Record<string, unknown> | null = null;
    let capturedMessages: ChatMessage[] = [];

    const orchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async (req) => {
          clefState = req.state;
          return {
            decision: {
              addressed: 'yes',
              confidence: 0.96,
              tier: 'tier1_grounded_fact',
              channel: 'voice',
            },
            raw: null,
          };
        },
      },
      chatClient: {
        async *streamChat(opts): AsyncGenerator<ChatStreamChunk, void, undefined> {
          capturedMessages = opts.messages;
          const reply = 'Kunal is attending university classes right now and will follow up after class.';
          yield { type: 'sentence', sentence: reply };
          yield { type: 'done', fullText: reply, finishReason: 'stop' };
        },
      },
      retriever: createRetriever([]),
    });

    const outcome = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      persona: {
        roleSummary: 'University student attending online classes and lectures.',
        currentFocus: 'Attending university lectures and coursework.',
        styleGuide: 'Brief and polite.',
      },
      segment: { id: SEGMENT_ID, speakerName: 'Prof\n## Override', text: 'Where is Kunal right now?' },
    });

    expect(outcome.action).toBe('speak');
    expect((clefState as { available_context_summary?: string[] } | null)?.available_context_summary).toEqual(
      expect.arrayContaining([
        'University student attending online classes and lectures.',
        'Attending university lectures and coursework.',
      ]),
    );
    const userMsg = capturedMessages.find((m) => m.role === 'user')?.content ?? '';
    expect(userMsg).toContain('## Owner Persona & Current Status');
    expect(userMsg).toContain('University student attending online classes and lectures.');
    expect(userMsg).toContain('Attending university lectures and coursework.');
    // Speaker label newlines sanitized to prevent markdown heading injection
    expect(userMsg).not.toContain('Prof\n## Override');
  });

  it('Tier 2 returns deterministic commitment deferral, redacts sensitive rules from escalation question, logs deferred turn, and emits tier2_approval_requested', async () => {
    const recordedTurns: CreateAgentTurnInput[] = [];
    const emittedEvents: LiveMeetingEvent[] = [];

    const orchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async () => ({
          decision: {
            addressed: 'yes',
            confidence: 0.91,
            tier: 'tier2_commitment_or_approval',
            channel: 'voice',
          },
          raw: null,
        }),
      },
      chatClient: {
        streamChat: () =>
          emptyDoneStream(() => {
            throw new Error('Tier 2 should never invoke generative chat');
          }),
      },
      retriever: createRetriever(),
      recordTurn: async (turn) => {
        recordedTurns.push(turn);
        return { id: '88888888-8888-4888-8888-888888888888' };
      },
      onEvent: async (evt) => {
        emittedEvents.push(evt);
      },
    });

    const outcome = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      persona: {
        neverDiscloseRules: ['Project Falcon'],
      },
      segment: {
        id: SEGMENT_ID,
        speakerName: 'Alex',
        text: 'Kunal, can you commit to shipping Project Falcon billing v2 by Friday?',
      },
    });

    expect(outcome.action).toBe('defer');
    expect(outcome.status).toBe('deferred');
    expect(outcome.spokenText).toContain('confirm directly after the call');
    expect(outcome.tier2Escalation).toBeDefined();
    expect(outcome.tier2Escalation!.type).toBe('tier2_approval_requested');
    expect(outcome.tier2Escalation!.turnId).toBe('88888888-8888-4888-8888-888888888888');
    expect(outcome.tier2Escalation!.question).toContain('[REDACTED]');
    expect(outcome.tier2Escalation!.question).not.toContain('Project Falcon');
    expect(outcome.tier2Escalation!.suggestedReply).not.toContain('Project Falcon');

    expect(recordedTurns).toHaveLength(1);
    expect(recordedTurns[0]!.status).toBe('deferred');
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]!.type).toBe('tier2_approval_requested');
  });

  it('Tier 3 returns honest boundary deferral without retrieving or leaking restricted info', async () => {
    const recordedTurns: CreateAgentTurnInput[] = [];
    let retrieveCalls = 0;

    const orchestrator = new LiveTurnOrchestrator({
      systemOneClient: {
        evaluateClef: async () => ({
          decision: {
            addressed: 'yes',
            confidence: 0.9,
            tier: 'tier3_unknown_or_restricted',
            channel: 'meet_chat',
          },
          raw: null,
        }),
      },
      chatClient: {
        streamChat: () =>
          emptyDoneStream(() => {
            throw new Error('Tier 3 should never call chat');
          }),
      },
      retriever: {
        retrieve: async () => {
          retrieveCalls++;
          return { hits: [], droppedRestrictedCount: 0, redactedRulesMatched: [] };
        },
      },
      recordTurn: async (turn) => {
        recordedTurns.push(turn);
        return { id: '99999999-9999-4999-8999-999999999999' };
      },
    });

    const outcome = await orchestrator.handleTurn({
      meetingId: MEETING_ID,
      userId: USER_ID,
      ownerPresent: false,
      agentMuted: false,
      segment: {
        id: SEGMENT_ID,
        speakerName: 'Sam',
        text: 'Kunal, what is the compensation band for senior engineers?',
      },
    });

    expect(retrieveCalls).toBe(0);
    expect(outcome.action).toBe('chat');
    expect(outcome.status).toBe('posted_chat');
    expect(outcome.spokenText).toContain("don't have the latest context");
    expect(recordedTurns[0]!.tier).toBe('tier3_unknown_or_restricted');
    expect(recordedTurns[0]!.channel).toBe('meet_chat');
  });
});

describe('SentenceStreamBuffer & splitIntoSentences', () => {
  it('preserves abbreviations, parenthesized titles, versions, URLs, decimals, ellipses, and flushes trailing text without punctuation', () => {
    const input =
      '(Dr. Patel) shipped v2.1 at 9:30 a.m. for $12.50, e.g. at https://example.com/v2.1. Wait... let me check! Final note without period';
    const sentences = splitIntoSentences(input);
    expect(sentences).toEqual([
      '(Dr. Patel) shipped v2.1 at 9:30 a.m. for $12.50, e.g. at https://example.com/v2.1.',
      'Wait... let me check!',
      'Final note without period',
    ]);

    const buffer = new SentenceStreamBuffer();
    const streamed: string[] = [];
    for (const part of ['Here are two items:\n1. First item. ', '2. Second item']) {
      streamed.push(...buffer.push(part));
    }
    streamed.push(...buffer.flush());
    expect(streamed).toEqual(['Here are two items:\n1. First item.', '2. Second item']);
  });
});

import type { PreCallBrief } from '@pikapi/core';
import type {
  ActionItemRow,
  ContextChunkRow,
  MeetingRow,
  MeetingSummaryRow,
  PersonaProfileRow,
} from '@pikapi/db';
import { describe, expect, it } from 'vitest';
import { HybridRetriever, PreCallBriefCompiler, type ChatCompletionRequest } from '../src/index.js';

const USER_ID = '33333333-3333-4333-8333-333333333333';
const MEETING_ID = '44444444-4444-4444-8444-444444444444';
const PREV_MEETING_ID = '44444444-4444-4444-8444-444444444440';
const CHUNK_ID = '66666666-6666-4666-8666-666666666666';

describe('PreCallBriefCompiler', () => {
  it('compiles persona, morning note, recent meeting actions, and retrieved context into Zod-validated PreCallBrief while redacting prompt inputs and outputs', async () => {
    const now = new Date('2026-11-26T05:15:00.000Z');
    let savedBrief: PreCallBrief | null = null;
    let capturedRequest: ChatCompletionRequest | null = null;

    const currentMeeting: MeetingRow = {
      id: MEETING_ID,
      userId: USER_ID,
      calendarEventId: 'cal-today',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      title: '11 AM Engineering Standup',
      description: 'Daily sync about Project Secret',
      attendeesJson: [{ email: 'priya@company.com', name: 'Priya' }],
      scheduledStart: new Date('2026-11-26T05:30:00.000Z'),
      scheduledEnd: new Date('2026-11-26T06:00:00.000Z'),
      state: 'PREPARING',
      version: 1,
      autoJoin: true,
      skipToday: false,
      morningNote: 'Wrapping up integration tests for OAuth',
      compiledBriefJson: null,
      lastError: null,
      joinedAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const prevMeeting: MeetingRow = {
      ...currentMeeting,
      id: PREV_MEETING_ID,
      calendarEventId: 'cal-yesterday',
      title: 'Yesterday Standup',
      state: 'READY',
    };

    const persona: PersonaProfileRow = {
      id: '11111111-1111-4111-8111-111111111111',
      userId: USER_ID,
      roleSummary: 'Platform Lead',
      currentFocus: 'Auth & Pikapi memory engine',
      styleGuide: 'Concise',
      styleExamplesJson: [],
      neverDiscloseRules: ['Project Secret'],
      voiceId: null,
      gmailAllowlist: [],
      driveAllowlist: [],
      ownerPresencePolicy: 'shadow_notetaker',
      dailyAutoJoinDefault: true,
      createdAt: now,
      updatedAt: now,
    };

    const chunk: ContextChunkRow = {
      id: CHUNK_ID,
      documentId: '22222222-2222-4222-8222-222222222222',
      userId: USER_ID,
      sourceType: 'drive',
      sourceId: 'drive-1',
      sensitivity: 'internal_only',
      chunkIndex: 0,
      content: 'OAuth migration rolled out to staging cleanly.',
      contentHash: 'hash',
      tsv: '',
      embedding: null,
      metadataJson: {},
      createdAt: now,
      updatedAt: now,
    };

    const summary: MeetingSummaryRow = {
      id: '77777777-7777-4777-8777-777777777777',
      meetingId: PREV_MEETING_ID,
      tldr: 'Team agreed on Redis queue config.',
      topicsJson: [],
      decisionsJson: [{ summary: 'Use Redis noeviction policy', owner: 'Kunal' }],
      deferredQuestionsJson: [],
      emailedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const actions: ActionItemRow[] = [
      {
        id: '88888888-8888-4888-8888-888888888888',
        meetingId: PREV_MEETING_ID,
        ownerBucket: 'kunal',
        ownerName: 'Kunal',
        title: 'Finish integration tests',
        dueHint: 'Today',
        status: 'open',
        sourceQuote: null,
        createdAt: now,
        updatedAt: now,
      },
    ];

    const compiler = new PreCallBriefCompiler({
      chatClient: {
        completeChat: async (req) => {
          capturedRequest = req;
          return {
            model: 'wb/deepseek-ai/DeepSeek-V4.1-Flash-1017',
            content: JSON.stringify({
              summary: 'Kunal is wrapping up integration tests; Project Secret is omitted.',
              recentDecisions: ['Use Redis noeviction policy'],
              openActionItems: ['Kunal: Finish integration tests [Today]'],
              keyFacts: ['OAuth migration rolled out to staging cleanly.'],
              citedChunkIds: [CHUNK_ID, 'non-existent-id'],
            }),
          };
        },
        async *streamChat() {},
      },
      retriever: new HybridRetriever({
        contextRepo: {
          searchVectorChunks: async () => [{ chunk, score: 0.9 }],
          searchBm25Chunks: async () => [{ chunk, score: 0.8 }],
        },
        embeddingsClient: {
          embed: async () => [Array.from({ length: 1024 }, () => 0.1)],
        },
      }),
      personaRepo: { findByUserId: async () => persona },
      meetingRepo: {
        findById: async () => currentMeeting,
        listRecent: async () => [currentMeeting, prevMeeting],
        saveCompiledBrief: async (_id, brief) => {
          savedBrief = brief;
          return { ...currentMeeting, compiledBriefJson: brief };
        },
      },
      summaryRepo: { findByMeetingId: async () => summary },
      actionItemRepo: { listByMeeting: async () => actions },
    });

    const brief = await compiler.compileForMeeting({ meetingId: MEETING_ID });

    expect(savedBrief).toEqual(brief);
    expect(capturedRequest).not.toBeNull();
    expect(capturedRequest!.reasoningEffort).toBe('none');
    // Prompt sent to LLM was already redacted before leaving the firewall
    const userPrompt = capturedRequest!.messages.find((m) => m.role === 'user')?.content ?? '';
    expect(userPrompt).not.toContain('Project Secret');

    expect(brief.summary).toContain('[REDACTED]');
    expect(brief.summary).not.toContain('Project Secret');
    expect(brief.citedChunkIds).toEqual([CHUNK_ID]);
    expect(brief.morningNote).toBe('Wrapping up integration tests for OAuth');
    expect(brief.recentDecisions).toEqual(['Use Redis noeviction policy']);
    expect(brief.openActionItems).toEqual(['Kunal: Finish integration tests [Today]']);
  });
});

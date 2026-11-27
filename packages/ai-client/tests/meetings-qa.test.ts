import { describe, expect, it, vi } from 'vitest';
import type { ContextChunkRow } from '@pikapi/db';
import {
  DEFAULT_SYNTHESIS_MODEL,
  HybridRetriever,
  MeetingsQAService,
  type ChatCompletionRequest,
} from '../src/index.js';

const USER_ID = '33333333-3333-4333-8333-333333333333';
const MEETING_1_ID = '44444444-4444-4444-8444-444444444441';
const MEETING_2_ID = '44444444-4444-4444-8444-444444444442';

function makeMeetingChunk(params: {
  id: string;
  meetingId: string;
  meetingTitle: string;
  speakerName: string;
  startedAtMs: number;
  content: string;
}): ContextChunkRow {
  const now = new Date('2026-11-26T12:00:00.000Z');
  return {
    id: params.id,
    documentId: `doc-${params.id}`,
    userId: USER_ID,
    sourceType: 'meeting',
    sourceId: `meeting:${params.meetingId}:transcript:0`,
    sensitivity: 'internal_only',
    chunkIndex: 0,
    content: params.content,
    contentHash: `hash-${params.id}`,
    tsv: '',
    embedding: null,
    metadataJson: {
      kind: 'transcript',
      meetingId: params.meetingId,
      meetingTitle: params.meetingTitle,
      speakerName: params.speakerName,
      startedAtMs: params.startedAtMs,
    },
    createdAt: now,
    updatedAt: now,
  };
}

describe('MeetingsQAService', () => {
  it('supports single-meeting Q&A with exact transcript citations and fallback transcript search', async () => {
    const requests: ChatCompletionRequest[] = [];

    const retriever = new HybridRetriever({
      contextRepo: {
        searchVectorChunks: async () => [],
        searchBm25Chunks: async () => [],
      },
      embeddingsClient: {
        embed: async () => [Array.from({ length: 1024 }, () => 0.1)],
      },
    });

    const qa = new MeetingsQAService({
      chatClient: {
        completeChat: vi.fn(async (req: ChatCompletionRequest) => {
          requests.push(req);
          return {
            model: req.model ?? DEFAULT_SYNTHESIS_MODEL,
            content: [
              '```json',
              JSON.stringify({
                answer:
                  'Priya confirmed the staging canary passed at 03:15 with p95 latency at 980ms.',
                citations: [
                  {
                    evidenceIndex: 1,
                    quote: 'Staging canary passed all checks with 980ms p95 latency.',
                  },
                ],
              }),
              '```',
            ].join('\n'),
          };
        }),
      },
      retriever,
      meetingRepo: {
        findById: async (id) =>
          id === MEETING_1_ID
            ? {
                id: MEETING_1_ID,
                userId: USER_ID,
                calendarEventId: 'ev-1',
                meetUrl: null,
                title: 'Morning Standup',
                description: null,
                attendeesJson: [],
                scheduledStart: new Date('2026-11-26T11:00:00.000Z'),
                scheduledEnd: new Date('2026-11-26T11:30:00.000Z'),
                state: 'READY',
                version: 1,
                autoJoin: true,
                skipToday: false,
                morningNote: null,
                compiledBriefJson: null,
                lastError: null,
                joinedAt: null,
                endedAt: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              }
            : null,
      },
      transcriptRepo: {
        listByMeeting: async () => [
          {
            id: 'seg-1',
            meetingId: MEETING_1_ID,
            speakerName: 'Priya',
            speakerEmail: 'priya@company.com',
            text: 'Staging canary passed all checks with 980ms p95 latency.',
            source: 'audio',
            startedAtMs: 195_000,
            endedAtMs: 201_000,
            isFinal: true,
            createdAt: new Date(),
          },
        ],
      },
    });

    const res = await qa.askAboutMeeting({
      userId: USER_ID,
      meetingId: MEETING_1_ID,
      question: 'What was the staging canary latency?',
    });

    expect(requests[0]?.model).toBe(DEFAULT_SYNTHESIS_MODEL);
    expect(requests[0]?.maxTokens).toBeGreaterThanOrEqual(2048);
    expect(requests[0]?.reasoningEffort).toBe('none');
    expect(res.answer).toContain('980ms');
    expect(res.citations).toHaveLength(1);
    expect(res.citations[0]).toEqual({
      meetingId: MEETING_1_ID,
      meetingTitle: 'Morning Standup',
      speakerName: 'Priya',
      timestampMs: 195_000,
      quote: 'Staging canary passed all checks with 980ms p95 latency.',
    });
  });

  it('supports cross-meeting Q&A filtering strictly to sourceType=meeting and citing exact meeting IDs & timestamps', async () => {
    const chunkM1 = makeMeetingChunk({
      id: '99999999-9999-4999-8999-999999999901',
      meetingId: MEETING_1_ID,
      meetingTitle: 'Tuesday Platform Sync',
      speakerName: 'Alex',
      startedAtMs: 420_000,
      content: '[07:00] Alex: Staging Redis OOM issue was caused by unbounded BullMQ completed jobs.',
    });
    const chunkM2 = makeMeetingChunk({
      id: '99999999-9999-4999-8999-999999999902',
      meetingId: MEETING_2_ID,
      meetingTitle: 'Wednesday Release Review',
      speakerName: 'Elena',
      startedAtMs: 910_000,
      content: '[15:10] Elena: We capped removeOnComplete at 100 and deployed the Redis fix to production.',
    });

    const searchCalls: Array<{ sourceTypes?: string[] }> = [];
    const retriever = new HybridRetriever({
      contextRepo: {
        searchVectorChunks: async (opts) => {
          searchCalls.push({ sourceTypes: opts.sourceTypes });
          return [
            { chunk: chunkM1, score: 0.92 },
            { chunk: chunkM2, score: 0.89 },
          ];
        },
        searchBm25Chunks: async (opts) => {
          searchCalls.push({ sourceTypes: opts.sourceTypes });
          return [
            { chunk: chunkM2, score: 0.94 },
            { chunk: chunkM1, score: 0.88 },
          ];
        },
      },
      embeddingsClient: {
        embed: async () => [Array.from({ length: 1024 }, () => 0.2)],
      },
    });

    const qa = new MeetingsQAService({
      chatClient: {
        completeChat: async () => ({
          model: DEFAULT_SYNTHESIS_MODEL,
          content: JSON.stringify({
            answer:
              'On Tuesday Alex traced the Redis OOM to unbounded BullMQ completed jobs, and on Wednesday Elena confirmed the removeOnComplete=100 fix shipped to production.',
            citations: [
              {
                evidenceIndex: 1,
                quote: 'Staging Redis OOM issue was caused by unbounded BullMQ completed jobs.',
              },
              {
                evidenceIndex: 2,
                quote: 'We capped removeOnComplete at 100 and deployed the Redis fix to production.',
              },
            ],
          }),
        }),
      },
      retriever,
    });

    const res = await qa.askAcrossMeetings({
      userId: USER_ID,
      question: 'What caused the Redis OOM and how did we fix it?',
    });

    expect(searchCalls.every((c) => c.sourceTypes?.length === 1 && c.sourceTypes[0] === 'meeting')).toBe(true);
    expect(res.citations).toHaveLength(2);
    expect(res.citations.map((c) => c.meetingId)).toContain(MEETING_1_ID);
    expect(res.citations.map((c) => c.meetingId)).toContain(MEETING_2_ID);
    expect(res.citations.find((c) => c.meetingId === MEETING_1_ID)?.timestampMs).toBe(420_000);
    expect(res.citations.find((c) => c.meetingId === MEETING_2_ID)?.timestampMs).toBe(910_000);
  });

  it('handles empty questions cleanly, enforces neverDiscloseRules redaction, and rejects hallucinated meeting citations', async () => {
    const chunkM1 = makeMeetingChunk({
      id: '99999999-9999-4999-8999-999999999911',
      meetingId: MEETING_1_ID,
      meetingTitle: 'Architecture Sync',
      speakerName: 'Alex',
      startedAtMs: 60_000,
      content: 'Project Falcon migration completed cleanly.',
    });

    const completeChat = vi.fn(async () => ({
      model: DEFAULT_SYNTHESIS_MODEL,
      content: JSON.stringify({
        answer: 'Project Falcon migration completed cleanly.',
        citations: [
          { evidenceIndex: 1, quote: 'Project Falcon migration completed cleanly.' },
          { meetingId: 'hallucinated-meeting-id', quote: 'Invented quote' },
        ],
      }),
    }));

    const qa = new MeetingsQAService({
      chatClient: { completeChat },
      retriever: new HybridRetriever({
        contextRepo: {
          searchVectorChunks: async () => [{ chunk: chunkM1, score: 0.9 }],
          searchBm25Chunks: async () => [],
        },
        embeddingsClient: {
          embed: async () => [Array.from({ length: 1024 }, () => 0.1)],
        },
      }),
      personaRepo: {
        findByUserId: async () => ({
          id: '11111111-1111-4111-8111-111111111111',
          userId: USER_ID,
          roleSummary: '',
          currentFocus: '',
          styleGuide: '',
          styleExamplesJson: [],
          neverDiscloseRules: ['Project Falcon'],
          voiceId: null,
          gmailAllowlist: [],
          driveAllowlist: [],
          ownerPresencePolicy: 'shadow_notetaker',
          dailyAutoJoinDefault: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
    });

    const emptyRes = await qa.askAboutMeeting({
      userId: USER_ID,
      meetingId: MEETING_1_ID,
      question: '   ',
    });
    expect(emptyRes.citations).toEqual([]);
    expect(completeChat).not.toHaveBeenCalled();

    const res = await qa.askAcrossMeetings({
      userId: USER_ID,
      question: 'What was the migration status?',
    });
    expect(res.answer).toContain('[REDACTED]');
    expect(res.answer).not.toContain('Project Falcon');
    expect(res.citations).toHaveLength(1);
    expect(res.citations[0]?.meetingId).toBe(MEETING_1_ID);
    expect(res.citations[0]?.quote).not.toContain('Project Falcon');
  });
});

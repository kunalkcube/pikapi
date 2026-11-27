import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SYNTHESIS_MODEL,
  HybridRetriever,
  IncrementalContextIndexer,
  LiveTurnOrchestrator,
  MeetingsQAService,
  PostCallSynthesizer,
  type ChatCompletionRequest,
  type ChatStreamChunk,
  type EmbeddingsClient,
} from '@pikapi/ai-client';
import type { ActionItemStatus, MeetingState } from '@pikapi/core';
import type {
  ActionItemRow,
  AgentTurnRow,
  ContextChunkRow,
  ContextDocumentRow,
  MeetingRow,
  MeetingSummaryRow,
  TranscriptSegmentRow,
  UserRow,
} from '@pikapi/db';
import { WorkspaceEmailer } from '@pikapi/google';
import { describe, expect, it, vi } from 'vitest';
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  PostCallPipelineService,
  SESSION_COOKIE_NAME,
  buildApp,
} from '../src/index.js';

const TEST_AUTH = {
  ownerEmail: 'kunal@company.com',
  ownerPassword: 'correct-horse-battery-staple',
  sessionSecret: 'test-session-secret-with-at-least-32-chars',
  cookieSecure: false,
};

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!setCookieHeader) return cookies;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    const firstPart = raw.split(';')[0];
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      cookies[firstPart.slice(0, eqIdx).trim()] = firstPart.slice(eqIdx + 1).trim();
    }
  }
  return cookies;
}

function createIntelligenceHarness(options: { gmailConnected?: boolean } = {}) {
  const now = new Date('2026-11-26T12:00:00.000Z');
  const userId = '33333333-3333-4333-8333-333333333333';
  const meeting1Id = '44444444-4444-4444-8444-444444444441';
  const meeting2Id = '44444444-4444-4444-8444-444444444442';
  const seg1Id = '55555555-5555-4555-8555-555555555501';
  const seg2Id = '55555555-5555-4555-8555-555555555502';
  const turn1Id = '66666666-6666-4666-8666-666666666601';

  const ownerUser: UserRow = {
    id: userId,
    email: TEST_AUTH.ownerEmail,
    delegateEmail: 'kunal.ai@company.com',
    displayName: 'Kunal',
    createdAt: now,
    updatedAt: now,
  };

  const meetingsMap = new Map<string, MeetingRow>([
    [
      meeting1Id,
      {
        id: meeting1Id,
        userId,
        calendarEventId: 'cal-event-1',
        meetUrl: 'https://meet.google.com/abc-defg-hij',
        title: 'Daily 11:00 AM Engineering Sync',
        description: 'Platform standup',
        attendeesJson: [
          { email: TEST_AUTH.ownerEmail, name: 'Kunal' },
          { email: 'priya@company.com', name: 'Priya' },
        ],
        scheduledStart: new Date('2026-11-26T11:00:00.000Z'),
        scheduledEnd: new Date('2026-11-26T11:30:00.000Z'),
        state: 'POST_PROCESSING',
        version: 4,
        autoJoin: true,
        skipToday: false,
        morningNote: 'Say I am reviewing OAuth tests.',
        compiledBriefJson: null,
        lastError: null,
        joinedAt: new Date('2026-11-26T11:00:05.000Z'),
        endedAt: new Date('2026-11-26T11:30:02.000Z'),
        createdAt: now,
        updatedAt: now,
      },
    ],
    [
      meeting2Id,
      {
        id: meeting2Id,
        userId,
        calendarEventId: 'cal-event-2',
        meetUrl: 'https://meet.google.com/xyz-uvwx-rst',
        title: 'Architecture Review',
        description: 'Search & Redis tuning',
        attendeesJson: [{ email: 'alex@company.com', name: 'Alex' }],
        scheduledStart: new Date('2026-11-25T15:00:00.000Z'),
        scheduledEnd: new Date('2026-11-25T15:45:00.000Z'),
        state: 'READY',
        version: 5,
        autoJoin: true,
        skipToday: false,
        morningNote: null,
        compiledBriefJson: null,
        lastError: null,
        joinedAt: null,
        endedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  ]);

  const transcriptsByMeeting = new Map<string, TranscriptSegmentRow[]>([
    [
      meeting1Id,
      [
        {
          id: seg1Id,
          meetingId: meeting1Id,
          speakerName: 'Priya',
          speakerEmail: 'priya@company.com',
          text: 'Kunal, did we ship the Redis rate limiter on staging yet?',
          source: 'audio',
          startedAtMs: 125_000,
          endedAtMs: 129_000,
          isFinal: true,
          createdAt: now,
        },
        {
          id: seg2Id,
          meetingId: meeting1Id,
          speakerName: 'Elena',
          speakerEmail: 'elena@company.com',
          text: 'Kunal, can you commit to finishing the SOC2 audit checklist by Friday?',
          source: 'audio',
          startedAtMs: 245_000,
          endedAtMs: 250_000,
          isFinal: true,
          createdAt: now,
        },
      ],
    ],
    [
      meeting2Id,
      [
        {
          id: randomUUID(),
          meetingId: meeting2Id,
          speakerName: 'Alex',
          speakerEmail: 'alex@company.com',
          text: 'We standardized on voyage-4-large 1024-dim embeddings with HNSW.',
          source: 'audio',
          startedAtMs: 310_000,
          endedAtMs: 316_000,
          isFinal: true,
          createdAt: now,
        },
      ],
    ],
  ]);

  const turnsById = new Map<string, AgentTurnRow>([
    [
      turn1Id,
      {
        id: turn1Id,
        meetingId: meeting1Id,
        triggerSegmentId: seg1Id,
        clefDecisionJson: {
          addressed: 'yes',
          confidence: 0.94,
          tier: 'tier1_grounded_fact',
          channel: 'voice',
        },
        tier: 'tier1_grounded_fact',
        channel: 'voice',
        spokenText: 'Yes, the Redis rate limiter shipped to staging yesterday.',
        citedChunkIds: [],
        status: 'spoken',
        userCorrection: null,
        correctedAt: null,
        createdAt: now,
      },
    ],
  ]);

  const summariesByMeeting = new Map<string, MeetingSummaryRow>();
  const actionItemsById = new Map<string, ActionItemRow>();
  const documents = new Map<string, ContextDocumentRow>();
  const chunksByDoc = new Map<string, ContextChunkRow[]>();
  const sentEmails: Array<{ to: string; subject: string; text: string }> = [];

  const userRepo = {
    findById: async (id: string) => (id === ownerUser.id ? ownerUser : null),
  };

  const meetingRepo = {
    findById: async (id: string) => meetingsMap.get(id) ?? null,
    transitionState: async (input: {
      id: string;
      expectedVersion: number;
      toState: MeetingState;
    }): Promise<MeetingRow> => {
      const existing = meetingsMap.get(input.id);
      if (!existing) throw new Error('Meeting not found');
      if (existing.version !== input.expectedVersion) {
        throw new Error('Optimistic lock error');
      }
      const updated: MeetingRow = {
        ...existing,
        state: input.toState,
        version: existing.version + 1,
        updatedAt: new Date(),
      };
      meetingsMap.set(updated.id, updated);
      return updated;
    },
  };

  const transcriptRepo = {
    findById: async (id: string) => {
      for (const segs of transcriptsByMeeting.values()) {
        const found = segs.find((s) => s.id === id);
        if (found) return found;
      }
      return null;
    },
    listByMeeting: async (meetingId: string) => transcriptsByMeeting.get(meetingId) ?? [],
  };

  const agentTurnRepo = {
    findById: async (id: string) => turnsById.get(id) ?? null,
    listByMeeting: async (meetingId: string) =>
      [...turnsById.values()].filter((t) => t.meetingId === meetingId),
    recordCorrection: async (id: string, userCorrection: string) => {
      const existing = turnsById.get(id);
      if (!existing) return null;
      const updated: AgentTurnRow = {
        ...existing,
        userCorrection,
        correctedAt: new Date(),
      };
      turnsById.set(id, updated);
      return updated;
    },
  };

  const summaryRepo = {
    findByMeetingId: async (meetingId: string) => summariesByMeeting.get(meetingId) ?? null,
    upsert: async (input: {
      meetingId: string;
      tldr: string;
      topicsJson?: MeetingSummaryRow['topicsJson'];
      decisionsJson?: MeetingSummaryRow['decisionsJson'];
      deferredQuestionsJson?: MeetingSummaryRow['deferredQuestionsJson'];
    }): Promise<MeetingSummaryRow> => {
      const existing = summariesByMeeting.get(input.meetingId);
      const row: MeetingSummaryRow = {
        id: existing?.id ?? randomUUID(),
        meetingId: input.meetingId,
        tldr: input.tldr,
        topicsJson: input.topicsJson ?? [],
        decisionsJson: input.decisionsJson ?? [],
        deferredQuestionsJson: input.deferredQuestionsJson ?? [],
        emailedAt: existing?.emailedAt ?? null,
        createdAt: existing?.createdAt ?? new Date(),
        updatedAt: new Date(),
      };
      summariesByMeeting.set(input.meetingId, row);
      return row;
    },
    markEmailed: async (meetingId: string, emailedAt: Date = new Date()) => {
      const existing = summariesByMeeting.get(meetingId);
      if (!existing) return null;
      const updated: MeetingSummaryRow = { ...existing, emailedAt, updatedAt: new Date() };
      summariesByMeeting.set(meetingId, updated);
      return updated;
    },
  };

  const actionItemRepo = {
    findById: async (id: string) => actionItemsById.get(id) ?? null,
    listByMeeting: async (meetingId: string) =>
      [...actionItemsById.values()].filter((a) => a.meetingId === meetingId),
    replaceForMeeting: async (
      meetingId: string,
      items: Array<{
        ownerBucket: 'kunal' | 'team';
        ownerName: string;
        title: string;
        dueHint?: string | null;
        status?: ActionItemStatus;
        sourceQuote?: string | null;
      }>,
    ): Promise<ActionItemRow[]> => {
      for (const [id, item] of actionItemsById.entries()) {
        if (item.meetingId === meetingId) actionItemsById.delete(id);
      }
      const created: ActionItemRow[] = items.map((item) => {
        const row: ActionItemRow = {
          id: randomUUID(),
          meetingId,
          ownerBucket: item.ownerBucket,
          ownerName: item.ownerName,
          title: item.title,
          dueHint: item.dueHint ?? null,
          status: item.status ?? 'open',
          sourceQuote: item.sourceQuote ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        actionItemsById.set(row.id, row);
        return row;
      });
      return created;
    },
    updateStatus: async (id: string, status: ActionItemStatus) => {
      const existing = actionItemsById.get(id);
      if (!existing) return null;
      const updated: ActionItemRow = { ...existing, status, updatedAt: new Date() };
      actionItemsById.set(id, updated);
      return updated;
    },
  };

  const contextRepo = {
    upsertDocument: async (input: {
      userId: string;
      sourceType: ContextDocumentRow['sourceType'];
      sourceId: string;
      title: string;
      sensitivity: ContextDocumentRow['sensitivity'];
      metadataJson?: Record<string, unknown>;
    }): Promise<ContextDocumentRow> => {
      const existing = [...documents.values()].find(
        (d) =>
          d.userId === input.userId &&
          d.sourceType === input.sourceType &&
          d.sourceId === input.sourceId,
      );
      const doc: ContextDocumentRow = {
        id: existing?.id ?? randomUUID(),
        userId: input.userId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        title: input.title,
        sensitivity: input.sensitivity,
        metadataJson: input.metadataJson ?? {},
        syncedAt: new Date(),
        createdAt: existing?.createdAt ?? new Date(),
        updatedAt: new Date(),
      };
      documents.set(doc.id, doc);
      return doc;
    },
    listChunksByDocument: async (docId: string) => chunksByDoc.get(docId) ?? [],
    replaceDocumentChunks: async (
      doc: ContextDocumentRow,
      inputs: Array<{
        chunkIndex: number;
        content: string;
        contentHash: string;
        embedding?: number[] | null;
        metadataJson?: Record<string, unknown>;
      }>,
    ): Promise<ContextChunkRow[]> => {
      const rows: ContextChunkRow[] = inputs.map((c) => ({
        id: randomUUID(),
        documentId: doc.id,
        userId: doc.userId,
        sourceType: doc.sourceType,
        sourceId: doc.sourceId,
        sensitivity: doc.sensitivity,
        chunkIndex: c.chunkIndex,
        content: c.content,
        contentHash: c.contentHash,
        tsv: '',
        embedding: c.embedding ?? null,
        metadataJson: c.metadataJson ?? {},
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
      chunksByDoc.set(doc.id, rows);
      return rows;
    },
    searchVectorChunks: async (opts: {
      userId: string;
      allowedSensitivities?: string[];
      sourceTypes?: string[];
      meetingIds?: string[];
      limit?: number;
    }) => {
      const allowed = new Set(opts.allowedSensitivities ?? ['public_team', 'internal_only']);
      const sourceTypes = opts.sourceTypes ? new Set(opts.sourceTypes) : null;
      const meetingIds = opts.meetingIds ? new Set(opts.meetingIds) : null;

      const filtered = [...chunksByDoc.values()]
        .flat()
        .filter((c) => c.userId === opts.userId && allowed.has(c.sensitivity))
        .filter((c) => (!sourceTypes ? true : sourceTypes.has(c.sourceType)))
        .filter((c) => {
          if (!meetingIds) return true;
          const mid = c.metadataJson['meetingId'];
          return typeof mid === 'string' && meetingIds.has(mid);
        });
      return filtered.slice(0, opts.limit ?? 10).map((chunk, i) => ({ chunk, score: 0.9 - i * 0.03 }));
    },
    searchBm25Chunks: async (opts: {
      userId: string;
      queryText: string;
      allowedSensitivities?: string[];
      sourceTypes?: string[];
      meetingIds?: string[];
      limit?: number;
    }) => {
      const allowed = new Set(opts.allowedSensitivities ?? ['public_team', 'internal_only']);
      const sourceTypes = opts.sourceTypes ? new Set(opts.sourceTypes) : null;
      const meetingIds = opts.meetingIds ? new Set(opts.meetingIds) : null;
      const tokens = opts.queryText
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2);

      const matched = [...chunksByDoc.values()]
        .flat()
        .filter((c) => c.userId === opts.userId && allowed.has(c.sensitivity))
        .filter((c) => (!sourceTypes ? true : sourceTypes.has(c.sourceType)))
        .filter((c) => {
          if (!meetingIds) return true;
          const mid = c.metadataJson['meetingId'];
          return typeof mid === 'string' && meetingIds.has(mid);
        })
        .map((chunk) => ({
          chunk,
          score: tokens.reduce(
            (acc, tok) => (chunk.content.toLowerCase().includes(tok) ? acc + 1 : acc),
            0,
          ),
        }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score);

      return matched.slice(0, opts.limit ?? 10);
    },
  };

  const embeddingsClient: EmbeddingsClient = {
    embed: async (inputs) => inputs.map(() => Array.from({ length: 1024 }, () => 0.12)),
  };

  const indexer = new IncrementalContextIndexer({ contextRepo, embeddingsClient });
  const retriever = new HybridRetriever({ contextRepo, embeddingsClient });

  const completeChat = vi.fn(async (req: ChatCompletionRequest) => {
    const sys = req.messages[0]?.content ?? '';
    if (sys.includes('post-call intelligence synthesizer')) {
      return {
        model: req.model ?? DEFAULT_SYNTHESIS_MODEL,
        content: JSON.stringify({
          tldr: 'Reviewed staging Redis rate limiter status and deferred Friday SOC2 commitment to Kunal.',
          topics: [
            {
              title: 'Redis Rate Limiter Status',
              timestampMs: 125_000,
              summary: 'Delegate noted Redis rate limiter shipped to staging.',
            },
          ],
          decisions: [
            {
              summary: 'Keep Redis rate limiter enabled on staging ahead of Friday rollout.',
              owner: 'Priya',
              timestampMs: 125_000,
            },
          ],
          actionItems: [
            {
              ownerBucket: 'kunal',
              ownerName: 'Kunal',
              title: 'Confirm SOC2 audit checklist Friday target',
              dueHint: 'Friday',
            },
            {
              ownerBucket: 'team',
              ownerName: 'Priya',
              title: 'Verify staging Redis rate limiter metrics',
              dueHint: 'Tomorrow',
            },
          ],
          agentReplyAuditSummary: 'Answered 1 staging status question.',
          deferredQuestions: [
            {
              question: 'Can Kunal commit to finishing the SOC2 audit checklist by Friday?',
              askedBy: 'Elena',
              timestampMs: 245_000,
            },
          ],
        }),
      };
    }

    // Q&A response
    return {
      model: req.model ?? DEFAULT_SYNTHESIS_MODEL,
      content: JSON.stringify({
        answer:
          'In Daily 11:00 AM Engineering Sync, Priya asked about the Redis rate limiter on staging (02:05), and in Architecture Review Alex confirmed voyage-4-large 1024-dim HNSW indexing (05:10).',
        citations: [
          {
            evidenceIndex: 1,
            quote: 'Kunal, did we ship the Redis rate limiter on staging yet?',
          },
        ],
      }),
    };
  });

  const synthesizer = new PostCallSynthesizer({
    chatClient: { completeChat },
  });

  const meetingsQA = new MeetingsQAService({
    chatClient: { completeChat },
    retriever,
    transcriptRepo,
    meetingRepo,
    summaryRepo,
  });

  const gmailConnected = options.gmailConnected ?? true;
  const emailer = new WorkspaceEmailer({
    gmailClient: {
      sendRawEmail: async (msg) => {
        if (!gmailConnected) {
          throw new Error('GoogleNeedsAuthError: Gmail OAuth not connected');
        }
        sentEmails.push({ to: Array.isArray(msg.to) ? msg.to.join(",") : msg.to, subject: msg.subject, text: msg.text });
        return { id: 'gmail-msg-1', threadId: 'thread-1' };
      },
    },
  });

  const postCallPipeline = new PostCallPipelineService({
    meetingRepo,
    transcriptRepo,
    agentTurnRepo,
    summaryRepo,
    actionItemRepo,
    userRepo,
    synthesizer,
    indexer,
    emailer,
    dashboardUrl: 'http://localhost:3000',
  });

  return {
    userId,
    meeting1Id,
    meeting2Id,
    turn1Id,
    meetingsMap,
    turnsById,
    summariesByMeeting,
    documents,
    chunksByDoc,
    sentEmails,
    indexer,
    retriever,
    meetingRepo,
    transcriptRepo,
    agentTurnRepo,
    summaryRepo,
    actionItemRepo,
    postCallPipeline,
    meetingsQA,
    resolveOwnerUser: async (email: string) => ({ id: userId, email, displayName: 'Kunal' }),
  };
}

describe('Intelligence API Routes, Post-Call Pipeline, Memory Writeback & Reply Corrections', () => {
  it('runs POST /api/meetings/:id/synthesize -> READY, writes memory back, sends recap email, answers Q&A, corrects turns, and updates action items', async () => {
    const h = createIntelligenceHarness({ gmailConnected: true });

    // Seed an indexed chunk for meeting 2 so cross-meeting Q&A sees both meetings
    await h.indexer.indexDocument({
      userId: h.userId,
      sourceType: 'meeting',
      sourceId: `meeting:${h.meeting2Id}:transcript:0`,
      title: 'Architecture Review (05:10)',
      sensitivity: 'internal_only',
      content: '[05:10] Alex: We standardized on voyage-4-large 1024-dim embeddings with HNSW.',
      metadata: {
        kind: 'transcript',
        meetingId: h.meeting2Id,
        meetingTitle: 'Architecture Review',
        startedAtMs: 310_000,
        speakerName: 'Alex',
      },
    });

    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      intelligence: {
        resolveOwnerUser: h.resolveOwnerUser,
        meetingRepo: h.meetingRepo,
        transcriptRepo: h.transcriptRepo,
        agentTurnRepo: h.agentTurnRepo,
        summaryRepo: h.summaryRepo,
        actionItemRepo: h.actionItemRepo,
        postCallPipeline: h.postCallPipeline,
        meetingsQA: h.meetingsQA,
        indexer: h.indexer,
      },
    });

    // Auth check
    const unauth = await app.inject({
      method: 'GET',
      url: `/api/meetings/${h.meeting1Id}/details`,
    });
    expect(unauth.statusCode).toBe(401);

    // Login
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
    });
    const cookies = parseCookies(loginRes.headers['set-cookie']);
    const authCookies = {
      [SESSION_COOKIE_NAME]: cookies[SESSION_COOKIE_NAME]!,
      [CSRF_COOKIE_NAME]: cookies[CSRF_COOKIE_NAME]!,
    };
    const csrfHeaders = { [CSRF_HEADER_NAME]: cookies[CSRF_COOKIE_NAME]! };

    // 1. Trigger post-call synthesis
    const synthRes = await app.inject({
      method: 'POST',
      url: `/api/meetings/${h.meeting1Id}/synthesize`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(synthRes.statusCode).toBe(200);
    const synthBody = synthRes.json<{
      meeting: { state: string };
      summary: { tldr: string; emailedAt: string | null };
      actionItems: { kunal: Array<{ id: string }>; team: Array<{ id: string }>; all: Array<{ id: string }> };
      emailed: boolean;
      alreadyReady: boolean;
      indexedDocumentsCount: number;
    }>();
    expect(synthBody.meeting.state).toBe('READY');
    expect(synthBody.emailed).toBe(true);
    expect(synthBody.alreadyReady).toBe(false);
    expect(synthBody.summary.emailedAt).not.toBeNull();
    expect(synthBody.actionItems.kunal).toHaveLength(1);
    expect(synthBody.actionItems.team).toHaveLength(1);
    expect(synthBody.indexedDocumentsCount).toBeGreaterThanOrEqual(2);
    expect(h.sentEmails).toHaveLength(1);
    expect(h.sentEmails[0]?.subject).toContain('Daily 11:00 AM Engineering Sync');

    // Verify episodic memory metadata includes meetingId & startedAtMs
    const meetingDocs = [...h.documents.values()].filter(
      (d) => d.sourceType === 'meeting' && d.metadataJson['meetingId'] === h.meeting1Id,
    );
    expect(meetingDocs.length).toBeGreaterThanOrEqual(2);
    const transcriptChunks = meetingDocs
      .filter((d) => d.metadataJson['kind'] === 'transcript')
      .flatMap((d) => h.chunksByDoc.get(d.id) ?? []);
    expect(transcriptChunks[0]?.metadataJson['startedAtMs']).toBe(125_000);

    // Idempotent second call returns alreadyReady=true
    const synthAgain = await app.inject({
      method: 'POST',
      url: `/api/meetings/${h.meeting1Id}/synthesize`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(synthAgain.statusCode).toBe(200);
    expect(synthAgain.json<{ alreadyReady: boolean }>().alreadyReady).toBe(true);

    // 2. GET /api/meetings/:id/details
    const detailsRes = await app.inject({
      method: 'GET',
      url: `/api/meetings/${h.meeting1Id}/details`,
      cookies: authCookies,
    });
    expect(detailsRes.statusCode).toBe(200);
    const detailsBody = detailsRes.json<{
      meeting: { id: string; state: string };
      summary: { tldr: string };
      actionItems: { kunal: unknown[]; team: unknown[]; all: unknown[] };
      agentTurns: unknown[];
      transcriptSegments: unknown[];
      deferredQuestions: unknown[];
    }>();
    expect(detailsBody.meeting.id).toBe(h.meeting1Id);
    expect(detailsBody.transcriptSegments).toHaveLength(2);
    expect(detailsBody.agentTurns).toHaveLength(1);
    expect(detailsBody.deferredQuestions).toHaveLength(1);

    // 3. Single-meeting & Cross-meeting Q&A
    const singleQaRes = await app.inject({
      method: 'POST',
      url: `/api/meetings/${h.meeting1Id}/ask`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { question: 'Did we ship the Redis rate limiter on staging?' },
    });
    expect(singleQaRes.statusCode).toBe(200);
    expect(singleQaRes.json<{ citations: Array<{ meetingId: string }> }>().citations[0]?.meetingId).toBe(
      h.meeting1Id,
    );

    const crossQaRes = await app.inject({
      method: 'POST',
      url: '/api/meetings/ask',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { question: 'What happened with Redis rate limiter and voyage embeddings?' },
    });
    expect(crossQaRes.statusCode).toBe(200);
    expect(crossQaRes.json<{ answer: string; citations: unknown[] }>().citations.length).toBeGreaterThan(0);

    // 4. Reply Correction Feedback Loop -> updates turn & indexes vault correction doc
    const correctRes = await app.inject({
      method: 'POST',
      url: `/api/turns/${h.turn1Id}/correct`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: {
        correction: 'Actually the Redis rate limiter is still behind a feature flag and NOT enabled on staging yet.',
      },
    });
    expect(correctRes.statusCode).toBe(200);
    const correctBody = correctRes.json<{
      turn: { userCorrection: string; correctedAt: string };
      document: { sourceType: string; sourceId: string };
    }>();
    expect(correctBody.turn.userCorrection).toContain('behind a feature flag');
    expect(correctBody.turn.correctedAt).toBeTruthy();
    expect(correctBody.document.sourceType).toBe('vault');
    expect(correctBody.document.sourceId).toBe(`correction:${h.turn1Id}`);

    // Verify future LiveTurnOrchestrator retrieves the corrected fact
    let capturedPrompt = '';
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
          capturedPrompt = req.messages[1]?.content ?? '';
          const reply = 'The Redis rate limiter is still behind a feature flag on staging.';
          yield { type: 'sentence', sentence: reply };
          yield { type: 'done', fullText: reply, finishReason: 'stop' };
        },
      },
      retriever: h.retriever,
    });
    const nextTurn = await orchestrator.handleTurn({
      meetingId: h.meeting2Id,
      userId: h.userId,
      ownerPresent: false,
      agentMuted: false,
      segment: { speakerName: 'Priya', text: 'Kunal, is the Redis rate limiter enabled on staging?' },
    });
    expect(nextTurn.action).toBe('speak');
    expect(capturedPrompt).toContain('behind a feature flag');

    // 5. PATCH /api/action-items/:id
    const actionItemId = synthBody.actionItems.kunal[0]!.id;
    const patchActionRes = await app.inject({
      method: 'PATCH',
      url: `/api/action-items/${actionItemId}`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { status: 'done' },
    });
    expect(patchActionRes.statusCode).toBe(200);
    expect(patchActionRes.json<{ actionItem: { status: string } }>().actionItem.status).toBe('done');

    await app.close();
  });

  it('transitions meeting to READY cleanly even if Gmail recap dispatch fails because OAuth is not connected', async () => {
    const h = createIntelligenceHarness({ gmailConnected: false });
    const result = await h.postCallPipeline.runForMeeting(h.meeting1Id);

    expect(result.meeting.state).toBe('READY');
    expect(result.emailed).toBe(false);
    expect(result.summary.emailedAt).toBeNull();
  });
});

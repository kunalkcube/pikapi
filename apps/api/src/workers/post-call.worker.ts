import {
  formatOffsetMs,
  type IncrementalContextIndexer,
  type PostCallSynthesizer,
  type SynthesisTranscriptSegment,
  type SynthesizedMeetingOutput,
} from '@pikapi/ai-client';
import { EntityNotFoundError, canTransition, type Logger } from '@pikapi/core';
import type {
  ActionItemRepository,
  ActionItemRow,
  AgentTurnRepository,
  MeetingRepository,
  MeetingRow,
  MeetingSummaryRepository,
  MeetingSummaryRow,
  TranscriptRepository,
  UserRepository,
} from '@pikapi/db';
import type { WorkspaceEmailer } from '@pikapi/google';
import { Queue, Worker, type JobsOptions } from 'bullmq';
import { parseRedisConnection } from './scheduler.worker.js';

export const POST_CALL_QUEUE_NAME = 'pikapi-post-call';

export const DEFAULT_POST_CALL_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 10_000 },
  removeOnComplete: { count: 100, age: 86_400 },
  removeOnFail: { count: 100, age: 604_800 },
};

export interface PostCallJobPayload {
  meetingId: string;
  force?: boolean;
}

export function createPostCallQueue(redisUrl: string): Queue {
  return new Queue(POST_CALL_QUEUE_NAME, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: DEFAULT_POST_CALL_JOB_OPTIONS,
  });
}

export interface PostCallPipelineServiceDeps {
  meetingRepo: Pick<MeetingRepository, 'findById' | 'transitionState'>;
  transcriptRepo: Pick<TranscriptRepository, 'listByMeeting'>;
  agentTurnRepo: Pick<AgentTurnRepository, 'listByMeeting'>;
  summaryRepo: Pick<MeetingSummaryRepository, 'findByMeetingId' | 'upsert' | 'markEmailed'>;
  actionItemRepo: Pick<ActionItemRepository, 'replaceForMeeting' | 'listByMeeting'>;
  userRepo?: Pick<UserRepository, 'findById'>;
  synthesizer: Pick<PostCallSynthesizer, 'synthesize'>;
  indexer: Pick<IncrementalContextIndexer, 'indexDocument'>;
  emailer?: Pick<WorkspaceEmailer, 'sendPostCallRecap'>;
  dashboardUrl?: string;
  transcriptWindowMaxChars?: number;
  logger?: Logger;
}

export interface RunPostCallOptions {
  force?: boolean;
}

export interface PostCallPipelineResult {
  meeting: MeetingRow;
  summary: MeetingSummaryRow;
  actionItems: ActionItemRow[];
  synthesis: SynthesizedMeetingOutput | null;
  indexedDocumentsCount: number;
  indexedChunksCount: number;
  emailed: boolean;
  alreadyReady: boolean;
}

interface TranscriptWindow {
  windowIndex: number;
  startedAtMs: number;
  endedAtMs: number;
  speakerName: string;
  speakers: string[];
  segmentIds: string[];
  content: string;
}

function buildTranscriptWindows(
  segments: readonly SynthesisTranscriptSegment[],
  maxWindowChars: number,
): TranscriptWindow[] {
  const ordered = [...segments].sort((a, b) => a.startedAtMs - b.startedAtMs);
  const windows: TranscriptWindow[] = [];
  let bucket: SynthesisTranscriptSegment[] = [];
  let bucketChars = 0;

  const flushBucket = () => {
    if (bucket.length === 0) return;
    const first = bucket[0]!;
    const last = bucket[bucket.length - 1]!;
    const speakers = [...new Set(bucket.map((s) => s.speakerName))];
    const content = bucket
      .map((s) => `[${formatOffsetMs(s.startedAtMs)}] ${s.speakerName}: ${s.text}`)
      .join('\n');

    windows.push({
      windowIndex: windows.length,
      startedAtMs: first.startedAtMs,
      endedAtMs: last.endedAtMs ?? last.startedAtMs,
      speakerName: speakers.length === 1 ? first.speakerName : speakers.join(', '),
      speakers,
      segmentIds: bucket.map((s) => s.id),
      content,
    });
    bucket = [];
    bucketChars = 0;
  };

  for (const seg of ordered) {
    const line = `[${formatOffsetMs(seg.startedAtMs)}] ${seg.speakerName}: ${seg.text}`;
    const lineLen = line.length + 1;
    if (bucket.length > 0 && bucketChars + lineLen > maxWindowChars) {
      flushBucket();
    }
    bucket.push(seg);
    bucketChars += lineLen;
  }
  flushBucket();

  return windows;
}

function formatSummaryMemoryContent(
  meeting: MeetingRow,
  synthesis: SynthesizedMeetingOutput,
): string {
  const kunalItems = synthesis.actionItems.filter((a) => a.ownerBucket === 'kunal');
  const teamItems = synthesis.actionItems.filter((a) => a.ownerBucket === 'team');

  const lines: string[] = [
    `Meeting: ${meeting.title}`,
    `Scheduled: ${meeting.scheduledStart.toISOString()} - ${meeting.scheduledEnd.toISOString()}`,
    '',
    `TL;DR: ${synthesis.tldr}`,
  ];

  if (synthesis.topics.length > 0) {
    lines.push('', 'Topics Discussed:');
    for (const topic of synthesis.topics) {
      const ts = topic.timestampMs !== undefined ? `[${formatOffsetMs(topic.timestampMs)}] ` : '';
      lines.push(`- ${ts}${topic.title}: ${topic.summary}`);
    }
  }

  if (synthesis.decisions.length > 0) {
    lines.push('', 'Decisions:');
    for (const d of synthesis.decisions) {
      const ts = d.timestampMs !== undefined ? `[${formatOffsetMs(d.timestampMs)}] ` : '';
      const owner = d.owner ? ` (Owner: ${d.owner})` : '';
      lines.push(`- ${ts}${d.summary}${owner}`);
    }
  }

  if (kunalItems.length > 0) {
    lines.push('', 'Action Items for Kunal:');
    for (const a of kunalItems) {
      lines.push(`- ${a.title}${a.dueHint ? ` (Due: ${a.dueHint})` : ''}`);
    }
  }

  if (teamItems.length > 0) {
    lines.push('', 'Team Action Items:');
    for (const a of teamItems) {
      lines.push(`- ${a.ownerName}: ${a.title}${a.dueHint ? ` (Due: ${a.dueHint})` : ''}`);
    }
  }

  if (synthesis.agentReplyAuditSummary) {
    lines.push('', `Agent Reply Audit: ${synthesis.agentReplyAuditSummary}`);
  }

  if (synthesis.deferredQuestions.length > 0) {
    lines.push('', 'Deferred Questions:');
    for (const q of synthesis.deferredQuestions) {
      const ts = q.timestampMs !== undefined ? `[${formatOffsetMs(q.timestampMs)}] ` : '';
      const by = q.askedBy ? ` (Asked by ${q.askedBy})` : '';
      lines.push(`- ${ts}${q.question}${by}`);
    }
  }

  return lines.join('\n');
}

export class PostCallPipelineService {
  private readonly meetingRepo: PostCallPipelineServiceDeps['meetingRepo'];
  private readonly transcriptRepo: PostCallPipelineServiceDeps['transcriptRepo'];
  private readonly agentTurnRepo: PostCallPipelineServiceDeps['agentTurnRepo'];
  private readonly summaryRepo: PostCallPipelineServiceDeps['summaryRepo'];
  private readonly actionItemRepo: PostCallPipelineServiceDeps['actionItemRepo'];
  private readonly userRepo: PostCallPipelineServiceDeps['userRepo'];
  private readonly synthesizer: PostCallPipelineServiceDeps['synthesizer'];
  private readonly indexer: PostCallPipelineServiceDeps['indexer'];
  private readonly emailer: PostCallPipelineServiceDeps['emailer'];
  private readonly dashboardUrl: string;
  private readonly transcriptWindowMaxChars: number;
  private readonly logger: Logger | undefined;

  constructor(deps: PostCallPipelineServiceDeps) {
    this.meetingRepo = deps.meetingRepo;
    this.transcriptRepo = deps.transcriptRepo;
    this.agentTurnRepo = deps.agentTurnRepo;
    this.summaryRepo = deps.summaryRepo;
    this.actionItemRepo = deps.actionItemRepo;
    this.userRepo = deps.userRepo;
    this.synthesizer = deps.synthesizer;
    this.indexer = deps.indexer;
    this.emailer = deps.emailer;
    this.dashboardUrl = (deps.dashboardUrl ?? 'http://localhost:3000').replace(/\/+$/, '');
    this.transcriptWindowMaxChars = Math.max(300, deps.transcriptWindowMaxChars ?? 900);
    this.logger = deps.logger;
  }

  async runForMeeting(
    meetingId: string,
    options: RunPostCallOptions = {},
  ): Promise<PostCallPipelineResult> {
    let meeting = await this.meetingRepo.findById(meetingId);
    if (!meeting) {
      throw new EntityNotFoundError('Meeting', meetingId);
    }

    if (meeting.state === 'READY' && !options.force) {
      const existingSummary = await this.summaryRepo.findByMeetingId(meeting.id);
      if (existingSummary) {
        const existingActions = await this.actionItemRepo.listByMeeting(meeting.id);
        return {
          meeting,
          summary: existingSummary,
          actionItems: existingActions,
          synthesis: null,
          indexedDocumentsCount: 0,
          indexedChunksCount: 0,
          emailed: existingSummary.emailedAt !== null,
          alreadyReady: true,
        };
      }
    }

    if (meeting.state !== 'POST_PROCESSING' && meeting.state !== 'READY') {
      if (canTransition(meeting.state, 'POST_PROCESSING')) {
        meeting = await this.meetingRepo.transitionState({
          id: meeting.id,
          expectedVersion: meeting.version,
          fromState: meeting.state,
          toState: 'POST_PROCESSING',
        });
      }
    }

    // 1. Load meeting owner, finalized transcript segments, and agent turns
    const [ownerUser, allSegments, agentTurns] = await Promise.all([
      this.userRepo ? this.userRepo.findById(meeting.userId) : Promise.resolve(null),
      this.transcriptRepo.listByMeeting(meeting.id),
      this.agentTurnRepo.listByMeeting(meeting.id),
    ]);

    const finalizedSegments = allSegments.some((s) => s.isFinal)
      ? allSegments.filter((s) => s.isFinal)
      : allSegments;

    // 2. Run PostCallSynthesizer (GLM-5.3)
    const synthesis = await this.synthesizer.synthesize({
      meeting,
      segments: finalizedSegments,
      agentTurns,
      ownerName: ownerUser?.displayName ?? 'Kunal',
    });

    // 3. Persist to meeting_summaries and action_items (kunal vs team)
    let summary = await this.summaryRepo.upsert({
      meetingId: meeting.id,
      tldr: synthesis.tldr,
      topicsJson: synthesis.topics,
      decisionsJson: synthesis.decisions,
      deferredQuestionsJson: synthesis.deferredQuestions,
    });

    const storedActionItems = await this.actionItemRepo.replaceForMeeting(
      meeting.id,
      synthesis.actionItems.map((item) => ({
        ownerBucket: item.ownerBucket,
        ownerName: item.ownerName,
        title: item.title,
        dueHint: item.dueHint ?? null,
        status: 'open',
        sourceQuote: item.sourceQuote ?? null,
      })),
    );

    // 4. Write episodic memory back to context_documents + context_chunks
    let indexedDocumentsCount = 0;
    let indexedChunksCount = 0;

    const summaryDocResult = await this.indexer.indexDocument({
      userId: meeting.userId,
      sourceType: 'meeting',
      sourceId: `meeting:${meeting.id}:summary`,
      title: `${meeting.title} — Summary & Decisions`,
      sensitivity: 'internal_only',
      content: formatSummaryMemoryContent(meeting, synthesis),
      metadata: {
        kind: 'summary',
        meetingId: meeting.id,
        meetingTitle: meeting.title,
        scheduledStart: meeting.scheduledStart.toISOString(),
        agentReplyAuditSummary: synthesis.agentReplyAuditSummary,
      },
    });
    indexedDocumentsCount++;
    indexedChunksCount += summaryDocResult.chunks.length;

    const windows = buildTranscriptWindows(finalizedSegments, this.transcriptWindowMaxChars);
    for (const win of windows) {
      const winResult = await this.indexer.indexDocument({
        userId: meeting.userId,
        sourceType: 'meeting',
        sourceId: `meeting:${meeting.id}:transcript:${win.windowIndex}`,
        title: `${meeting.title} (${formatOffsetMs(win.startedAtMs)})`,
        sensitivity: 'internal_only',
        content: win.content,
        metadata: {
          kind: 'transcript',
          meetingId: meeting.id,
          meetingTitle: meeting.title,
          startedAtMs: win.startedAtMs,
          endedAtMs: win.endedAtMs,
          speakerName: win.speakerName,
          speakers: win.speakers,
          segmentIds: win.segmentIds,
        },
        chunkOptions: {
          maxChars: Math.max(2000, this.transcriptWindowMaxChars * 2),
          overlapChars: 0,
        },
      });
      indexedDocumentsCount++;
      indexedChunksCount += winResult.chunks.length;
    }

    // 5. Transition POST_PROCESSING -> READY
    if (meeting.state === 'POST_PROCESSING') {
      meeting = await this.meetingRepo.transitionState({
        id: meeting.id,
        expectedVersion: meeting.version,
        fromState: 'POST_PROCESSING',
        toState: 'READY',
      });
    }

    // 6. Send post-call recap email to Kunal (best-effort; never blocks READY)
    let emailed = summary.emailedAt !== null;
    if (this.emailer && ownerUser?.email) {
      try {
        await this.emailer.sendPostCallRecap({
          to: ownerUser.email,
          meeting,
          summary,
          actionItems: storedActionItems,
          agentTurns,
          dashboardUrl: `${this.dashboardUrl}/meetings/${meeting.id}`,
        });
        const marked = await this.summaryRepo.markEmailed(meeting.id, new Date());
        if (marked) {
          summary = marked;
        }
        emailed = true;
      } catch (err) {
        this.logger?.warn(
          {
            meetingId: meeting.id,
            to: ownerUser.email,
            err: err instanceof Error ? err.message : 'Unknown error',
          },
          'Post-call recap email failed (Gmail OAuth may not be connected); keeping meeting READY',
        );
      }
    }

    return {
      meeting,
      summary,
      actionItems: storedActionItems,
      synthesis,
      indexedDocumentsCount,
      indexedChunksCount,
      emailed,
      alreadyReady: false,
    };
  }
}

export interface PostCallWorkerDeps {
  postCallPipeline: Pick<PostCallPipelineService, 'runForMeeting'>;
  logger?: Logger;
}

export async function processPostCallJob(
  _jobName: string,
  data: PostCallJobPayload,
  deps: PostCallWorkerDeps,
): Promise<PostCallPipelineResult> {
  return deps.postCallPipeline.runForMeeting(data.meetingId, {
    force: data.force,
  });
}

export function createPostCallWorker(redisUrl: string, deps: PostCallWorkerDeps): Worker {
  const worker = new Worker(
    POST_CALL_QUEUE_NAME,
    async (job) => {
      return processPostCallJob(job.name, job.data as PostCallJobPayload, deps);
    },
    {
      connection: parseRedisConnection(redisUrl),
      concurrency: 2,
      lockDuration: 120_000,
      stalledInterval: 30_000,
    },
  );

  worker.on('failed', (job, err) => {
    deps.logger?.error(
      { jobId: job?.id, jobName: job?.name, err: err.message },
      'Post-call synthesis worker job failed',
    );
  });

  return worker;
}

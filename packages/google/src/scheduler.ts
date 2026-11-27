import type { Logger } from '@pikapi/core';
import type { MeetingRow } from '@pikapi/db';
import type { Queue } from 'bullmq';

export const MEETING_STAGE_OFFSETS_MS = {
  auth_canary: 60 * 60 * 1000, // T-60m
  pre_call_brief: 15 * 60 * 1000, // T-15m
  join_meeting: 1 * 60 * 1000, // T-1m
} as const;

export type MeetingJobStage = keyof typeof MEETING_STAGE_OFFSETS_MS;
export type SchedulerJobName = MeetingJobStage | 'calendar_reconcile';

export const DEFAULT_CALENDAR_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

export interface MeetingStageJobPayload {
  kind: MeetingJobStage;
  meetingId: string;
  userId: string;
  calendarEventId: string;
  meetUrl: string;
  scheduledStartIso: string;
}

export interface CalendarReconcileJobPayload {
  kind: 'calendar_reconcile';
  userId: string;
}

export type SchedulerJobPayload = MeetingStageJobPayload | CalendarReconcileJobPayload;

export interface ScheduledJobDescriptor {
  jobId: string;
  name: MeetingJobStage;
  data: MeetingStageJobPayload;
  delayMs: number;
  runAt: Date;
}

export interface RepeatableJobDescriptor {
  jobId: string;
  name: 'calendar_reconcile';
  data: CalendarReconcileJobPayload;
  everyMs: number;
}

export interface QueuedJobInfo {
  jobId: string;
  name: string;
  data: unknown;
  delayMs: number;
}

export interface JobQueue {
  upsertDelayedJob(job: ScheduledJobDescriptor): Promise<void>;
  removeJob(jobId: string): Promise<boolean>;
  listJobsForMeeting(meetingId: string): Promise<QueuedJobInfo[]>;
  upsertRepeatableJob(job: RepeatableJobDescriptor): Promise<void>;
  close?(): Promise<void>;
}

export function buildMeetingJobId(
  meetingId: string,
  stage: MeetingJobStage,
  scheduledStart: Date | number,
): string {
  const startMs = typeof scheduledStart === 'number' ? scheduledStart : scheduledStart.getTime();
  return `meeting-${meetingId}__${stage}__${startMs}`;
}

export class InMemoryJobQueue implements JobQueue {
  private readonly delayedJobs = new Map<string, ScheduledJobDescriptor>();
  private readonly repeatableJobs = new Map<string, RepeatableJobDescriptor>();

  async upsertDelayedJob(job: ScheduledJobDescriptor): Promise<void> {
    if (!this.delayedJobs.has(job.jobId)) {
      this.delayedJobs.set(job.jobId, job);
    }
  }

  async removeJob(jobId: string): Promise<boolean> {
    return this.delayedJobs.delete(jobId);
  }

  async listJobsForMeeting(meetingId: string): Promise<QueuedJobInfo[]> {
    const matches: QueuedJobInfo[] = [];
    for (const job of this.delayedJobs.values()) {
      if (job.data.meetingId === meetingId) {
        matches.push({
          jobId: job.jobId,
          name: job.name,
          data: job.data,
          delayMs: job.delayMs,
        });
      }
    }
    return matches;
  }

  async upsertRepeatableJob(job: RepeatableJobDescriptor): Promise<void> {
    this.repeatableJobs.set(job.jobId, job);
  }

  getAllDelayedJobs(): ScheduledJobDescriptor[] {
    return [...this.delayedJobs.values()];
  }

  getJob(jobId: string): ScheduledJobDescriptor | undefined {
    return this.delayedJobs.get(jobId);
  }

  getRepeatableJobs(): RepeatableJobDescriptor[] {
    return [...this.repeatableJobs.values()];
  }

  clear(): void {
    this.delayedJobs.clear();
    this.repeatableJobs.clear();
  }
}

export class BullMqJobQueue implements JobQueue {
  constructor(private readonly queue: Queue) {}

  async upsertDelayedJob(job: ScheduledJobDescriptor): Promise<void> {
    const existing = await this.queue.getJob(job.jobId);
    if (existing) {
      const state = typeof existing.getState === 'function' ? await existing.getState() : null;
      if (state === 'completed' || state === 'failed') {
        try {
          await existing.remove();
        } catch {
          // If already removed or locked concurrently, proceed to re-add attempt
        }
      } else {
        return;
      }
    }

    await this.queue.add(job.name, job.data, {
      jobId: job.jobId,
      delay: job.delayMs,
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 200 },
    });
  }

  async removeJob(jobId: string): Promise<boolean> {
    const existing = await this.queue.getJob(jobId);
    if (!existing) {
      return false;
    }
    try {
      await existing.remove();
      return true;
    } catch {
      return false;
    }
  }

  async listJobsForMeeting(meetingId: string): Promise<QueuedJobInfo[]> {
    const jobs = await this.queue.getJobs(['delayed', 'waiting', 'prioritized']);
    const result: QueuedJobInfo[] = [];
    for (const job of jobs) {
      const data = job.data as Partial<MeetingStageJobPayload> | undefined;
      if (data?.meetingId === meetingId && job.id) {
        result.push({
          jobId: String(job.id),
          name: job.name,
          data: job.data,
          delayMs: typeof job.delay === 'number' ? job.delay : 0,
        });
      }
    }
    return result;
  }

  async upsertRepeatableJob(job: RepeatableJobDescriptor): Promise<void> {
    await this.queue.upsertJobScheduler(
      job.jobId,
      { every: job.everyMs },
      {
        name: job.name,
        data: job.data,
        opts: {
          removeOnComplete: { count: 50 },
          removeOnFail: { count: 50 },
        },
      },
    );
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export type SchedulableMeeting = Pick<
  MeetingRow,
  | 'id'
  | 'userId'
  | 'calendarEventId'
  | 'meetUrl'
  | 'title'
  | 'scheduledStart'
  | 'scheduledEnd'
  | 'state'
  | 'autoJoin'
  | 'skipToday'
>;

export interface SyncMeetingJobsResult {
  meetingId: string;
  eligible: boolean;
  scheduledJobIds: string[];
  removedJobIds: string[];
}

export interface ReconcileMeetingsResult {
  totalMeetings: number;
  eligibleMeetings: number;
  scheduledJobsCount: number;
  removedJobsCount: number;
  results: SyncMeetingJobsResult[];
}

export interface MeetingSchedulerDeps {
  queue: JobQueue;
  logger?: Logger;
  now?: () => Date;
}

export class MeetingScheduler {
  private readonly queue: JobQueue;
  private readonly logger: Logger | undefined;
  private readonly now: () => Date;

  constructor(deps: MeetingSchedulerDeps) {
    this.queue = deps.queue;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
  }

  isMeetingEligible(meeting: SchedulableMeeting, currentTime: Date = this.now()): boolean {
    if (!meeting.autoJoin || meeting.skipToday) {
      return false;
    }
    if (!meeting.meetUrl || meeting.meetUrl.trim().length === 0) {
      return false;
    }
    if (meeting.state !== 'SCHEDULED' && meeting.state !== 'PREPARING') {
      return false;
    }
    if (meeting.scheduledEnd.getTime() <= currentTime.getTime()) {
      return false;
    }
    return true;
  }

  async syncMeetingJobs(meeting: SchedulableMeeting): Promise<SyncMeetingJobsResult> {
    const currentTime = this.now();
    const eligible = this.isMeetingEligible(meeting, currentTime);
    const existingJobs = await this.queue.listJobsForMeeting(meeting.id);

    if (!eligible || !meeting.meetUrl) {
      const removedJobIds: string[] = [];
      for (const existing of existingJobs) {
        const removed = await this.queue.removeJob(existing.jobId);
        if (removed) {
          removedJobIds.push(existing.jobId);
        }
      }
      return {
        meetingId: meeting.id,
        eligible: false,
        scheduledJobIds: [],
        removedJobIds,
      };
    }

    const stages: MeetingJobStage[] =
      meeting.state === 'PREPARING'
        ? ['join_meeting']
        : ['auth_canary', 'pre_call_brief', 'join_meeting'];

    const desiredJobs: ScheduledJobDescriptor[] = stages.map((stage) => {
      const offsetMs = MEETING_STAGE_OFFSETS_MS[stage];
      const runAtMs = meeting.scheduledStart.getTime() - offsetMs;
      const delayMs = Math.max(0, runAtMs - currentTime.getTime());
      const jobId = buildMeetingJobId(meeting.id, stage, meeting.scheduledStart);
      return {
        jobId,
        name: stage,
        data: {
          kind: stage,
          meetingId: meeting.id,
          userId: meeting.userId,
          calendarEventId: meeting.calendarEventId,
          meetUrl: meeting.meetUrl as string,
          scheduledStartIso: meeting.scheduledStart.toISOString(),
        },
        delayMs,
        runAt: new Date(currentTime.getTime() + delayMs),
      };
    });

    const desiredIds = new Set(desiredJobs.map((j) => j.jobId));
    const removedJobIds: string[] = [];

    for (const existing of existingJobs) {
      if (!desiredIds.has(existing.jobId)) {
        const removed = await this.queue.removeJob(existing.jobId);
        if (removed) {
          removedJobIds.push(existing.jobId);
        }
      }
    }

    for (const job of desiredJobs) {
      await this.queue.upsertDelayedJob(job);
    }

    this.logger?.debug(
      {
        meetingId: meeting.id,
        scheduledJobIds: desiredJobs.map((j) => j.jobId),
        removedJobIds,
      },
      'Reconciled meeting scheduler jobs',
    );

    return {
      meetingId: meeting.id,
      eligible: true,
      scheduledJobIds: desiredJobs.map((j) => j.jobId),
      removedJobIds,
    };
  }

  async reconcileMeetings(meetings: readonly SchedulableMeeting[]): Promise<ReconcileMeetingsResult> {
    const results: SyncMeetingJobsResult[] = [];
    let eligibleMeetings = 0;
    let scheduledJobsCount = 0;
    let removedJobsCount = 0;

    for (const meeting of meetings) {
      const res = await this.syncMeetingJobs(meeting);
      results.push(res);
      if (res.eligible) eligibleMeetings++;
      scheduledJobsCount += res.scheduledJobIds.length;
      removedJobsCount += res.removedJobIds.length;
    }

    return {
      totalMeetings: meetings.length,
      eligibleMeetings,
      scheduledJobsCount,
      removedJobsCount,
      results,
    };
  }

  async ensureCalendarReconcileJob(
    userId: string,
    intervalMs: number = DEFAULT_CALENDAR_RECONCILE_INTERVAL_MS,
  ): Promise<RepeatableJobDescriptor> {
    const descriptor: RepeatableJobDescriptor = {
      jobId: `calendar-reconcile__${userId}`,
      name: 'calendar_reconcile',
      data: {
        kind: 'calendar_reconcile',
        userId,
      },
      everyMs: intervalMs,
    };
    await this.queue.upsertRepeatableJob(descriptor);
    return descriptor;
  }
}

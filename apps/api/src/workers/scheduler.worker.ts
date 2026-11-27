import type { PreCallBriefCompiler } from '@pikapi/ai-client';
import { OptimisticLockError, canTransition, type Logger } from '@pikapi/core';
import type { MeetingRepository, MeetingRow, UserRepository } from '@pikapi/db';
import {
  GoogleNeedsAuthError,
  type CalendarSyncService,
  type GoogleTokenService,
  type SchedulerJobPayload,
  type WorkspaceEmailer,
} from '@pikapi/google';
import { Queue, Worker, type ConnectionOptions, type JobsOptions } from 'bullmq';

export const SCHEDULER_QUEUE_NAME = 'pikapi-scheduler';
export const BOT_JOIN_QUEUE_NAME = 'pikapi-meet-bot';

export const DEFAULT_SCHEDULER_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { count: 200, age: 86_400 },
  removeOnFail: { count: 200, age: 604_800 },
};

export const DEFAULT_BOT_JOIN_JOB_OPTIONS: JobsOptions = {
  attempts: 2,
  backoff: { type: 'exponential', delay: 10_000 },
  removeOnComplete: { count: 100, age: 86_400 },
  removeOnFail: { count: 100, age: 604_800 },
};

export interface BotJoinJobPayload {
  meetingId: string;
  userId: string;
  meetUrl: string;
  title: string;
  scheduledStart: string;
  scheduledEnd: string;
}

export interface BotJoinDispatcher {
  dispatchJoin(payload: BotJoinJobPayload): Promise<void>;
}

export class BullMqBotJoinDispatcher implements BotJoinDispatcher {
  constructor(private readonly queue: Pick<Queue, 'add'>) {}

  async dispatchJoin(payload: BotJoinJobPayload): Promise<void> {
    const startMs = new Date(payload.scheduledStart).getTime();
    await this.queue.add('join_meeting', payload, {
      ...DEFAULT_BOT_JOIN_JOB_OPTIONS,
      jobId: `join-${payload.meetingId}__${Number.isFinite(startMs) ? startMs : 'now'}`,
    });
  }
}

export function parseRedisConnection(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const port = parsed.port ? Number(parsed.port) : 6379;
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath ? Number(dbPath) : undefined;

  return {
    host: parsed.hostname || 'localhost',
    port: Number.isFinite(port) ? port : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(db !== undefined && Number.isFinite(db) ? { db } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

export function createSchedulerQueue(redisUrl: string): Queue {
  return new Queue(SCHEDULER_QUEUE_NAME, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: DEFAULT_SCHEDULER_JOB_OPTIONS,
  });
}

export function createBotJoinQueue(redisUrl: string): Queue {
  return new Queue(BOT_JOIN_QUEUE_NAME, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: DEFAULT_BOT_JOIN_JOB_OPTIONS,
  });
}

export interface SchedulerWorkerDeps {
  calendarSyncService: Pick<CalendarSyncService, 'syncUserCalendar'>;
  meetingRepo: Pick<MeetingRepository, 'findById' | 'transitionState'>;
  userRepo?: Pick<UserRepository, 'findById'>;
  briefCompiler?: Pick<PreCallBriefCompiler, 'compileForMeeting'>;
  tokenService?: Pick<GoogleTokenService, 'getValidAccessToken'>;
  emailer?: Pick<WorkspaceEmailer, 'sendAuthExpiredAlert'>;
  botDispatcher?: BotJoinDispatcher;
  runAuthCanary?: (meeting: MeetingRow) => Promise<{ ok: boolean; reason?: string }>;
  defaultDelegateEmail?: string;
  dashboardUrl?: string;
  logger?: Logger;
}

export async function processSchedulerJob(
  _jobName: string,
  data: SchedulerJobPayload,
  deps: SchedulerWorkerDeps,
): Promise<{ handled: boolean; action: string }> {
  if (data.kind === 'calendar_reconcile') {
    const user = deps.userRepo ? await deps.userRepo.findById(data.userId) : null;
    const delegateEmail = user?.delegateEmail ?? deps.defaultDelegateEmail;
    try {
      await deps.calendarSyncService.syncUserCalendar({
        userId: data.userId,
        delegateEmail,
      });
      return { handled: true, action: 'calendar_reconciled' };
    } catch (err) {
      if (err instanceof GoogleNeedsAuthError) {
        deps.logger?.warn({ userId: data.userId }, 'Skipping calendar reconcile: Google auth required');
        return { handled: true, action: 'skipped_needs_auth' };
      }
      throw err;
    }
  }

  const meeting = await deps.meetingRepo.findById(data.meetingId);
  if (!meeting) {
    deps.logger?.warn(
      { meetingId: data.meetingId, kind: data.kind },
      'Scheduler job ignored: meeting not found',
    );
    return { handled: false, action: 'meeting_not_found' };
  }

  if (!meeting.autoJoin || meeting.skipToday) {
    deps.logger?.info(
      {
        meetingId: meeting.id,
        kind: data.kind,
        autoJoin: meeting.autoJoin,
        skipToday: meeting.skipToday,
      },
      'Scheduler job skipped because autoJoin is disabled or skipToday is set',
    );
    return { handled: true, action: 'skipped_disabled' };
  }

  if (data.kind === 'auth_canary') {
    let authOk = true;
    let failureReason = '';

    if (deps.tokenService) {
      try {
        await deps.tokenService.getValidAccessToken(meeting.userId);
      } catch (err) {
        authOk = false;
        failureReason = err instanceof Error ? err.message : 'Google OAuth token invalid';
      }
    }

    if (authOk && deps.runAuthCanary) {
      const canaryResult = await deps.runAuthCanary(meeting);
      if (!canaryResult.ok) {
        authOk = false;
        failureReason = canaryResult.reason ?? 'Delegate browser session expired';
      }
    }

    if (!authOk) {
      if (canTransition(meeting.state, 'NEEDS_AUTH')) {
        try {
          await deps.meetingRepo.transitionState({
            id: meeting.id,
            expectedVersion: meeting.version,
            fromState: meeting.state,
            toState: 'NEEDS_AUTH',
            lastError: failureReason,
          });
        } catch (err) {
          if (!(err instanceof OptimisticLockError)) {
            throw err;
          }
          deps.logger?.warn(
            { meetingId: meeting.id },
            'Meeting state changed concurrently while marking NEEDS_AUTH',
          );
        }
      }

      if (deps.emailer && deps.userRepo) {
        try {
          const user = await deps.userRepo.findById(meeting.userId);
          if (user) {
            const baseDashboardUrl = (deps.dashboardUrl ?? 'http://localhost:3000').replace(
              /\/+$/,
              '',
            );
            await deps.emailer.sendAuthExpiredAlert({
              to: user.email,
              delegateEmail: user.delegateEmail,
              nextMeetingTitle: meeting.title,
              nextMeetingStart: meeting.scheduledStart,
              reauthUrl: `${baseDashboardUrl}/`,
            });
          }
        } catch (emailErr) {
          deps.logger?.warn(
            {
              meetingId: meeting.id,
              err: emailErr instanceof Error ? emailErr.message : 'Unknown error',
            },
            'Best-effort auth expired alert email failed',
          );
        }
      }
      return { handled: true, action: 'auth_canary_failed' };
    }

    return { handled: true, action: 'auth_canary_passed' };
  }

  if (data.kind === 'pre_call_brief') {
    if (meeting.state === 'SCHEDULED') {
      try {
        await deps.meetingRepo.transitionState({
          id: meeting.id,
          expectedVersion: meeting.version,
          fromState: 'SCHEDULED',
          toState: 'PREPARING',
        });
      } catch (err) {
        if (err instanceof OptimisticLockError) {
          const latest = await deps.meetingRepo.findById(meeting.id);
          if (!latest || latest.state !== 'PREPARING') {
            return {
              handled: true,
              action: `ignored_in_state_${latest?.state ?? 'missing'}`,
            };
          }
        } else {
          throw err;
        }
      }
    } else if (meeting.state !== 'PREPARING') {
      return { handled: true, action: `ignored_in_state_${meeting.state}` };
    }

    if (deps.briefCompiler) {
      await deps.briefCompiler.compileForMeeting({ meetingId: meeting.id });
      return { handled: true, action: 'brief_compiled' };
    }

    return { handled: true, action: 'marked_preparing' };
  }

  if (data.kind === 'join_meeting') {
    if (!meeting.meetUrl) {
      return { handled: false, action: 'missing_meet_url' };
    }
    if (meeting.state !== 'SCHEDULED' && meeting.state !== 'PREPARING') {
      return { handled: true, action: `ignored_in_state_${meeting.state}` };
    }

    if (deps.botDispatcher) {
      await deps.botDispatcher.dispatchJoin({
        meetingId: meeting.id,
        userId: meeting.userId,
        meetUrl: meeting.meetUrl,
        title: meeting.title,
        scheduledStart: meeting.scheduledStart.toISOString(),
        scheduledEnd: meeting.scheduledEnd.toISOString(),
      });
      return { handled: true, action: 'dispatched_join' };
    }

    return { handled: true, action: 'no_bot_dispatcher_configured' };
  }

  return { handled: false, action: 'unknown_job' };
}

export function createSchedulerWorker(redisUrl: string, deps: SchedulerWorkerDeps): Worker {
  const worker = new Worker(
    SCHEDULER_QUEUE_NAME,
    async (job) => {
      return processSchedulerJob(job.name, job.data as SchedulerJobPayload, deps);
    },
    {
      connection: parseRedisConnection(redisUrl),
      concurrency: 2,
      lockDuration: 60_000,
      stalledInterval: 30_000,
    },
  );

  worker.on('failed', (job, err) => {
    deps.logger?.error(
      { jobId: job?.id, jobName: job?.name, err: err.message },
      'Scheduler worker job failed',
    );
  });

  return worker;
}

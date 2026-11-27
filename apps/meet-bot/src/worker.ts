import { randomUUID } from 'node:crypto';
import {
  BotCommandSchema,
  createLogger,
  type BotCommand,
  type LiveMeetingEvent,
  type Logger,
} from '@pikapi/core';
import type { MeetingRepository, MeetingRow } from '@pikapi/db';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { Redis } from 'ioredis';
import type { LiveCallResult, LiveCallRunner } from './call-runner.js';
import {
  runDelegateAuthCanary,
  type DelegateAuthCanaryResult,
  type RunDelegateAuthCanaryOptions,
} from './canary.js';
import {
  BOT_JOIN_QUEUE_NAME,
  DELEGATE_HEALTH_REDIS_KEY,
  POST_CALL_QUEUE_NAME,
  meetingLockKey,
} from './constants.js';
import { runDryRunMeetCheck, type DryRunMeetReport, type RunDryRunMeetCheckOptions } from './dry-run.js';
import type { ReAuthPortalController, ReAuthSessionStatus } from './reauth-portal.js';

export const DEFAULT_MEETING_LOCK_TTL_MS = 60_000;
export const DEFAULT_WORKER_LOCK_DURATION_MS = 300_000;
export const DEFAULT_WORKER_STALLED_INTERVAL_MS = 60_000;
export const DEFAULT_WORKER_MAX_STALLED_COUNT = 1;
export const DEFAULT_ACTIVE_BOT_TTL_MS = 3_600_000;
export const DEFAULT_ACTIVE_BOT_RENEW_INTERVAL_MS = 600_000;
export const DEFAULT_SHORT_PROFILE_JOB_TTL_MS = 300_000;
export const DELEGATE_CONTROL_CHANNEL = 'pikapi:delegate:control';
export const DELEGATE_ACTIVE_BOT_REDIS_KEY = 'pikapi:delegate:active_bot';

export interface BotJoinJobPayload {
  meetingId: string;
  userId: string;
  meetUrl: string;
  title: string;
  scheduledStart: string;
  scheduledEnd: string;
}

export interface DryRunJobPayload {
  meetUrl: string;
  meetingId?: string;
  delegateEmail?: string;
  leaveAfterMs?: number;
  sendTestChat?: boolean;
}

export interface AuthCanaryJobPayload {
  delegateEmail?: string;
  userDataDir?: string;
  meetBaseUrl?: string;
}

export interface ReAuthJobPayload {
  action: 'start' | 'stop';
  ttlMs?: number;
  targetUrl?: string;
  reason?: string;
}

export type MeetBotJobPayload =
  | BotJoinJobPayload
  | DryRunJobPayload
  | AuthCanaryJobPayload
  | ReAuthJobPayload;

export interface PostCallJobPayload {
  meetingId: string;
  userId: string;
}

export interface LockRedisLike {
  set(key: string, value: string, pxToken: 'PX', ttlMs: number, nxToken: 'NX'): Promise<unknown>;
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
}

const LUA_RENEW_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

const LUA_RELEASE_LOCK = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export class RedisMeetingLock {
  private readonly redis: LockRedisLike;
  public readonly workerId: string;
  public readonly ttlMs: number;
  private readonly logger: Logger;

  constructor(options: {
    redis: LockRedisLike;
    workerId?: string;
    ttlMs?: number;
    logger?: Logger;
  }) {
    this.redis = options.redis;
    this.workerId = options.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.ttlMs = options.ttlMs ?? DEFAULT_MEETING_LOCK_TTL_MS;
    this.logger = options.logger ?? createLogger({ name: 'redis-meeting-lock' });
  }

  public async acquire(meetingId: string): Promise<boolean> {
    const key = meetingLockKey(meetingId);
    const res = await this.redis.set(key, this.workerId, 'PX', this.ttlMs, 'NX');
    return res === 'OK';
  }

  public async renew(meetingId: string): Promise<boolean> {
    const key = meetingLockKey(meetingId);
    const res = await this.redis.eval(LUA_RENEW_LOCK, 1, key, this.workerId, this.ttlMs);
    return Number(res) === 1;
  }

  public async release(meetingId: string): Promise<boolean> {
    const key = meetingLockKey(meetingId);
    const res = await this.redis.eval(LUA_RELEASE_LOCK, 1, key, this.workerId);
    return Number(res) === 1;
  }

  public startAutoRenew(meetingId: string, intervalMs?: number): () => void {
    const everyMs = intervalMs ?? Math.max(5_000, Math.floor(this.ttlMs / 3));
    const timer = setInterval(() => {
      void this.renew(meetingId)
        .then((ok) => {
          if (!ok) {
            this.logger.warn(
              { meetingId, workerId: this.workerId },
              'Failed to renew meeting lock',
            );
          }
        })
        .catch((err: unknown) => {
          this.logger.warn(
            {
              meetingId,
              workerId: this.workerId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Redis error while renewing meeting lock',
          );
        });
    }, everyMs);
    timer.unref?.();

    return () => {
      clearInterval(timer);
    };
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

export function createPostCallQueue(redisUrl: string): Queue {
  return new Queue(POST_CALL_QUEUE_NAME, {
    connection: parseRedisConnection(redisUrl),
  });
}

export interface RedisPubSubBridge {
  publishEvent(channel: string, event: LiveMeetingEvent): Promise<void>;
  subscribeCommands(
    channel: string,
    handler: (command: BotCommand) => void,
  ): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export function createRedisPubSubBridge(redisUrl: string, logger?: Logger): RedisPubSubBridge {
  const log = logger ?? createLogger({ name: 'meet-bot-pubsub' });
  const pub = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const sub = new Redis(redisUrl, { maxRetriesPerRequest: null });

  pub.on('error', (err) => {
    log.warn({ err: err.message }, 'Meet-bot Redis publisher error');
  });
  sub.on('error', (err) => {
    log.warn({ err: err.message }, 'Meet-bot Redis subscriber error');
  });

  return {
    async publishEvent(channel: string, event: LiveMeetingEvent): Promise<void> {
      await pub.publish(channel, JSON.stringify(event));
    },

    async subscribeCommands(
      channel: string,
      handler: (command: BotCommand) => void,
    ): Promise<() => Promise<void>> {
      const onMessage = (incomingChannel: string, message: string) => {
        if (incomingChannel !== channel) return;
        try {
          const parsedJson: unknown = JSON.parse(message);
          const parsed = BotCommandSchema.safeParse(parsedJson);
          if (parsed.success) {
            handler(parsed.data);
          } else {
            log.warn({ channel, issues: parsed.error.issues }, 'Ignoring invalid bot command');
          }
        } catch (err) {
          log.warn(
            { channel, err: err instanceof Error ? err.message : String(err) },
            'Failed to parse bot command JSON',
          );
        }
      };

      sub.on('message', onMessage);
      try {
        await sub.subscribe(channel);
      } catch (err) {
        sub.off('message', onMessage);
        throw err;
      }

      return async () => {
        sub.off('message', onMessage);
        await sub.unsubscribe(channel).catch(() => undefined);
      };
    },

    async close(): Promise<void> {
      await Promise.all([
        pub.quit().catch(() => pub.disconnect()),
        sub.quit().catch(() => sub.disconnect()),
      ]);
    },
  };
}

export interface ActiveBotRedisLike {
  get?(key: string): Promise<string | null>;
  set(key: string, value: string, pxToken: 'PX', ttlMs: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export interface MeetBotWorkerDeps {
  workerId?: string;
  lock: Pick<RedisMeetingLock, 'acquire' | 'release' | 'startAutoRenew'>;
  meetingRepo: Pick<MeetingRepository, 'findById'>;
  createRunner: (meeting: MeetingRow, payload: BotJoinJobPayload) => Pick<LiveCallRunner, 'run'>;
  activeBotStore?: ActiveBotRedisLike;
  activeBotTtlMs?: number;
  activeBotRenewIntervalMs?: number;
  reauthPortal?: Pick<ReAuthPortalController, 'startSession' | 'stopSession' | 'getStatus'>;
  runCanary?: (options?: RunDelegateAuthCanaryOptions) => Promise<DelegateAuthCanaryResult>;
  canaryDefaults?: RunDelegateAuthCanaryOptions;
  runDryRun?: (options: RunDryRunMeetCheckOptions) => Promise<DryRunMeetReport>;
  dryRunDefaults?: Omit<RunDryRunMeetCheckOptions, 'meetUrl'>;
  logger?: Logger;
}

export interface MeetBotJobResult {
  handled: boolean;
  action: string;
  callResult?: LiveCallResult;
  canaryResult?: DelegateAuthCanaryResult;
  dryRunReport?: DryRunMeetReport;
  reauthStatus?: ReAuthSessionStatus;
}

const NON_JOINABLE_TERMINAL_STATES = new Set(['READY', 'POST_PROCESSING']);

async function hasActiveCallInProfile(
  deps: MeetBotWorkerDeps,
  logger: Logger,
): Promise<boolean> {
  if (!deps.activeBotStore || typeof deps.activeBotStore.get !== 'function') {
    return false;
  }
  try {
    const activeVal = await deps.activeBotStore.get(DELEGATE_ACTIVE_BOT_REDIS_KEY);
    return typeof activeVal === 'string' && activeVal.trim().length > 0;
  } catch (err) {
    logger.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Failed to check active bot key before browser job',
    );
    return false;
  }
}

async function releaseReauthProfileIfActive(
  deps: MeetBotWorkerDeps,
  jobName: string,
  logger: Logger,
): Promise<void> {
  if (!deps.reauthPortal?.getStatus().active) {
    return;
  }
  logger.info(
    { jobName },
    'Stopping active noVNC re-auth portal so Chromium releases the delegate profile cleanly',
  );
  await deps.reauthPortal.stopSession(`preempted_by_${jobName}`).catch(() => undefined);
}

async function withActiveBotGuard<T>(
  deps: MeetBotWorkerDeps,
  payload: Record<string, unknown>,
  ttlMs: number,
  renewIntervalMs: number | null,
  logger: Logger,
  fn: () => Promise<T>,
): Promise<T> {
  const store = deps.activeBotStore;
  if (!store) {
    return fn();
  }

  const serialized = JSON.stringify(payload);
  await store.set(DELEGATE_ACTIVE_BOT_REDIS_KEY, serialized, 'PX', ttlMs).catch((err: unknown) => {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Failed to set delegate active bot marker in Redis',
    );
  });

  let renewTimer: NodeJS.Timeout | null = null;
  if (renewIntervalMs !== null && renewIntervalMs > 0) {
    renewTimer = setInterval(() => {
      void store
        .set(DELEGATE_ACTIVE_BOT_REDIS_KEY, serialized, 'PX', ttlMs)
        .catch((err: unknown) => {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'Failed to renew delegate active bot marker in Redis',
          );
        });
    }, renewIntervalMs);
    renewTimer.unref?.();
  }

  try {
    return await fn();
  } finally {
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    await store.del(DELEGATE_ACTIVE_BOT_REDIS_KEY).catch(() => undefined);
  }
}

export async function processMeetBotJob(
  jobName: string,
  rawData: MeetBotJobPayload,
  deps: MeetBotWorkerDeps,
): Promise<MeetBotJobResult> {
  const logger = deps.logger ?? createLogger({ name: 'meet-bot-worker' });

  if (jobName === 'dry_run_join') {
    if (await hasActiveCallInProfile(deps, logger)) {
      logger.warn('Skipping dry_run_join because a live call currently owns the delegate browser profile');
      return { handled: false, action: 'dry_run_skipped_active_call' };
    }
    await releaseReauthProfileIfActive(deps, jobName, logger);
    const data = rawData as DryRunJobPayload;
    const runner = deps.runDryRun ?? runDryRunMeetCheck;
    const report = await withActiveBotGuard(
      deps,
      {
        workerId: deps.workerId ?? 'meet-bot',
        jobName: 'dry_run_join',
        meetUrl: data.meetUrl,
        startedAt: new Date().toISOString(),
      },
      DEFAULT_SHORT_PROFILE_JOB_TTL_MS,
      null,
      logger,
      () =>
        runner({
          ...deps.dryRunDefaults,
          meetUrl: data.meetUrl,
          ...(data.meetingId ? { meetingId: data.meetingId } : {}),
          ...(data.delegateEmail ? { delegateEmail: data.delegateEmail } : {}),
          ...(data.leaveAfterMs !== undefined ? { leaveAfterMs: data.leaveAfterMs } : {}),
          ...(data.sendTestChat !== undefined ? { sendTestChat: data.sendTestChat } : {}),
          logger,
        }),
    );
    return {
      handled: true,
      action: report.ok ? 'dry_run_passed' : 'dry_run_failed',
      dryRunReport: report,
    };
  }

  if (jobName === 'auth_canary') {
    if (await hasActiveCallInProfile(deps, logger)) {
      logger.info(
        'Skipping auth_canary because a live call currently owns the delegate browser profile',
      );
      return { handled: true, action: 'auth_canary_skipped_active_call' };
    }
    await releaseReauthProfileIfActive(deps, jobName, logger);
    const data = rawData as AuthCanaryJobPayload;
    const runner = deps.runCanary ?? runDelegateAuthCanary;
    const result = await withActiveBotGuard(
      deps,
      {
        workerId: deps.workerId ?? 'meet-bot',
        jobName: 'auth_canary',
        startedAt: new Date().toISOString(),
      },
      DEFAULT_SHORT_PROFILE_JOB_TTL_MS,
      null,
      logger,
      () =>
        runner({
          ...deps.canaryDefaults,
          ...(data.delegateEmail ? { delegateEmail: data.delegateEmail } : {}),
          ...(data.userDataDir ? { userDataDir: data.userDataDir } : {}),
          ...(data.meetBaseUrl ? { meetBaseUrl: data.meetBaseUrl } : {}),
          logger,
        }),
    );
    return {
      handled: true,
      action: result.ok ? 'auth_canary_valid' : 'auth_canary_expired',
      canaryResult: result,
    };
  }

  if (jobName === 'reauth_start' || jobName === 'reauth_stop') {
    if (!deps.reauthPortal) {
      return { handled: false, action: 'reauth_portal_unconfigured' };
    }
    const data = rawData as ReAuthJobPayload;
    const isStop = jobName === 'reauth_stop' || data.action === 'stop';
    if (!isStop && (await hasActiveCallInProfile(deps, logger))) {
      logger.warn('Blocking reauth_start while a live call is active on the delegate profile');
      return { handled: false, action: 'reauth_blocked_active_call' };
    }
    const status = isStop
      ? await deps.reauthPortal.stopSession(data.reason ?? 'api_requested')
      : await deps.reauthPortal.startSession({
          ttlMs: data.ttlMs,
          targetUrl: data.targetUrl,
        });
    return {
      handled: true,
      action: status.active ? 'reauth_started' : 'reauth_stopped',
      reauthStatus: status,
    };
  }

  if (jobName === 'join_meeting') {
    const data = rawData as BotJoinJobPayload;
    const meeting = await deps.meetingRepo.findById(data.meetingId);
    if (!meeting) {
      logger.warn({ meetingId: data.meetingId }, 'Join job ignored: meeting not found');
      return { handled: false, action: 'meeting_not_found' };
    }

    if (!meeting.autoJoin || meeting.skipToday) {
      logger.info(
        { meetingId: meeting.id, autoJoin: meeting.autoJoin, skipToday: meeting.skipToday },
        'Join job skipped because autoJoin is disabled or skipToday is true',
      );
      return { handled: true, action: 'skipped_disabled' };
    }

    if (NON_JOINABLE_TERMINAL_STATES.has(meeting.state)) {
      return { handled: true, action: `ignored_in_state_${meeting.state}` };
    }

    await releaseReauthProfileIfActive(deps, jobName, logger);

    const acquired = await deps.lock.acquire(meeting.id);
    if (!acquired) {
      logger.info({ meetingId: meeting.id }, 'Join job skipped: meeting lock already held');
      return { handled: true, action: 'lock_busy' };
    }

    const stopRenew = deps.lock.startAutoRenew(meeting.id);
    const activeBotTtlMs = deps.activeBotTtlMs ?? DEFAULT_ACTIVE_BOT_TTL_MS;
    const activeBotRenewIntervalMs =
      deps.activeBotRenewIntervalMs ??
      Math.min(DEFAULT_ACTIVE_BOT_RENEW_INTERVAL_MS, Math.max(10_000, Math.floor(activeBotTtlMs / 3)));

    try {
      const callResult = await withActiveBotGuard(
        deps,
        {
          workerId: deps.workerId ?? 'meet-bot',
          meetingId: meeting.id,
          title: meeting.title,
          startedAt: new Date().toISOString(),
        },
        activeBotTtlMs,
        activeBotRenewIntervalMs,
        logger,
        async () => {
          const runner = deps.createRunner(meeting, data);
          return runner.run();
        },
      );
      return {
        handled: true,
        action: `call_${callResult.exitReason}`,
        callResult,
      };
    } finally {
      stopRenew();
      await deps.lock.release(meeting.id).catch((err) => {
        logger.warn(
          { meetingId: meeting.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to release Redis meeting lock',
        );
      });
    }
  }

  return { handled: false, action: 'unknown_job' };
}

export function createMeetBotWorker(redisUrl: string, deps: MeetBotWorkerDeps): Worker {
  const logger = deps.logger ?? createLogger({ name: 'meet-bot-worker' });
  const worker = new Worker(
    BOT_JOIN_QUEUE_NAME,
    async (job) => {
      return processMeetBotJob(job.name, job.data as MeetBotJobPayload, deps);
    },
    {
      connection: parseRedisConnection(redisUrl),
      // Hard invariant: 1 active call per worker node
      concurrency: 1,
      lockDuration: DEFAULT_WORKER_LOCK_DURATION_MS,
      stalledInterval: DEFAULT_WORKER_STALLED_INTERVAL_MS,
      maxStalledCount: DEFAULT_WORKER_MAX_STALLED_COUNT,
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 100 },
    },
  );

  worker.on('error', (err) => {
    logger.error({ err: err.message }, 'Meet-bot BullMQ worker error');
  });

  worker.on('failed', (job, err) => {
    logger.error(
      { jobId: job?.id, jobName: job?.name, err: err.message },
      'Meet-bot worker job failed',
    );
  });

  return worker;
}

export { DELEGATE_HEALTH_REDIS_KEY };

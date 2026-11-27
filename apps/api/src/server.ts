import net from 'node:net';
import tls from 'node:tls';
import {
  HybridRetriever,
  IncrementalContextIndexer,
  MeetingsQAService,
  PostCallSynthesizer,
  PreCallBriefCompiler,
  createVerlocClientFromConfig,
} from '@pikapi/ai-client';
import {
  LiveMeetingEventSchema,
  MetricsRegistry,
  OpsAlertNotifier,
  createLogger,
  parseConfig,
} from '@pikapi/core';
import {
  ActionItemRepository,
  AgentTurnRepository,
  ContextRepository,
  MeetingRepository,
  MeetingSummaryRepository,
  OAuthTokenRepository,
  PersonaProfileRepository,
  TranscriptRepository,
  UserRepository,
  checkDbHealth,
  createDb,
} from '@pikapi/db';
import {
  BullMqJobQueue,
  CalendarSyncService,
  GoogleCalendarClient,
  GoogleDriveClient,
  GoogleGmailClient,
  GoogleOAuthClient,
  GoogleTokenService,
  MeetingScheduler,
  WorkspaceContextSyncService,
  WorkspaceEmailer,
} from '@pikapi/google';
import { Redis } from 'ioredis';
import { buildApp } from './app.js';
import {
  InMemoryLoginRateLimiter,
  type LoginRateLimitResult,
  type LoginRateLimiter,
} from './plugins/auth.js';
import type { ProbeResult } from './routes/health.js';
import {
  DELEGATE_ACTIVE_BOT_REDIS_KEY,
  DELEGATE_HEALTH_REDIS_KEY,
  DELEGATE_REAUTH_REDIS_KEY,
  buildDefaultDryRunJobId,
  executeDelegateControlRpc,
  type ActiveBotStatus,
  type DelegateHealthStatus,
  type DryRunJobStatusResult,
  type DryRunMeetReportSummary,
  type ReAuthPortalStatus,
  type ServiceProbeStatus,
} from './routes/live.js';
import {
  PostCallPipelineService,
  createPostCallQueue,
  createPostCallWorker,
} from './workers/post-call.worker.js';
import {
  BullMqBotJoinDispatcher,
  DEFAULT_BOT_JOIN_JOB_OPTIONS,
  createBotJoinQueue,
  createSchedulerQueue,
  createSchedulerWorker,
} from './workers/scheduler.worker.js';

function encodeRespCommand(parts: readonly string[]): string {
  const chunks = [`*${parts.length}\r\n`];
  for (const part of parts) {
    const byteLen = Buffer.byteLength(part, 'utf8');
    chunks.push(`$${byteLen}\r\n${part}\r\n`);
  }
  return chunks.join('');
}

export async function probeRedis(redisUrl: string, timeoutMs = 2000): Promise<ProbeResult> {
  const started = performance.now();
  let parsed: URL;
  try {
    parsed = new URL(redisUrl);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      return { ok: false, latencyMs: 0, error: 'Invalid REDIS_URL protocol' };
    }
  } catch {
    return { ok: false, latencyMs: 0, error: 'Invalid REDIS_URL' };
  }

  const host = parsed.hostname || 'localhost';
  const port = parsed.port ? Number(parsed.port) : 6379;
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const useTls = parsed.protocol === 'rediss:';

  return new Promise((resolve) => {
    const socket = useTls
      ? tls.connect({ host, port, servername: host })
      : net.createConnection({ host, port });
    let settled = false;
    let buffer = '';

    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);

    const onReady = () => {
      const commands: string[] = [];
      if (password) {
        commands.push(
          username
            ? encodeRespCommand(['AUTH', username, password])
            : encodeRespCommand(['AUTH', password]),
        );
      }
      commands.push(encodeRespCommand(['PING']));
      socket.write(commands.join(''));
    };

    socket.on(useTls ? 'secureConnect' : 'connect', onReady);

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('+PONG')) {
        finish({ ok: true, latencyMs: Math.round(performance.now() - started) });
      } else if (buffer.includes('-ERR') || buffer.includes('-NOAUTH') || buffer.includes('-WRONGPASS')) {
        finish({
          ok: false,
          latencyMs: Math.round(performance.now() - started),
          error: 'Redis authentication or protocol error',
        });
      }
    });

    socket.on('timeout', () => {
      finish({
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: 'Redis probe timed out',
      });
    });

    socket.on('error', (err) => {
      finish({
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: err.message,
      });
    });
  });
}

function createRedisBackedLoginRateLimiter(
  redis: Pick<Redis, 'get' | 'pttl' | 'incr' | 'pexpire' | 'del'>,
  options: { maxAttempts?: number; windowMs?: number } = {},
): LoginRateLimiter {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 10);
  const windowMs = Math.max(1_000, options.windowMs ?? 15 * 60_000);
  const fallback = new InMemoryLoginRateLimiter({ maxAttempts, windowMs });
  const prefix = 'pikapi:ratelimit:';

  return {
    check: async (key: string): Promise<LoginRateLimitResult> => {
      try {
        const redisKey = `${prefix}${key}`;
        const rawCount = await redis.get(redisKey);
        const count = rawCount ? Number.parseInt(rawCount, 10) : 0;
        if (Number.isFinite(count) && count >= maxAttempts) {
          const ttlMs = await redis.pttl(redisKey);
          return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((ttlMs > 0 ? ttlMs : windowMs) / 1000)),
          };
        }
        return { allowed: true, retryAfterSeconds: 0 };
      } catch {
        return fallback.check(key);
      }
    },
    recordFailure: async (key: string): Promise<LoginRateLimitResult> => {
      try {
        const redisKey = `${prefix}${key}`;
        const count = await redis.incr(redisKey);
        if (count === 1) {
          await redis.pexpire(redisKey, windowMs);
        }
        const allowed = count < maxAttempts;
        if (allowed) {
          return { allowed: true, retryAfterSeconds: 0 };
        }
        const ttlMs = await redis.pttl(redisKey);
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((ttlMs > 0 ? ttlMs : windowMs) / 1000)),
        };
      } catch {
        return fallback.recordFailure(key);
      }
    },
    reset: async (key: string): Promise<void> => {
      fallback.reset(key);
      await redis.del(`${prefix}${key}`).catch(() => undefined);
    },
  };
}

async function probeVerloc(baseUrl: string, apiKey?: string): Promise<ServiceProbeStatus> {
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  timer.unref?.();

  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: controller.signal,
    });
    return {
      configured: true,
      ok: res.ok,
      latencyMs: Math.round(performance.now() - started),
      ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : 'Verloc probe failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const logger = createLogger({ name: 'pikapi-api', level: config.LOG_LEVEL });
  const alertNotifier = new OpsAlertNotifier({
    webhookUrl: config.ALERT_WEBHOOK_URL,
    serviceName: 'pikapi-api',
    logger,
  });
  const metricsRegistry = new MetricsRegistry();
  metricsRegistry.registerGauge('pikapi_queue_jobs', 'BullMQ job counts by queue and state');
  metricsRegistry.registerGauge('pikapi_active_bot_call', 'Whether a live Meet-Bot call is currently active (1=yes, 0=no)');
  metricsRegistry.registerGauge('pikapi_delegate_auth_valid', 'Delegate Chromium session health (1=valid, 0=expired/unknown)');
  metricsRegistry.registerCounter('pikapi_post_call_jobs_total', 'Post-call synthesis jobs processed');
  metricsRegistry.registerCounter('pikapi_scheduler_jobs_total', 'Scheduler worker jobs processed');

  const { db, close: closeDb } = createDb(config.DATABASE_URL, {
    max: config.PG_POOL_MAX,
    onError: (err) => {
      logger.error({ err: err.message }, 'Unexpected Postgres pool idle client error');
      void alertNotifier.notify({
        severity: 'warn',
        component: 'postgres',
        event: 'pool_idle_error',
        message: err.message,
      });
    },
  });

  const userRepo = new UserRepository(db);
  const oauthTokenRepo = new OAuthTokenRepository(db);
  const personaRepo = new PersonaProfileRepository(db);
  const contextRepo = new ContextRepository(db);
  const meetingRepo = new MeetingRepository(db);
  const transcriptRepo = new TranscriptRepository(db);
  const agentTurnRepo = new AgentTurnRepository(db);
  const summaryRepo = new MeetingSummaryRepository(db);
  const actionItemRepo = new ActionItemRepository(db);

  const verloc = createVerlocClientFromConfig(config, { logger });
  const indexer = new IncrementalContextIndexer({
    contextRepo,
    embeddingsClient: verloc,
    logger,
  });
  const retriever = new HybridRetriever({
    contextRepo,
    embeddingsClient: verloc,
    logger,
  });

  const resolveOwnerUser = async (email: string) => {
    const existing = await userRepo.findByEmail(email);
    if (existing) {
      return {
        id: existing.id,
        email: existing.email,
        delegateEmail: existing.delegateEmail,
        displayName: existing.displayName,
      };
    }
    const created = await userRepo.upsert({
      email,
      delegateEmail: config.DELEGATE_EMAIL ?? email,
      displayName: email.split('@')[0] || 'Owner',
    });
    return {
      id: created.id,
      email: created.email,
      delegateEmail: created.delegateEmail,
      displayName: created.displayName,
    };
  };

  const oauthClient = new GoogleOAuthClient({
    clientId: config.GOOGLE_CLIENT_ID ?? '',
    clientSecret: config.GOOGLE_CLIENT_SECRET ?? '',
    redirectUri:
      config.GOOGLE_REDIRECT_URI ??
      `http://localhost:${config.API_PORT}/api/oauth/google/callback`,
  });

  const tokenService = new GoogleTokenService({
    oauthClient,
    tokenRepo: oauthTokenRepo,
    masterEncryptionKey: config.MASTER_ENCRYPTION_KEY,
    meetingRepo,
    logger,
  });

  const getOwnerAccessToken = async (): Promise<string> => {
    const owner = await resolveOwnerUser(config.OWNER_EMAIL);
    return tokenService.getValidAccessToken(owner.id);
  };

  const forceRefreshOwnerAccessToken = async (): Promise<string> => {
    const owner = await resolveOwnerUser(config.OWNER_EMAIL);
    return tokenService.getValidAccessToken(owner.id, { forceRefresh: true });
  };

  const calendarClient = new GoogleCalendarClient({
    getAccessToken: getOwnerAccessToken,
    onUnauthorized: forceRefreshOwnerAccessToken,
    logger,
  });
  const gmailClient = new GoogleGmailClient({
    getAccessToken: getOwnerAccessToken,
    onUnauthorized: forceRefreshOwnerAccessToken,
    logger,
  });
  const driveClient = new GoogleDriveClient({
    getAccessToken: getOwnerAccessToken,
    onUnauthorized: forceRefreshOwnerAccessToken,
    logger,
  });

  const schedulerQueue = createSchedulerQueue(config.REDIS_URL);
  const botJoinQueue = createBotJoinQueue(config.REDIS_URL);
  const postCallQueue = createPostCallQueue(config.REDIS_URL);
  schedulerQueue.on('error', (err) => {
    logger.warn({ err: err.message }, 'Scheduler queue Redis error');
  });
  botJoinQueue.on('error', (err) => {
    logger.warn({ err: err.message }, 'Bot join queue Redis error');
  });
  postCallQueue.on('error', (err) => {
    logger.warn({ err: err.message }, 'Post-call queue Redis error');
  });

  const redisPub = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const redisSub = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  redisPub.on('error', (err) => {
    logger.warn({ err: err.message }, 'API Redis publisher error');
  });
  redisSub.on('error', (err) => {
    logger.warn({ err: err.message }, 'API Redis subscriber error');
  });

  const channelListeners = new Map<string, Set<(msg: string) => void>>();
  const pendingSubscribes = new Map<string, Promise<unknown>>();
  redisSub.on('message', (channel, message) => {
    const listeners = channelListeners.get(channel);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(message);
      } catch (err) {
        logger.warn(
          { channel, err: err instanceof Error ? err.message : String(err) },
          'Redis channel listener threw synchronously',
        );
      }
    }
  });

  const subscribeChannel = async (
    channel: string,
    listener: (msg: string) => void,
  ): Promise<() => Promise<void>> => {
    let set = channelListeners.get(channel);
    let subPromise = pendingSubscribes.get(channel);

    if (!set) {
      set = new Set();
      channelListeners.set(channel, set);
      subPromise = redisSub.subscribe(channel);
      pendingSubscribes.set(channel, subPromise);
    }
    set.add(listener);

    if (subPromise) {
      try {
        await subPromise;
      } catch (err) {
        const current = channelListeners.get(channel);
        current?.delete(listener);
        if (current && current.size === 0) {
          channelListeners.delete(channel);
        }
        throw err;
      } finally {
        if (pendingSubscribes.get(channel) === subPromise) {
          pendingSubscribes.delete(channel);
        }
      }
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const current = channelListeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        channelListeners.delete(channel);
        await redisSub.unsubscribe(channel).catch(() => undefined);
      }
    };
  };

  const sendDelegateControlRpc = async (
    action: 'start_reauth' | 'stop_reauth' | 'status_reauth',
    extra: { ttlMs?: number } = {},
  ): Promise<ReAuthPortalStatus> => {
    return executeDelegateControlRpc(
      {
        subscribeChannel,
        publishControl: (channel, payload) => redisPub.publish(channel, payload),
        timeoutMs: 60_000,
      },
      action,
      extra,
    );
  };

  const readCachedDelegateHealth = async (): Promise<DelegateHealthStatus | null> => {
    const raw = await redisPub.get(DELEGATE_HEALTH_REDIS_KEY).catch(() => null);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as DelegateHealthStatus;
    } catch {
      return null;
    }
  };

  const runDelegateAuthCanaryCheck = async (meeting: {
    id: string;
  }): Promise<{ ok: boolean; reason?: string }> => {
    const cached = await readCachedDelegateHealth();
    if (cached?.status === 'expired') {
      return {
        ok: false,
        reason: cached.reason ?? 'Delegate Chromium session expired',
      };
    }

    const lastCheckedMs = cached?.lastCheckedAt ? Date.parse(cached.lastCheckedAt) : Number.NaN;
    if (
      cached?.status === 'valid' &&
      Number.isFinite(lastCheckedMs) &&
      Date.now() - lastCheckedMs < 15 * 60_000
    ) {
      return { ok: true };
    }

    const jobId = `canary-${meeting.id}-${Date.now()}`;
    await botJoinQueue.add(
      'auth_canary',
      {
        delegateEmail: config.DELEGATE_EMAIL,
      },
      {
        jobId,
        attempts: 1,
        removeOnComplete: { count: 25, age: 86_400 },
        removeOnFail: { count: 25, age: 86_400 },
      },
    );

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const job = await botJoinQueue.getJob(jobId).catch(() => null);
      if (job) {
        const state = await job.getState().catch(() => 'unknown');
        if (state === 'completed') {
          const ret = job.returnvalue as
            | { canaryResult?: { ok: boolean; reason?: string } }
            | null
            | undefined;
          if (ret?.canaryResult) {
            return {
              ok: ret.canaryResult.ok,
              ...(ret.canaryResult.reason ? { reason: ret.canaryResult.reason } : {}),
            };
          }
          break;
        }
        if (state === 'failed') {
          return {
            ok: false,
            reason: job.failedReason ?? 'Delegate auth canary job failed',
          };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const refreshed = await readCachedDelegateHealth();
    if (refreshed?.status === 'valid') {
      return { ok: true };
    }
    if (refreshed?.status === 'expired') {
      return {
        ok: false,
        reason: refreshed.reason ?? 'Delegate Chromium session expired',
      };
    }
    return {
      ok: false,
      reason: 'Delegate auth canary timed out or meet-bot worker is offline',
    };
  };

  const jobQueue = new BullMqJobQueue(schedulerQueue);
  const scheduler = new MeetingScheduler({
    queue: jobQueue,
    logger,
  });

  const calendarSyncService = new CalendarSyncService({
    calendarClient,
    meetingRepo,
    personaRepo,
    scheduler,
    logger,
  });

  const contextSyncService = new WorkspaceContextSyncService({
    personaRepo,
    gmailClient,
    driveClient,
    indexer,
    logger,
  });

  const emailer = new WorkspaceEmailer({
    gmailClient,
    logger,
  });

  const briefCompiler = new PreCallBriefCompiler({
    chatClient: verloc,
    retriever,
    personaRepo,
    meetingRepo,
    summaryRepo,
    actionItemRepo,
    logger,
  });

  const synthesizer = new PostCallSynthesizer({
    chatClient: verloc,
    logger,
  });

  const meetingsQA = new MeetingsQAService({
    chatClient: verloc,
    retriever,
    transcriptRepo,
    meetingRepo,
    summaryRepo,
    personaRepo,
    logger,
  });

  const publicWebUrl = (config.PUBLIC_WEB_URL ?? `http://localhost:${config.WEB_PORT}`).replace(
    /\/+$/,
    '',
  );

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
    dashboardUrl: publicWebUrl,
    logger,
  });

  const schedulerWorker = createSchedulerWorker(config.REDIS_URL, {
    calendarSyncService,
    meetingRepo,
    userRepo,
    briefCompiler,
    tokenService,
    emailer,
    botDispatcher: new BullMqBotJoinDispatcher(botJoinQueue),
    runAuthCanary: runDelegateAuthCanaryCheck,
    defaultDelegateEmail: config.DELEGATE_EMAIL,
    dashboardUrl: publicWebUrl,
    logger,
  });
  schedulerWorker.on('error', (err) => {
    logger.warn({ err: err.message }, 'Scheduler worker Redis error');
  });
  schedulerWorker.on('completed', (job) => {
    metricsRegistry.incCounter('pikapi_scheduler_jobs_total', {
      job: job.name,
      outcome: 'completed',
    });
  });
  schedulerWorker.on('failed', (job, err) => {
    metricsRegistry.incCounter('pikapi_scheduler_jobs_total', {
      job: job?.name ?? 'unknown',
      outcome: 'failed',
    });
    void alertNotifier.notify({
      severity: 'warn',
      component: 'scheduler-worker',
      event: 'job_failed',
      message: `Scheduler job ${job?.name ?? 'unknown'} (${job?.id ?? 'n/a'}) failed: ${err.message}`,
      dedupeKey: `scheduler-failed:${job?.name ?? 'unknown'}`,
      details: { jobId: job?.id, jobName: job?.name },
    });
  });

  const postCallWorker = createPostCallWorker(config.REDIS_URL, {
    postCallPipeline,
    logger,
  });
  postCallWorker.on('error', (err) => {
    logger.warn({ err: err.message }, 'Post-call worker Redis error');
  });
  postCallWorker.on('completed', () => {
    metricsRegistry.incCounter('pikapi_post_call_jobs_total', { outcome: 'completed' });
  });
  postCallWorker.on('failed', (job, err) => {
    metricsRegistry.incCounter('pikapi_post_call_jobs_total', { outcome: 'failed' });
    void alertNotifier.notify({
      severity: 'critical',
      component: 'post-call-worker',
      event: 'synthesis_failed',
      message: `Post-call synthesis failed for job ${job?.id ?? 'unknown'}: ${err.message}`,
      dedupeKey: `post-call-failed:${job?.id ?? 'unknown'}`,
      details: { jobId: job?.id, attemptsMade: job?.attemptsMade },
    });
  });

  const cookieSecure = config.COOKIE_SECURE ?? config.NODE_ENV === 'production';
  const loginRateLimiter = createRedisBackedLoginRateLimiter(redisPub);

  const collectRuntimeMetrics = async (registry: MetricsRegistry): Promise<void> => {
    const queueList = [
      { name: 'scheduler', queue: schedulerQueue },
      { name: 'bot_join', queue: botJoinQueue },
      { name: 'post_call', queue: postCallQueue },
    ] as const;

    await Promise.all([
      ...queueList.map(async ({ name, queue }) => {
        try {
          const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
          for (const [state, count] of Object.entries(counts)) {
            registry.setGauge('pikapi_queue_jobs', count, { queue: name, state });
          }
        } catch {
          // ignore transient Redis errors during scrape
        }
      }),
      (async () => {
        const rawBot = await redisPub.get(DELEGATE_ACTIVE_BOT_REDIS_KEY).catch(() => null);
        registry.setGauge('pikapi_active_bot_call', rawBot ? 1 : 0);
      })(),
      (async () => {
        const health = await readCachedDelegateHealth();
        registry.setGauge('pikapi_delegate_auth_valid', health?.status === 'valid' ? 1 : 0);
      })(),
    ]);
  };

  const app = await buildApp({
    config,
    loginRateLimiter,
    logger,
    metricsRegistry,
    probes: {
      checkDb: () => checkDbHealth(db),
      checkRedis: () => probeRedis(config.REDIS_URL),
      collectMetrics: collectRuntimeMetrics,
    },
    vault: {
      resolveOwnerUser,
      personaRepo,
      contextRepo,
      indexer,
      retriever,
    },
    google: {
      ownerEmail: config.OWNER_EMAIL,
      defaultDelegateEmail: config.DELEGATE_EMAIL,
      cookieSecure,
      successRedirectUrl: '/',
      webhookChannelToken: config.GOOGLE_WEBHOOK_CHANNEL_TOKEN,
      resolveOwnerUser,
      oauthClient,
      tokenService,
      meetingRepo,
      personaRepo,
      calendarSyncService,
      scheduler,
      contextSyncService,
    },
    intelligence: {
      resolveOwnerUser,
      meetingRepo,
      transcriptRepo,
      agentTurnRepo,
      summaryRepo,
      actionItemRepo,
      postCallPipeline,
      meetingsQA,
      indexer,
    },
    live: {
      defaultDelegateEmail: config.DELEGATE_EMAIL,
      resolveOwnerUser,
      meetingRepo,
      transcriptRepo,
      agentTurnRepo,
      scheduler,
      briefCompiler,
      botJoinService: {
        enqueueJoin: async (payload) => {
          const jobId = `join-${payload.meetingId}__${Date.now()}`;
          await botJoinQueue.add('join_meeting', payload, {
            ...DEFAULT_BOT_JOIN_JOB_OPTIONS,
            jobId,
          });
          return { jobId };
        },
      },
      subscribeEvents: async (channel, onEvent) => {
        return subscribeChannel(channel, (raw) => {
          try {
            const parsed = LiveMeetingEventSchema.safeParse(JSON.parse(raw));
            if (parsed.success) {
              onEvent(parsed.data);
            }
          } catch {
            // ignore malformed event JSON
          }
        });
      },
      publishCommand: async (channel, command) => {
        await redisPub.publish(channel, JSON.stringify(command));
      },
      getDelegateHealth: async (): Promise<DelegateHealthStatus> => {
        const cached = await readCachedDelegateHealth();
        if (cached) {
          return cached;
        }
        return {
          status: 'unknown',
          delegateEmail: config.DELEGATE_EMAIL ?? null,
          lastCheckedAt: null,
        };
      },
      getActiveBotStatus: async (): Promise<ActiveBotStatus | null> => {
        const raw = await redisPub.get(DELEGATE_ACTIVE_BOT_REDIS_KEY).catch(() => null);
        if (!raw) return null;
        try {
          return JSON.parse(raw) as ActiveBotStatus;
        } catch {
          return null;
        }
      },
      checkConnectivity: async () => {
        const [redisProbe, verlocProbe] = await Promise.all([
          probeRedis(config.REDIS_URL),
          probeVerloc(config.VERLOC_BASE_URL, config.VERLOC_API_KEY),
        ]);
        const deepgramConfigured = Boolean(config.DEEPGRAM_API_KEY?.trim());
        const fishConfigured = Boolean(config.FISH_AUDIO_API_KEY?.trim());
        return {
          redis: {
            configured: true,
            ok: redisProbe.ok,
            latencyMs: redisProbe.latencyMs,
            error: redisProbe.error,
          },
          verloc: verlocProbe,
          deepgram: {
            configured: deepgramConfigured,
            ok: deepgramConfigured,
          },
          fishAudio: {
            configured: fishConfigured,
            ok: fishConfigured,
          },
        };
      },
      reauthService: {
        start: async (opts) => {
          if (!config.NOVNC_PASSWORD || config.NOVNC_PASSWORD.trim().length === 0) {
            throw new Error('NOVNC_PASSWORD must be configured before starting re-auth');
          }
          return sendDelegateControlRpc('start_reauth', opts);
        },
        stop: async () => sendDelegateControlRpc('stop_reauth'),
        getStatus: async () => {
          const raw = await redisPub.get(DELEGATE_REAUTH_REDIS_KEY).catch(() => null);
          if (raw) {
            try {
              return JSON.parse(raw) as ReAuthPortalStatus;
            } catch {
              // ignore
            }
          }
          return { active: false, url: null, startedAt: null, expiresAt: null };
        },
      },
      dryRunService: {
        enqueue: async (input) => {
          const jobId = buildDefaultDryRunJobId();
          const leaveAfterMs = input.leaveAfterMs ?? 15_000;
          const sendTestChat = input.sendTestChat ?? false;
          await botJoinQueue.add(
            'dry_run_join',
            {
              meetUrl: input.meetUrl,
              meetingId: input.meetingId,
              delegateEmail: input.delegateEmail,
              leaveAfterMs,
              sendTestChat,
            },
            {
              jobId,
              attempts: 1,
              removeOnComplete: { count: 50, age: 86_400 },
              removeOnFail: { count: 50, age: 86_400 },
            },
          );
          return {
            queued: true,
            jobId,
            meetUrl: input.meetUrl,
            leaveAfterMs,
            sendTestChat,
          };
        },
        getStatus: async (jobId): Promise<DryRunJobStatusResult | null> => {
          const job = await botJoinQueue.getJob(jobId);
          if (!job) return null;
          const rawState = await job.getState();
          const state: DryRunJobStatusResult['state'] =
            rawState === 'waiting' ||
            rawState === 'active' ||
            rawState === 'completed' ||
            rawState === 'failed' ||
            rawState === 'delayed'
              ? rawState
              : 'unknown';
          const ret = job.returnvalue as
            | { dryRunReport?: DryRunMeetReportSummary }
            | null
            | undefined;
          const data = job.data as { meetUrl?: string } | undefined;
          return {
            jobId,
            state,
            ...(data?.meetUrl ? { meetUrl: data.meetUrl } : {}),
            report: ret?.dryRunReport ?? null,
            ...(job.failedReason ? { failedReason: job.failedReason } : {}),
          };
        },
      },
    },
  });

  // Best-effort boot-time registration of background 5-min calendar reconcile
  // for an already-connected owner so restarts/Redis flushes never stall sync.
  try {
    const existingOwner = await userRepo.findByEmail(config.OWNER_EMAIL);
    if (existingOwner) {
      const oauthStatus = await tokenService.getStatus(existingOwner.id);
      if (oauthStatus.connected && !oauthStatus.needsAuth) {
        await scheduler.ensureCalendarReconcileJob(existingOwner.id);
        logger.info({ userId: existingOwner.id }, 'Ensured background calendar reconcile schedule at startup');
      }
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Boot-time calendar reconcile registration skipped',
    );
  }

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) {
      logger.warn({ signal }, 'Shutdown already in progress; ignoring duplicate signal');
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down Pikapi API server');

    // Watchdog guarantees process exits even if an upstream resource hangs
    const forceExitTimer = setTimeout(() => {
      logger.error({ signal }, 'Graceful shutdown timed out after 15s; forcing exit');
      process.exit(1);
    }, 15_000);
    forceExitTimer.unref?.();

    const closeStep = async (name: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (err) {
        logger.warn(
          { step: name, err: err instanceof Error ? err.message : String(err) },
          'Error during shutdown step',
        );
      }
    };

    // 1. Stop accepting new HTTP requests & close active SSE streams first
    await closeStep('fastify', () => app.close());
    // 2. Drain BullMQ workers before closing queues & Redis
    await closeStep('postCallWorker', () => postCallWorker.close());
    await closeStep('schedulerWorker', () => schedulerWorker.close());
    // 3. Close BullMQ queues
    await closeStep('postCallQueue', () => postCallQueue.close());
    await closeStep('jobQueue', () => jobQueue.close());
    await closeStep('botJoinQueue', () => botJoinQueue.close());
    // 4. Close Redis pub/sub clients
    await closeStep('redisSub', () => redisSub.quit().catch(() => redisSub.disconnect()));
    await closeStep('redisPub', () => redisPub.quit().catch(() => redisPub.disconnect()));
    // 5. Close Postgres pool last so in-flight workers/requests finish DB writes
    await closeStep('postgres', () => closeDb());

    clearTimeout(forceExitTimer);
    process.exit(exitCode);
  };

  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    logger.error({ err: message }, 'Unhandled promise rejection in Pikapi API server');
    void alertNotifier.notify({
      severity: 'warn',
      component: 'process',
      event: 'unhandled_rejection',
      message,
    });
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err: err.message }, 'Uncaught exception in Pikapi API server');
    void alertNotifier
      .notify({
        severity: 'critical',
        component: 'process',
        event: 'uncaught_exception',
        message: err.message,
      })
      .finally(() => {
        void shutdown('uncaughtException', 1);
      });
  });

  await app.listen({ host: config.API_HOST, port: config.API_PORT });
  logger.info(
    {
      host: config.API_HOST,
      port: config.API_PORT,
      alertsEnabled: alertNotifier.isEnabled(),
    },
    'Pikapi API server listening',
  );
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error('Fatal error starting Pikapi API server:', err);
    process.exit(1);
  });
}

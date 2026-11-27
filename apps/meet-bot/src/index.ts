import { randomUUID } from 'node:crypto';
import {
  HybridRetriever,
  LiveTurnOrchestrator,
  createVerlocClientFromConfig,
} from '@pikapi/ai-client';
import { OpsAlertNotifier, createLogger, parseConfig } from '@pikapi/core';
import {
  AgentTurnRepository,
  ContextRepository,
  MeetingRepository,
  PersonaProfileRepository,
  TranscriptRepository,
  UserRepository,
  createDb,
} from '@pikapi/db';
import { SelfHostedChromiumTransport } from '@pikapi/transport';
import {
  DeepgramAuraTTSAdapter,
  DeepgramSTTAdapter,
  FishAudioTTSAdapter,
  ResilientTTSRouter,
} from '@pikapi/voice';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { LiveCallRunner } from './call-runner.js';
import { BOT_JOIN_QUEUE_NAME, meetingEventsChannel } from './constants.js';
import { ReAuthPortalController } from './reauth-portal.js';
import {
  DELEGATE_ACTIVE_BOT_REDIS_KEY,
  DELEGATE_CONTROL_CHANNEL,
  RedisMeetingLock,
  createMeetBotWorker,
  createPostCallQueue,
  createRedisPubSubBridge,
  parseRedisConnection,
  type MeetBotJobResult,
} from './worker.js';

export * from './constants.js';
export * from './call-runner.js';
export * from './canary.js';
export * from './reauth-portal.js';
export * from './dry-run.js';
export * from './worker.js';

interface DelegateControlRequest {
  requestId?: string;
  action: 'start_reauth' | 'stop_reauth' | 'status_reauth';
  ttlMs?: number;
  targetUrl?: string;
  replyChannel?: string;
}

const SHUTDOWN_FORCE_EXIT_MS = 20_000;

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const logger = createLogger({ name: 'pikapi-meet-bot', level: config.LOG_LEVEL });
  const workerId = process.env.MEET_BOT_WORKER_ID ?? `meet-bot-${randomUUID().slice(0, 8)}`;
  const alertNotifier = new OpsAlertNotifier({
    webhookUrl: config.ALERT_WEBHOOK_URL,
    serviceName: 'pikapi-meet-bot',
    logger,
  });

  const { db, close: closeDb } = createDb(config.DATABASE_URL, {
    max: config.PG_POOL_MAX,
    onError: (err) => {
      logger.error({ err: err.message }, 'Unexpected Postgres pool idle client error in meet-bot');
      void alertNotifier.notify({
        severity: 'warn',
        component: 'postgres',
        event: 'pool_idle_error',
        message: err.message,
      });
    },
  });
  const userRepo = new UserRepository(db);
  const personaRepo = new PersonaProfileRepository(db);
  const contextRepo = new ContextRepository(db);
  const meetingRepo = new MeetingRepository(db);
  const transcriptRepo = new TranscriptRepository(db);
  const agentTurnRepo = new AgentTurnRepository(db);

  const verloc = createVerlocClientFromConfig(config, { logger });
  const retriever = new HybridRetriever({
    contextRepo,
    embeddingsClient: verloc,
    logger,
  });

  // Share a single worker-level ResilientTTSRouter so auth/billing cooldowns
  // (e.g. Fish Audio 402) persist across calls instead of stalling Turn 1 every call.
  const fishTts = new FishAudioTTSAdapter({
    apiKey: config.FISH_AUDIO_API_KEY ?? '',
    referenceId: config.FISH_AUDIO_VOICE_ID,
    model: config.FISH_AUDIO_MODEL,
    logger,
  });
  const deepgramTts = new DeepgramAuraTTSAdapter({
    apiKey: config.DEEPGRAM_API_KEY ?? '',
    logger,
  });
  const ttsPrimaryPref = (process.env.TTS_PRIMARY_PROVIDER ?? '').trim().toLowerCase();
  const useDeepgramPrimary =
    ttsPrimaryPref === 'deepgram' || (!config.FISH_AUDIO_API_KEY && Boolean(config.DEEPGRAM_API_KEY));
  const sharedTts = new ResilientTTSRouter({
    primary: useDeepgramPrimary ? deepgramTts : fishTts,
    fallback: useDeepgramPrimary ? fishTts : deepgramTts,
    logger,
  });
  logger.info(
    { primaryTts: sharedTts.name, preferDeepgram: useDeepgramPrimary },
    'Configured shared TTS router',
  );

  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const controlSub = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  redis.on('error', (err) => {
    logger.warn({ err: err.message }, 'Meet-bot Redis client error');
  });
  controlSub.on('error', (err) => {
    logger.warn({ err: err.message }, 'Meet-bot control subscriber Redis error');
  });

  const pubSubBridge = createRedisPubSubBridge(config.REDIS_URL, logger);
  const postCallQueue = createPostCallQueue(config.REDIS_URL);
  postCallQueue.on('error', (err) => {
    logger.warn({ err: err.message }, 'Post-call queue Redis error');
  });
  const botJoinQueue = new Queue(BOT_JOIN_QUEUE_NAME, {
    connection: parseRedisConnection(config.REDIS_URL),
  });
  botJoinQueue.on('error', (err) => {
    logger.warn({ err: err.message }, 'Bot-join queue Redis error');
  });

  const userDataDir = process.env.DELEGATE_USER_DATA_DIR;
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH;

  let activeRunner: LiveCallRunner | null = null;

  const reauthPortal = new ReAuthPortalController({
    userDataDir,
    executablePath,
    novncPassword: config.NOVNC_PASSWORD,
    publicBaseUrl: process.env.NOVNC_PUBLIC_URL ?? 'http://localhost',
    novncWebRoot: process.env.NOVNC_WEB_ROOT,
    redis,
    logger,
  });

  // Listen for synchronous control messages from apps/api (e.g. start/stop noVNC portal)
  controlSub.on('message', (channel, rawMsg) => {
    if (channel !== DELEGATE_CONTROL_CHANNEL) return;
    void (async () => {
      let req: DelegateControlRequest;
      try {
        req = JSON.parse(rawMsg) as DelegateControlRequest;
      } catch {
        return;
      }

      try {
        let status;
        if (req.action === 'start_reauth') {
          const activeBotKey = await redis.get(DELEGATE_ACTIVE_BOT_REDIS_KEY).catch(() => null);
          if (activeRunner !== null || (typeof activeBotKey === 'string' && activeBotKey.length > 0)) {
            throw new Error(
              'Cannot start re-auth portal while a live meeting call is active on the delegate profile',
            );
          }
          status = await reauthPortal.startSession({
            ttlMs: req.ttlMs,
            targetUrl: req.targetUrl,
          });
        } else if (req.action === 'stop_reauth') {
          status = await reauthPortal.stopSession('api_requested');
        } else {
          status = reauthPortal.getStatus();
        }
        if (req.replyChannel) {
          await redis
            .publish(req.replyChannel, JSON.stringify({ ok: true, status }))
            .catch(() => undefined);
        }

        // After stopping the noVNC sign-in portal, queue a serialized auth canary
        // on the concurrency=1 bot worker so it never collides with an immediate Dry-Run.
        if (req.action === 'stop_reauth' && !reauthPortal.getStatus().active) {
          await botJoinQueue
            .add(
              'auth_canary',
              {
                delegateEmail: config.DELEGATE_EMAIL,
                userDataDir,
              },
              {
                jobId: `post-reauth-canary-${Date.now()}`,
                attempts: 1,
                removeOnComplete: { count: 20 },
                removeOnFail: { count: 20 },
              },
            )
            .catch((canaryErr: unknown) => {
              logger.warn(
                { err: canaryErr instanceof Error ? canaryErr.message : String(canaryErr) },
                'Failed to enqueue post-reauth delegate auth canary',
              );
            });
        }
      } catch (err) {
        if (req.replyChannel) {
          await redis
            .publish(
              req.replyChannel,
              JSON.stringify({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }),
            )
            .catch(() => undefined);
        }
      }
    })();
  });
  await controlSub.subscribe(DELEGATE_CONTROL_CHANNEL);

  const lock = new RedisMeetingLock({
    redis,
    workerId,
    logger,
  });

  const worker = createMeetBotWorker(config.REDIS_URL, {
    workerId,
    lock,
    meetingRepo,
    activeBotStore: redis,
    reauthPortal,
    canaryDefaults: {
      delegateEmail: config.DELEGATE_EMAIL,
      userDataDir,
      executablePath,
      redis,
    },
    dryRunDefaults: {
      delegateEmail: config.DELEGATE_EMAIL,
      userDataDir,
      executablePath,
    },
    logger,
    createRunner: (meeting) => {
      const transport = new SelfHostedChromiumTransport({
        userDataDir,
        delegateEmail: config.DELEGATE_EMAIL,
        executablePath,
        logger,
      });

      const stt = new DeepgramSTTAdapter({
        apiKey: config.DEEPGRAM_API_KEY ?? '',
        endpointingMs: 300,
        meetingId: meeting.id,
        logger,
      });

      const turnOrchestrator = new LiveTurnOrchestrator({
        systemOneClient: verloc,
        chatClient: verloc,
        retriever,
        agentTurnRepo,
        onEvent: (event) => pubSubBridge.publishEvent(meetingEventsChannel(meeting.id), event),
        logger,
      });

      const runner = new LiveCallRunner({
        meeting,
        transport,
        stt,
        tts: sharedTts,
        turnOrchestrator,
        meetingRepo,
        transcriptRepo,
        agentTurnRepo,
        personaRepo,
        userRepo,
        workerId,
        ownerEmail: config.OWNER_EMAIL,
        delegateEmail: config.DELEGATE_EMAIL,
        requireTranscriptForBargeIn: true,
        turnPauseWaitMaxMs: 300,
        trailingSilenceFrames: 35,
        fadeOutMs: 5,
        publishEvent: (ch, ev) => pubSubBridge.publishEvent(ch, ev),
        subscribeCommands: (ch, handler) => pubSubBridge.subscribeCommands(ch, handler),
        enqueuePostCall: async (payload) => {
          await postCallQueue.add('post_call_synthesis', payload, {
            jobId: `post-call-${payload.meetingId}`,
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 100 },
          });
        },
        logger,
      });

      return {
        run: async () => {
          activeRunner = runner;
          try {
            return await runner.run();
          } finally {
            if (activeRunner === runner) {
              activeRunner = null;
            }
          }
        },
      };
    },
  });

  worker.on('completed', (job, rawResult) => {
    const result = rawResult as MeetBotJobResult | undefined;
    if (result?.callResult?.exitReason === 'needs_auth' || result?.canaryResult?.ok === false) {
      const reason =
        result.canaryResult?.record?.reason ??
        result.callResult?.error ??
        'Delegate session requires re-authentication';
      void alertNotifier.notify({
        severity: 'critical',
        component: 'meet-bot-worker',
        event: 'delegate_needs_auth',
        message: reason,
        dedupeKey: 'delegate-needs-auth',
        details: {
          jobId: job.id,
          jobName: job.name,
          meetingId: result.callResult?.meetingId,
        },
      });
    } else if (result?.callResult?.exitReason === 'error') {
      void alertNotifier.notify({
        severity: 'warn',
        component: 'meet-bot-worker',
        event: 'call_exited_with_error',
        message: result.callResult.error ?? 'Live call runner exited with an error',
        dedupeKey: `call-error:${result.callResult.meetingId}`,
        details: {
          jobId: job.id,
          meetingId: result.callResult.meetingId,
          finalState: result.callResult.finalState,
        },
      });
    }
  });
  worker.on('failed', (job, err) => {
    void alertNotifier.notify({
      severity: 'critical',
      component: 'meet-bot-worker',
      event: 'job_failed',
      message: `Meet-Bot job ${job?.name ?? 'unknown'} (${job?.id ?? 'n/a'}) failed: ${err.message}`,
      dedupeKey: `meet-bot-failed:${job?.name ?? 'unknown'}`,
      details: { jobId: job?.id, jobName: job?.name },
    });
  });

  logger.info(
    { workerId, alertsEnabled: alertNotifier.isEnabled() },
    'Pikapi Meet-Bot worker started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal, workerId }, 'Shutting down Pikapi Meet-Bot worker');

    const forceExitTimer = setTimeout(() => {
      logger.error({ signal, workerId }, 'Forced meet-bot exit after shutdown grace timeout');
      process.exit(1);
    }, SHUTDOWN_FORCE_EXIT_MS);
    forceExitTimer.unref?.();

    try {
      if (activeRunner) {
        logger.info({ signal, workerId }, 'Gracefully exiting active meeting call before shutdown');
        await activeRunner.requestStop(`worker_shutdown_${signal}`).catch(() => undefined);
      }
      await worker.close().catch(() => undefined);
      await reauthPortal.stopSession('worker_shutdown').catch(() => undefined);
      await botJoinQueue.close().catch(() => undefined);
      await postCallQueue.close().catch(() => undefined);
      await pubSubBridge.close().catch(() => undefined);
      await controlSub.unsubscribe(DELEGATE_CONTROL_CHANNEL).catch(() => undefined);
      await controlSub.quit().catch(() => controlSub.disconnect());
      await redis.quit().catch(() => redis.disconnect());
      await closeDb().catch(() => undefined);
    } finally {
      clearTimeout(forceExitTimer);
      process.exit(exitCode);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    logger.error({ err: message, workerId }, 'Unhandled promise rejection in Pikapi Meet-Bot worker');
    void alertNotifier.notify({
      severity: 'warn',
      component: 'process',
      event: 'unhandled_rejection',
      message,
    });
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err: err.message, workerId }, 'Uncaught exception in Pikapi Meet-Bot worker');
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
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error('Fatal error starting Pikapi Meet-Bot worker:', err);
    process.exit(1);
  });
}

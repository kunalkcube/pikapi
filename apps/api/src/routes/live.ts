import { randomUUID } from 'node:crypto';
import {
  BotCommandSchema,
  canTransition,
  type BotCommand,
  type LiveMeetingEvent,
  type MeetingState,
} from '@pikapi/core';
import type {
  AgentTurnRepository,
  MeetingRepository,
  MeetingRow,
  TranscriptRepository,
} from '@pikapi/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SECURITY_RESPONSE_HEADERS } from '../app.js';
import type { ResolvedOwnerUser } from './google.js';

export const DELEGATE_HEALTH_REDIS_KEY = 'pikapi:delegate:health';
export const DELEGATE_REAUTH_REDIS_KEY = 'pikapi:delegate:reauth';
export const DELEGATE_ACTIVE_BOT_REDIS_KEY = 'pikapi:delegate:active_bot';
export const DELEGATE_CONTROL_CHANNEL = 'pikapi:delegate:control';

export function meetingEventsChannel(meetingId: string): string {
  return `pikapi:meeting:${meetingId}:events`;
}

export function meetingCommandsChannel(meetingId: string): string {
  return `pikapi:meeting:${meetingId}:commands`;
}

export type AdHocJoinMode = 'OBSERVE_ONLY' | 'ASK_TO_SPEAK' | 'AUTO_ANSWER';

export interface DelegateHealthStatus {
  status: 'valid' | 'expired' | 'unknown';
  delegateEmail: string | null;
  lastCheckedAt: string | null;
  url?: string;
  redirectUrl?: string;
  reason?: string;
}

export interface ActiveBotStatus {
  workerId: string;
  meetingId: string;
  title: string;
  startedAt: string;
}

export interface ServiceProbeStatus {
  configured: boolean;
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface DelegateConnectivityReport {
  redis: ServiceProbeStatus;
  verloc: ServiceProbeStatus;
  deepgram: ServiceProbeStatus;
  fishAudio: ServiceProbeStatus;
}

export interface ReAuthPortalStatus {
  active: boolean;
  url: string | null;
  startedAt: string | null;
  expiresAt: string | null;
  display?: string;
  wsPort?: number;
  reason?: string;
}

export interface DryRunDispatchInput {
  meetUrl: string;
  meetingId?: string;
  delegateEmail?: string;
  leaveAfterMs?: number;
  sendTestChat?: boolean;
}

export interface DryRunDispatchResult {
  queued: boolean;
  jobId: string;
  meetUrl: string;
  leaveAfterMs: number;
  sendTestChat: boolean;
}

export interface DryRunMeetReportSummary {
  ok: boolean;
  meetUrl: string;
  meetingId?: string;
  joined: boolean;
  admitted: boolean;
  lobbyWaiting: boolean;
  lobbyDenied: boolean;
  chatPosted: boolean;
  audioInBytes: number;
  participantsCount: number;
  durationMs: number;
  error?: string;
}

export interface DryRunJobStatusResult {
  jobId: string;
  state: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed' | 'unknown';
  meetUrl?: string;
  report: DryRunMeetReportSummary | null;
  failedReason?: string;
}

export interface BotJoinEnqueuePayload {
  meetingId: string;
  userId: string;
  meetUrl: string;
  title: string;
  scheduledStart: string;
  scheduledEnd: string;
}

export interface LiveRouteDependencies {
  defaultDelegateEmail?: string;
  keepAliveIntervalMs?: number;
  resolveOwnerUser: (email: string) => Promise<ResolvedOwnerUser>;
  meetingRepo: Pick<MeetingRepository, 'findById'> &
    Partial<
      Pick<
        MeetingRepository,
        | 'upsertFromCalendar'
        | 'updateSettings'
        | 'transitionState'
        | 'findMatchingByMeetUrlInWindow'
      >
    >;
  onSseConnectionChange?: (delta: number) => void;
  transcriptRepo?: Pick<TranscriptRepository, 'listByMeeting'>;
  agentTurnRepo?: Pick<AgentTurnRepository, 'listByMeeting'>;
  subscribeEvents: (
    channel: string,
    onEvent: (event: LiveMeetingEvent) => void,
  ) => Promise<() => Promise<void> | void>;
  publishCommand: (channel: string, command: BotCommand) => Promise<void>;
  getDelegateHealth: () => Promise<DelegateHealthStatus>;
  getActiveBotStatus?: () => Promise<ActiveBotStatus | null>;
  checkConnectivity?: () => Promise<DelegateConnectivityReport>;
  reauthService: {
    start: (options?: { ttlMs?: number }) => Promise<ReAuthPortalStatus>;
    stop: () => Promise<ReAuthPortalStatus>;
    getStatus?: () => Promise<ReAuthPortalStatus>;
  };
  dryRunService: {
    enqueue: (input: DryRunDispatchInput) => Promise<DryRunDispatchResult>;
    getStatus?: (jobId: string) => Promise<DryRunJobStatusResult | null>;
  };
  botJoinService?: {
    enqueueJoin: (payload: BotJoinEnqueuePayload) => Promise<{ jobId: string }>;
  };
  scheduler?: {
    syncMeetingJobs: (meeting: MeetingRow) => Promise<unknown>;
  };
  briefCompiler?: {
    compileForMeeting: (input: { meetingId: string }) => Promise<unknown>;
  };
}

export interface DelegateControlRpcTransport {
  subscribeChannel: (
    channel: string,
    listener: (msg: string) => void,
  ) => Promise<() => Promise<void>>;
  publishControl: (channel: string, payload: string) => Promise<unknown>;
  timeoutMs?: number;
  requestIdFactory?: () => string;
}

/**
 * Executes a Redis pub/sub RPC against the meet-bot worker, guaranteeing that
 * the ephemeral reply channel subscription is active BEFORE publishing the request.
 */
export async function executeDelegateControlRpc(
  transport: DelegateControlRpcTransport,
  action: 'start_reauth' | 'stop_reauth' | 'status_reauth',
  extra: { ttlMs?: number } = {},
): Promise<ReAuthPortalStatus> {
  const requestId = transport.requestIdFactory ? transport.requestIdFactory() : randomUUID();
  const replyChannel = `pikapi:delegate:reply:${requestId}`;
  const timeoutMs = transport.timeoutMs ?? 60_000;

  let unsub: (() => Promise<void>) | null = null;
  let timeout: NodeJS.Timeout | null = null;
  let settled = false;

  try {
    let resolveReply!: (value: ReAuthPortalStatus) => void;
    let rejectReply!: (reason: Error) => void;

    const replyPromise = new Promise<ReAuthPortalStatus>((resolve, reject) => {
      resolveReply = resolve;
      rejectReply = reject;
    });

    const settleResolve = (value: ReAuthPortalStatus) => {
      if (settled) return;
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      resolveReply(value);
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      rejectReply(err);
    };

    timeout = setTimeout(() => {
      settleReject(new Error('Meet-bot worker did not respond to re-auth control request'));
    }, timeoutMs);
    timeout.unref?.();

    // Critical: await subscription BEFORE publishing so fast worker replies are never lost.
    unsub = await transport.subscribeChannel(replyChannel, (raw) => {
      if (settled) return;
      try {
        const parsed = JSON.parse(raw) as {
          ok: boolean;
          status?: ReAuthPortalStatus;
          error?: string;
        };
        if (!parsed.ok || !parsed.status) {
          settleReject(new Error(parsed.error ?? 'Re-auth control failed'));
        } else {
          settleResolve(parsed.status);
        }
      } catch (err) {
        settleReject(err instanceof Error ? err : new Error('Invalid re-auth reply'));
      }
    });

    await transport.publishControl(
      DELEGATE_CONTROL_CHANNEL,
      JSON.stringify({
        requestId,
        action,
        replyChannel,
        ...(extra.ttlMs !== undefined ? { ttlMs: extra.ttlMs } : {}),
      }),
    );

    return await replyPromise;
  } finally {
    settled = true;
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    if (unsub) {
      await Promise.resolve(unsub()).catch(() => undefined);
    }
  }
}

const ACTIVE_MEETING_STATES: ReadonlySet<MeetingState> = new Set<MeetingState>([
  'JOINING',
  'IN_LOBBY',
  'ACTIVE_LISTENING',
  'SPEAKING',
  'SHADOW_NOTETAKER',
]);

const TERMINAL_MEETING_STATES: ReadonlySet<MeetingState> = new Set<MeetingState>([
  'POST_PROCESSING',
  'READY',
]);

const MEET_CODE_RE = /^[a-zA-Z0-9-]{3,64}$/;

/**
 * Strictly validates a Google Meet URL to prevent SSRF, open redirects,
 * embedded credentials, non-standard ports, and malformed paths.
 */
export function parseGoogleMeetUrl(rawUrl: string): { normalizedUrl: string; code: string } | null {
  try {
    const trimmed = rawUrl.trim();
    if (trimmed.length === 0 || trimmed.length > 512) return null;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname.toLowerCase() !== 'meet.google.com') return null;
    // Reject embedded credentials and non-default ports
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.port !== '') return null;
    // Reject path traversal or unexpected nested path segments
    if (parsed.pathname.includes('..') || parsed.pathname.includes('\\')) return null;

    const segments = parsed.pathname
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length !== 1) return null;

    const code = segments[0];
    if (!code || !MEET_CODE_RE.test(code)) return null;

    return {
      normalizedUrl: `https://meet.google.com/${code}`,
      code,
    };
  } catch {
    return null;
  }
}

const MeetingIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const DryRunJobIdParamsSchema = z.object({
  jobId: z.string().min(1).max(128),
});

const ReAuthBodySchema = z.object({
  action: z.enum(['start', 'stop']).default('start'),
  ttlMs: z.coerce.number().int().positive().max(3_600_000).optional(),
});

const GoogleMeetUrlSchema = z
  .string()
  .trim()
  .refine((val) => parseGoogleMeetUrl(val) !== null, {
    message: 'Must be a valid https://meet.google.com/... meeting URL',
  });

const DryRunBodySchema = z.object({
  meetUrl: GoogleMeetUrlSchema,
  meetingId: z.string().uuid().optional(),
  leaveAfterMs: z.coerce.number().int().positive().max(120_000).default(15_000),
  sendTestChat: z.boolean().default(false),
});

const JoinNowBodySchema = z.object({
  meetUrl: GoogleMeetUrlSchema,
  title: z.string().trim().min(1).max(200).optional(),
  mode: z.enum(['OBSERVE_ONLY', 'ASK_TO_SPEAK', 'AUTO_ANSWER']).optional(),
});

function sendValidationError(reply: FastifyReply, error: z.ZodError) {
  return reply.code(400).send({
    error: 'invalid_request',
    message: error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '),
    issues: error.issues,
  });
}

async function requireSessionOwner(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: LiveRouteDependencies,
): Promise<ResolvedOwnerUser | null> {
  const email = request.sessionUser?.email;
  if (!email) {
    await reply.code(401).send({
      error: 'unauthorized',
      message: 'Valid owner session required',
    });
    return null;
  }
  return deps.resolveOwnerUser(email);
}

export async function registerLiveRoutes(
  app: FastifyInstance,
  deps: LiveRouteDependencies,
): Promise<void> {
  const keepAliveMs = deps.keepAliveIntervalMs ?? 15_000;
  const activeSseCleanups = new Set<() => void>();

  // Ensure open hijacked SSE streams close cleanly on server shutdown
  app.addHook('onClose', async () => {
    for (const closeStream of [...activeSseCleanups]) {
      closeStream();
    }
    activeSseCleanups.clear();
  });

  // 0. Ad-Hoc Live Meeting Join (auto-attaches to existing scheduled meeting for same Meet URL)
  app.post('/api/meetings/join-now', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedBody = JoinNowBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    if (!deps.meetingRepo.upsertFromCalendar || !deps.botJoinService) {
      return reply.code(503).send({
        error: 'join_service_unavailable',
        message: 'Ad-hoc live join service is not configured',
      });
    }

    const meetInfo = parseGoogleMeetUrl(parsedBody.data.meetUrl)!;
    const now = new Date();
    const windowMs = 6 * 60 * 60 * 1000;
    const mode = parsedBody.data.mode;

    const existingMatch = deps.meetingRepo.findMatchingByMeetUrlInWindow
      ? await deps.meetingRepo.findMatchingByMeetUrlInWindow(
          user.id,
          meetInfo.normalizedUrl,
          new Date(now.getTime() - windowMs),
          new Date(now.getTime() + windowMs),
        )
      : null;

    if (existingMatch && ACTIVE_MEETING_STATES.has(existingMatch.state)) {
      return reply.code(409).send({
        error: 'meeting_already_active',
        meetingId: existingMatch.id,
        message: `Delegate is already active in "${existingMatch.title}" (${existingMatch.state})`,
      });
    }

    const activeBot = deps.getActiveBotStatus ? await deps.getActiveBotStatus() : null;
    if (activeBot && activeBot.meetingId && activeBot.meetingId !== existingMatch?.id) {
      return reply.code(409).send({
        error: 'delegate_busy',
        activeMeetingId: activeBot.meetingId,
        activeMeetingTitle: activeBot.title,
        message: `Delegate is already active in another meeting ("${activeBot.title}"). Leave it before joining a new call.`,
      });
    }

    let meeting: MeetingRow;
    let attachedExisting = false;

    if (existingMatch) {
      meeting = existingMatch;
      attachedExisting = true;
      if (
        (meeting.state === 'FAILED' || meeting.state === 'NEEDS_AUTH') &&
        deps.meetingRepo.transitionState &&
        canTransition(meeting.state, 'SCHEDULED')
      ) {
        meeting = await deps.meetingRepo.transitionState({
          id: meeting.id,
          userId: user.id,
          expectedVersion: meeting.version,
          fromState: meeting.state,
          toState: 'SCHEDULED',
          lastError: null,
        });
      }
      if (
        (mode || !meeting.autoJoin || meeting.skipToday) &&
        deps.meetingRepo.updateSettings
      ) {
        meeting = await deps.meetingRepo.updateSettings({
          id: meeting.id,
          userId: user.id,
          autoJoin: true,
          skipToday: false,
          ...(mode ? { morningNote: `Participation mode: ${mode}` } : {}),
        });
      }
    } else {
      const scheduledEnd = new Date(now.getTime() + 60 * 60 * 1000);
      const title = parsedBody.data.title ?? `Ad-Hoc Meet (${meetInfo.code})`;
      meeting = await deps.meetingRepo.upsertFromCalendar({
        userId: user.id,
        calendarEventId: `adhoc-${randomUUID()}`,
        meetUrl: meetInfo.normalizedUrl,
        title,
        description: mode ? `Ad-hoc live join (mode: ${mode})` : 'Ad-hoc live join',
        scheduledStart: now,
        scheduledEnd,
        autoJoin: true,
      });

      if (mode && deps.meetingRepo.updateSettings) {
        meeting = await deps.meetingRepo.updateSettings({
          id: meeting.id,
          userId: user.id,
          autoJoin: true,
          skipToday: false,
          morningNote: `Participation mode: ${mode}`,
        });
      }
    }

    const { jobId } = await deps.botJoinService.enqueueJoin({
      meetingId: meeting.id,
      userId: user.id,
      meetUrl: meeting.meetUrl ?? meetInfo.normalizedUrl,
      title: meeting.title,
      scheduledStart: meeting.scheduledStart.toISOString(),
      scheduledEnd: meeting.scheduledEnd.toISOString(),
    });

    return reply.code(202).send({
      ok: true,
      meetingId: meeting.id,
      jobId,
      meetUrl: meeting.meetUrl ?? meetInfo.normalizedUrl,
      status: meeting.state,
      title: meeting.title,
      attachedExisting,
      ...(mode ? { mode } : {}),
    });
  });

  // 0b. Manual Live Join for an Existing Meeting
  app.post('/api/meetings/:id/join', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    if (!deps.botJoinService) {
      return reply.code(503).send({
        error: 'join_service_unavailable',
        message: 'Live join service is not configured',
      });
    }

    const existing = await deps.meetingRepo.findById(parsedParams.data.id);
    if (!existing || existing.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    if (!existing.meetUrl) {
      return reply.code(400).send({
        error: 'missing_meet_url',
        message: 'Meeting does not have a Google Meet URL',
      });
    }

    const parsedMeet = parseGoogleMeetUrl(existing.meetUrl);
    if (!parsedMeet) {
      return reply.code(400).send({
        error: 'invalid_meet_url',
        message: 'Meeting URL must be a valid https://meet.google.com/... URL',
      });
    }

    if (TERMINAL_MEETING_STATES.has(existing.state)) {
      return reply.code(409).send({
        error: 'meeting_already_ended',
        message: `Cannot join a meeting in ${existing.state} state`,
      });
    }

    if (ACTIVE_MEETING_STATES.has(existing.state)) {
      return reply.code(409).send({
        error: 'meeting_already_active',
        message: `Delegate is already active in this meeting (${existing.state})`,
      });
    }

    const activeBot = deps.getActiveBotStatus ? await deps.getActiveBotStatus() : null;
    if (activeBot && activeBot.meetingId && activeBot.meetingId !== existing.id) {
      return reply.code(409).send({
        error: 'delegate_busy',
        activeMeetingId: activeBot.meetingId,
        activeMeetingTitle: activeBot.title,
        message: `Delegate is already active in another meeting ("${activeBot.title}"). Leave it before joining a new call.`,
      });
    }

    let meeting = existing;
    if (
      (meeting.state === 'FAILED' || meeting.state === 'NEEDS_AUTH') &&
      deps.meetingRepo.transitionState &&
      canTransition(meeting.state, 'SCHEDULED')
    ) {
      meeting = await deps.meetingRepo.transitionState({
        id: meeting.id,
        userId: user.id,
        expectedVersion: meeting.version,
        fromState: meeting.state,
        toState: 'SCHEDULED',
        lastError: null,
      });
    }

    if ((!meeting.autoJoin || meeting.skipToday) && deps.meetingRepo.updateSettings) {
      meeting = await deps.meetingRepo.updateSettings({
        id: meeting.id,
        userId: user.id,
        autoJoin: true,
        skipToday: false,
      });
    }

    const { jobId } = await deps.botJoinService.enqueueJoin({
      meetingId: meeting.id,
      userId: meeting.userId,
      meetUrl: parsedMeet.normalizedUrl,
      title: meeting.title,
      scheduledStart: meeting.scheduledStart.toISOString(),
      scheduledEnd: meeting.scheduledEnd.toISOString(),
    });

    return reply.code(202).send({
      ok: true,
      meetingId: meeting.id,
      jobId,
      status: meeting.state,
    });
  });

  // 0c. Retry / Reset a FAILED or NEEDS_AUTH Meeting
  app.post('/api/meetings/:id/retry', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    if (!deps.meetingRepo.transitionState) {
      return reply.code(503).send({
        error: 'retry_unavailable',
        message: 'Meeting state transition support is not configured',
      });
    }

    const existing = await deps.meetingRepo.findById(parsedParams.data.id);
    if (!existing || existing.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    if (existing.state !== 'FAILED' && existing.state !== 'NEEDS_AUTH') {
      return reply.code(409).send({
        error: 'meeting_not_retryable',
        message: `Only FAILED or NEEDS_AUTH meetings can be retried (current state: ${existing.state})`,
      });
    }

    const updated = await deps.meetingRepo.transitionState({
      id: existing.id,
      userId: user.id,
      expectedVersion: existing.version,
      fromState: existing.state,
      toState: 'SCHEDULED',
      lastError: null,
    });

    const scheduling = deps.scheduler ? await deps.scheduler.syncMeetingJobs(updated) : null;

    let briefCompiled = false;
    const nowMs = Date.now();
    const startsSoon =
      updated.scheduledStart.getTime() - nowMs <= 15 * 60_000 &&
      updated.scheduledEnd.getTime() > nowMs;

    if (
      deps.briefCompiler &&
      updated.meetUrl &&
      updated.autoJoin &&
      !updated.skipToday &&
      startsSoon
    ) {
      try {
        await deps.briefCompiler.compileForMeeting({ meetingId: updated.id });
        briefCompiled = true;
      } catch (err) {
        request.log.warn(
          {
            meetingId: updated.id,
            err: err instanceof Error ? err.message : String(err),
          },
          'Best-effort brief compilation on meeting retry failed',
        );
      }
    }

    return reply.code(200).send({
      ok: true,
      meetingId: updated.id,
      status: updated.state,
      briefCompiled,
      ...(scheduling ? { scheduling } : {}),
    });
  });

  // 1. Live Meeting SSE Stream
  app.get('/api/meetings/:id/stream', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const meetingId = parsedParams.data.id;
    const meeting = await deps.meetingRepo.findById(meetingId);
    if (!meeting || meeting.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    const [segments, turns] = await Promise.all([
      deps.transcriptRepo ? deps.transcriptRepo.listByMeeting(meetingId) : Promise.resolve([]),
      deps.agentTurnRepo ? deps.agentTurnRepo.listByMeeting(meetingId) : Promise.resolve([]),
    ]);

    reply.hijack();
    const rawRes = reply.raw;
    rawRes.writeHead(200, {
      ...SECURITY_RESPONSE_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    let keepAliveTimer: NodeJS.Timeout | null = null;
    let unsubscribe: (() => Promise<void> | void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSseCleanups.delete(cleanup);
      deps.onSseConnectionChange?.(-1);
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (unsubscribe) {
        const unsub = unsubscribe;
        unsubscribe = null;
        void Promise.resolve(unsub()).catch(() => undefined);
      }
      request.raw.off('close', cleanup);
      request.raw.off('aborted', cleanup);
      request.raw.off('error', cleanup);
      rawRes.off('close', cleanup);
      rawRes.off('error', cleanup);
      if (!rawRes.writableEnded && !rawRes.destroyed) {
        try {
          rawRes.end();
        } catch {
          // ignore socket close error
        }
      }
    };

    const writeRaw = (chunk: string) => {
      if (closed || rawRes.destroyed || rawRes.writableEnded) {
        return;
      }
      try {
        rawRes.write(chunk);
      } catch {
        cleanup();
      }
    };

    const writeSse = (eventName: string, payload: unknown) => {
      writeRaw(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    activeSseCleanups.add(cleanup);
    deps.onSseConnectionChange?.(1);
    request.raw.on('close', cleanup);
    request.raw.on('aborted', cleanup);
    request.raw.on('error', cleanup);
    rawRes.on('close', cleanup);
    rawRes.on('error', cleanup);

    writeSse('snapshot', {
      meeting: {
        id: meeting.id,
        title: meeting.title,
        state: meeting.state,
        version: meeting.version,
        meetUrl: meeting.meetUrl,
        scheduledStart: meeting.scheduledStart,
        scheduledEnd: meeting.scheduledEnd,
        joinedAt: meeting.joinedAt,
        endedAt: meeting.endedAt,
      },
      segments,
      turns,
      timestamp: new Date().toISOString(),
    });

    if (closed) {
      return;
    }

    try {
      const subCleanup = await deps.subscribeEvents(meetingEventsChannel(meetingId), (event) => {
        writeSse(event.type, event);
      });
      if (closed) {
        await Promise.resolve(subCleanup()).catch(() => undefined);
        return;
      }
      unsubscribe = subCleanup;
    } catch (err) {
      request.log.error(
        { meetingId, err: err instanceof Error ? err.message : String(err) },
        'Failed to subscribe to live meeting event stream',
      );
      cleanup();
      return;
    }

    if (keepAliveMs > 0 && !closed) {
      keepAliveTimer = setInterval(() => {
        writeRaw(': keepalive\n\n');
      }, keepAliveMs);
      keepAliveTimer.unref?.();
    }
  });

  // 2. Live Cockpit Bot Commands (mute, unmute, leave, whisper, approve_tier2, deny_tier2)
  app.post('/api/meetings/:id/commands', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const meetingId = parsedParams.data.id;
    const meeting = await deps.meetingRepo.findById(meetingId);
    if (!meeting || meeting.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    const rawBody =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};

    // Always bind meetingId and issuedBy from the authenticated session & route param
    const candidate = {
      ...rawBody,
      meetingId,
      issuedAt:
        typeof rawBody['issuedAt'] === 'string'
          ? rawBody['issuedAt']
          : new Date().toISOString(),
      issuedBy: user.email,
    };

    const parsedCommand = BotCommandSchema.safeParse(candidate);
    if (!parsedCommand.success) {
      return sendValidationError(reply, parsedCommand.error);
    }

    if (
      parsedCommand.data.type === 'dry_run_join' &&
      !parseGoogleMeetUrl(parsedCommand.data.meetUrl)
    ) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'meetUrl: Must be a valid https://meet.google.com/... meeting URL',
      });
    }

    await deps.publishCommand(meetingCommandsChannel(meetingId), parsedCommand.data);
    return reply.code(200).send({
      ok: true,
      command: parsedCommand.data,
    });
  });

  // 3. Delegate Health & Connectivity Check
  app.get('/api/delegate/health', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const [delegate, activeBot, connectivity] = await Promise.all([
      deps.getDelegateHealth(),
      deps.getActiveBotStatus ? deps.getActiveBotStatus() : Promise.resolve(null),
      deps.checkConnectivity ? deps.checkConnectivity() : Promise.resolve(null),
    ]);

    return reply.code(200).send({
      delegate: {
        ...delegate,
        delegateEmail:
          delegate.delegateEmail ?? user.delegateEmail ?? deps.defaultDelegateEmail ?? null,
      },
      activeBot,
      connectivity,
      checkedAt: new Date().toISOString(),
    });
  });

  // 4. Time-Boxed noVNC Re-Auth Session Status & Control
  app.get('/api/delegate/reauth', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const status: ReAuthPortalStatus = deps.reauthService.getStatus
      ? await deps.reauthService.getStatus()
      : { active: false, url: null, startedAt: null, expiresAt: null };

    return reply.code(200).send(status);
  });

  app.post('/api/delegate/reauth', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedBody = ReAuthBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    try {
      const status =
        parsedBody.data.action === 'stop'
          ? await deps.reauthService.stop()
          : await deps.reauthService.start({ ttlMs: parsedBody.data.ttlMs });
      return reply.code(200).send(status);
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const isConfigErr = rawMessage.includes('NOVNC_PASSWORD');
      if (!isConfigErr) {
        request.log.warn({ err: rawMessage }, 'Delegate re-auth control request failed');
      }
      return reply.code(isConfigErr ? 400 : 503).send({
        error: isConfigErr ? 'novnc_password_required' : 'reauth_unavailable',
        message: isConfigErr
          ? 'NOVNC_PASSWORD must be configured before starting re-auth'
          : 'Delegate re-auth service is currently unavailable',
      });
    }
  });

  // 5. Dry-Run Meet Verification Trigger & Status
  app.post('/api/delegate/dry-run', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedBody = DryRunBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    const meetInfo = parseGoogleMeetUrl(parsedBody.data.meetUrl)!;
    const result = await deps.dryRunService.enqueue({
      meetUrl: meetInfo.normalizedUrl,
      meetingId: parsedBody.data.meetingId,
      delegateEmail: user.delegateEmail ?? deps.defaultDelegateEmail,
      leaveAfterMs: parsedBody.data.leaveAfterMs,
      sendTestChat: parsedBody.data.sendTestChat,
    });

    return reply.code(202).send(result);
  });

  app.get('/api/delegate/dry-run/:jobId', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = DryRunJobIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    if (!deps.dryRunService.getStatus) {
      return reply.code(200).send({
        jobId: parsedParams.data.jobId,
        state: 'unknown',
        report: null,
      } satisfies DryRunJobStatusResult);
    }

    const status = await deps.dryRunService.getStatus(parsedParams.data.jobId);
    if (!status) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Dry-run job not found',
      });
    }

    return reply.code(200).send(status);
  });
}

export function buildDefaultDryRunJobId(): string {
  return `dry-run-${randomUUID().slice(0, 8)}`;
}

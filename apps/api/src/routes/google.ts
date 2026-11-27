import { randomBytes } from 'node:crypto';
import { timingSafeStringEqual } from '@pikapi/core';
import type { MeetingRepository, MeetingRow, PersonaProfileRepository } from '@pikapi/db';
import {
  GoogleNeedsAuthError,
  type CalendarSyncService,
  type GoogleOAuthClient,
  type GoogleTokenService,
  type MeetingScheduler,
  type WorkspaceContextSyncService,
} from '@pikapi/google';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

export const GOOGLE_OAUTH_STATE_COOKIE = 'pikapi_google_oauth_state';

export interface ResolvedOwnerUser {
  id: string;
  email: string;
  delegateEmail?: string;
}

export interface GoogleRouteDependencies {
  ownerEmail: string;
  defaultDelegateEmail?: string;
  cookieSecure?: boolean;
  successRedirectUrl?: string;
  webhookChannelToken?: string;
  resolveOwnerUser: (email: string) => Promise<ResolvedOwnerUser>;
  oauthClient: Pick<GoogleOAuthClient, 'buildAuthorizationUrl' | 'isConfigured'>;
  tokenService: Pick<
    GoogleTokenService,
    'getStatus' | 'storeCodeExchange' | 'disconnect'
  >;
  meetingRepo: Pick<
    MeetingRepository,
    'findById' | 'listUpcoming' | 'listRecent' | 'updateSettings'
  >;
  personaRepo: Pick<PersonaProfileRepository, 'findByUserId' | 'upsert'>;
  calendarSyncService: Pick<CalendarSyncService, 'syncUserCalendar'>;
  scheduler: Pick<MeetingScheduler, 'syncMeetingJobs' | 'ensureCalendarReconcileJob'>;
  contextSyncService: Pick<WorkspaceContextSyncService, 'syncUserContext'>;
}

const MeetingIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const ListMeetingsQuerySchema = z.object({
  filter: z.enum(['upcoming', 'recent', 'all']).default('all'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const PatchMeetingSettingsBodySchema = z
  .object({
    autoJoin: z.boolean().optional(),
    skipToday: z.boolean().optional(),
    morningNote: z.string().trim().max(4000).nullable().optional(),
  })
  .refine(
    (val) =>
      val.autoJoin !== undefined ||
      val.skipToday !== undefined ||
      val.morningNote !== undefined,
    { message: 'At least one of autoJoin, skipToday, or morningNote must be provided' },
  );

const UpdateAllowlistsBodySchema = z.object({
  gmailAllowlist: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
  driveAllowlist: z.array(z.string().trim().min(1).max(300)).max(200).optional(),
});

const GoogleOAuthCallbackQuerySchema = z.object({
  code: z.string().min(1).max(2048).optional(),
  state: z.string().min(1).max(256).optional(),
  error: z.string().max(128).optional(),
});

function isSafeRedirectTarget(target: string | undefined): target is string {
  if (!target) return false;
  return target.startsWith('/') && !target.startsWith('//') && !target.includes('\\');
}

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
  deps: GoogleRouteDependencies,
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

function formatMeetingResponse(row: MeetingRow) {
  const brief = row.compiledBriefJson;
  return {
    id: row.id,
    userId: row.userId,
    calendarEventId: row.calendarEventId,
    meetUrl: row.meetUrl,
    title: row.title,
    description: row.description,
    attendees: row.attendeesJson,
    scheduledStart: row.scheduledStart,
    scheduledEnd: row.scheduledEnd,
    state: row.state,
    version: row.version,
    autoJoin: row.autoJoin,
    skipToday: row.skipToday,
    morningNote: row.morningNote,
    briefPreview: brief
      ? {
          compiledAt: brief.compiledAt,
          summary: brief.summary,
          recentDecisionsCount: brief.recentDecisions.length,
          openActionItemsCount: brief.openActionItems.length,
          keyFactsCount: brief.keyFacts.length,
        }
      : null,
    compiledBriefJson: row.compiledBriefJson,
    lastError: row.lastError,
    joinedAt: row.joinedAt,
    endedAt: row.endedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function registerGoogleRoutes(
  app: FastifyInstance,
  deps: GoogleRouteDependencies,
): Promise<void> {
  const cookieSecure = deps.cookieSecure ?? false;

  app.get('/api/oauth/google/status', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const status = await deps.tokenService.getStatus(user.id);
    return reply.code(200).send({
      connected: status.connected,
      provider: status.provider,
      scopes: status.scopes,
      expiresAt: status.expiresAt,
      needsAuth: status.needsAuth,
      delegateEmail: user.delegateEmail ?? deps.defaultDelegateEmail ?? null,
    });
  });

  app.post('/api/oauth/google/connect', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    if (!deps.oauthClient.isConfigured()) {
      return reply.code(503).send({
        error: 'google_oauth_not_configured',
        message: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI must be configured',
      });
    }

    const state = randomBytes(24).toString('hex');
    const authUrl = deps.oauthClient.buildAuthorizationUrl(state, {
      loginHint: user.email,
    });

    reply.setCookie(GOOGLE_OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: cookieSecure,
      maxAge: 600,
    });

    return reply.code(200).send({ authUrl, state });
  });

  app.get('/api/oauth/google/callback', async (request, reply) => {
    const parsedQuery = GoogleOAuthCallbackQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return sendValidationError(reply, parsedQuery.error);
    }

    const { code, state, error } = parsedQuery.data;
    const expectedState = request.cookies[GOOGLE_OAUTH_STATE_COOKIE];
    reply.clearCookie(GOOGLE_OAUTH_STATE_COOKIE, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure,
    });

    if (error) {
      return reply.code(400).send({
        error: 'oauth_denied',
        message: 'Google OAuth authorization was denied or failed',
      });
    }

    if (!state || !expectedState || !timingSafeStringEqual(state, expectedState)) {
      return reply.code(400).send({
        error: 'invalid_oauth_state',
        message: 'Missing or invalid Google OAuth state parameter',
      });
    }

    if (!code) {
      return reply.code(400).send({
        error: 'missing_code',
        message: 'Missing Google OAuth authorization code',
      });
    }

    const user = await deps.resolveOwnerUser(deps.ownerEmail);
    const status = await deps.tokenService.storeCodeExchange(user.id, code);
    const delegateEmail = user.delegateEmail ?? deps.defaultDelegateEmail;

    // Best-effort initial calendar sync & reconcile schedule registration
    try {
      await deps.scheduler.ensureCalendarReconcileJob(user.id);
      await deps.calendarSyncService.syncUserCalendar({
        userId: user.id,
        delegateEmail,
      });
    } catch (syncErr) {
      request.log.warn(
        { userId: user.id, err: syncErr instanceof Error ? syncErr.message : 'Unknown error' },
        'Initial calendar sync after Google OAuth connect failed',
      );
    }

    const accept = request.headers.accept ?? '';
    if (isSafeRedirectTarget(deps.successRedirectUrl) && accept.includes('text/html')) {
      return reply.redirect(deps.successRedirectUrl);
    }

    return reply.code(200).send({
      connected: status.connected,
      provider: status.provider,
      scopes: status.scopes,
      expiresAt: status.expiresAt,
      needsAuth: status.needsAuth,
      delegateEmail: delegateEmail ?? null,
    });
  });

  app.post('/api/oauth/google/disconnect', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    await deps.tokenService.disconnect(user.id);
    return reply.code(200).send({ disconnected: true });
  });

  app.post('/api/webhooks/google/calendar', async (request, reply) => {
    const expectedToken = deps.webhookChannelToken?.trim();
    if (!expectedToken) {
      return reply.code(503).send({
        error: 'webhook_not_configured',
        message: 'Google Calendar webhook channel token is not configured',
      });
    }

    const providedTokenRaw = request.headers['x-goog-channel-token'];
    const providedToken = Array.isArray(providedTokenRaw) ? providedTokenRaw[0] : providedTokenRaw;
    if (!providedToken || !timingSafeStringEqual(providedToken, expectedToken)) {
      return reply.code(401).send({
        error: 'invalid_webhook_token',
        message: 'Invalid Google Calendar webhook channel token',
      });
    }

    const resourceStateRaw = request.headers['x-goog-resource-state'];
    const resourceState = Array.isArray(resourceStateRaw) ? resourceStateRaw[0] : resourceStateRaw;
    if (resourceState === 'sync') {
      return reply.code(200).send({
        received: true,
        synced: false,
        reason: 'channel_sync',
      });
    }

    const user = await deps.resolveOwnerUser(deps.ownerEmail);
    const delegateEmail = user.delegateEmail ?? deps.defaultDelegateEmail;

    try {
      const result = await deps.calendarSyncService.syncUserCalendar({
        userId: user.id,
        delegateEmail,
      });
      return reply.code(200).send({
        received: true,
        synced: true,
        syncedCount: result.syncedCount,
        createdCount: result.createdCount,
        updatedCount: result.updatedCount,
      });
    } catch (err) {
      if (err instanceof GoogleNeedsAuthError) {
        return reply.code(202).send({
          received: true,
          synced: false,
          reason: 'NEEDS_AUTH',
        });
      }
      throw err;
    }
  });

  app.get('/api/meetings', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = ListMeetingsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const { filter, limit } = parsed.data;
    let rows: MeetingRow[];

    if (filter === 'upcoming') {
      rows = (await deps.meetingRepo.listUpcoming(user.id)).slice(0, limit);
    } else if (filter === 'recent') {
      rows = await deps.meetingRepo.listRecent(user.id, limit);
    } else {
      const [upcoming, recent] = await Promise.all([
        deps.meetingRepo.listUpcoming(user.id),
        deps.meetingRepo.listRecent(user.id, limit),
      ]);
      const byId = new Map<string, MeetingRow>();
      for (const m of upcoming) byId.set(m.id, m);
      for (const m of recent) {
        if (!byId.has(m.id)) byId.set(m.id, m);
      }
      rows = [...byId.values()]
        .sort((a, b) => a.scheduledStart.getTime() - b.scheduledStart.getTime())
        .slice(0, limit);
    }

    return reply.code(200).send({
      meetings: rows.map(formatMeetingResponse),
    });
  });

  app.get('/api/meetings/:id', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const meeting = await deps.meetingRepo.findById(parsedParams.data.id);
    if (!meeting || meeting.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    return reply.code(200).send({
      meeting: formatMeetingResponse(meeting),
    });
  });

  app.patch('/api/meetings/:id/settings', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsedParams = MeetingIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendValidationError(reply, parsedParams.error);
    }

    const parsedBody = PatchMeetingSettingsBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendValidationError(reply, parsedBody.error);
    }

    const existing = await deps.meetingRepo.findById(parsedParams.data.id);
    if (!existing || existing.userId !== user.id) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Meeting not found',
      });
    }

    const updated = await deps.meetingRepo.updateSettings({
      id: existing.id,
      userId: user.id,
      autoJoin: parsedBody.data.autoJoin,
      skipToday: parsedBody.data.skipToday,
      morningNote: parsedBody.data.morningNote,
    });

    const scheduling = await deps.scheduler.syncMeetingJobs(updated);

    return reply.code(200).send({
      meeting: formatMeetingResponse(updated),
      scheduling,
    });
  });

  app.post('/api/calendar/sync', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const delegateEmail = user.delegateEmail ?? deps.defaultDelegateEmail;
    try {
      await deps.scheduler.ensureCalendarReconcileJob(user.id);
      const result = await deps.calendarSyncService.syncUserCalendar({
        userId: user.id,
        delegateEmail,
      });

      return reply.code(200).send({
        syncedCount: result.syncedCount,
        createdCount: result.createdCount,
        updatedCount: result.updatedCount,
        cancelledCount: result.cancelledCount,
        delegateInvitedCount: result.delegateInvitedCount,
        delegateInviteWarnings: result.delegateInviteWarnings,
        meetings: result.meetings.map(formatMeetingResponse),
        ...(result.scheduling ? { scheduling: result.scheduling } : {}),
      });
    } catch (err) {
      if (err instanceof GoogleNeedsAuthError) {
        return reply.code(401).send({
          error: 'NEEDS_AUTH',
          message: err.message,
        });
      }
      throw err;
    }
  });

  app.get('/api/workspace/allowlists', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const profile = await deps.personaRepo.findByUserId(user.id);
    return reply.code(200).send({
      gmailAllowlist: profile?.gmailAllowlist ?? [],
      driveAllowlist: profile?.driveAllowlist ?? [],
    });
  });

  app.put('/api/workspace/allowlists', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    const parsed = UpdateAllowlistsBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendValidationError(reply, parsed.error);
    }

    const updated = await deps.personaRepo.upsert({
      userId: user.id,
      gmailAllowlist: parsed.data.gmailAllowlist,
      driveAllowlist: parsed.data.driveAllowlist,
    });

    return reply.code(200).send({
      gmailAllowlist: updated.gmailAllowlist,
      driveAllowlist: updated.driveAllowlist,
    });
  });

  app.post('/api/workspace/sync-context', async (request, reply) => {
    const user = await requireSessionOwner(request, reply, deps);
    if (!user) return;

    try {
      const result = await deps.contextSyncService.syncUserContext(user.id);
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof GoogleNeedsAuthError) {
        return reply.code(401).send({
          error: 'NEEDS_AUTH',
          message: err.message,
        });
      }
      throw err;
    }
  });
}

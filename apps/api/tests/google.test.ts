import { randomUUID } from 'node:crypto';
import { IncrementalContextIndexer, type EmbeddingsClient } from '@pikapi/ai-client';
import type { MeetingAttendee, MeetingState } from '@pikapi/core';
import type {
  ContextChunkRow,
  ContextDocumentRow,
  MeetingRow,
  OAuthTokenRow,
  PersonaProfileRow,
} from '@pikapi/db';
import {
  CalendarSyncService,
  GOOGLE_DOC_MIME,
  GOOGLE_WORKSPACE_SCOPES,
  GoogleCalendarClient,
  GoogleDriveClient,
  GoogleGmailClient,
  GoogleOAuthClient,
  GoogleTokenService,
  InMemoryJobQueue,
  MeetingScheduler,
  WorkspaceContextSyncService,
  WorkspaceEmailer,
  buildMeetingJobId,
} from '@pikapi/google';
import { describe, expect, it, vi } from 'vitest';
import {
  BullMqBotJoinDispatcher,
  CSRF_COOKIE_NAME,
  DEFAULT_POST_CALL_JOB_OPTIONS,
  CSRF_HEADER_NAME,
  GOOGLE_OAUTH_STATE_COOKIE,
  SESSION_COOKIE_NAME,
  buildApp,
  processSchedulerJob,
  type BotJoinJobPayload,
} from '../src/index.js';

const MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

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

function createTestGoogleHarness(nowRef: { current: Date }) {
  const userId = '33333333-3333-4333-8333-333333333333';
  const delegateEmail = 'kunal.ai@company.com';
  const tokens = new Map<string, OAuthTokenRow>();
  const meetingsById = new Map<string, MeetingRow>();
  const meetingsByEventId = new Map<string, MeetingRow>();
  const documents = new Map<string, ContextDocumentRow>();
  const chunksByDoc = new Map<string, ContextChunkRow[]>();
  let persona: PersonaProfileRow | null = null;

  const tokenRepo = {
    findByUserAndProvider: async (uid: string, provider: string) =>
      tokens.get(`${uid}:${provider}`) ?? null,
    upsert: async (input: {
      userId: string;
      provider: string;
      encryptedAccessToken: string;
      encryptedRefreshToken: string;
      scopes: string[];
      expiresAt: Date;
    }): Promise<OAuthTokenRow> => {
      const key = `${input.userId}:${input.provider}`;
      const existing = tokens.get(key);
      const row: OAuthTokenRow = {
        id: existing?.id ?? randomUUID(),
        userId: input.userId,
        provider: input.provider,
        encryptedAccessToken: input.encryptedAccessToken,
        encryptedRefreshToken: input.encryptedRefreshToken,
        scopes: input.scopes,
        expiresAt: input.expiresAt,
        createdAt: existing?.createdAt ?? nowRef.current,
        updatedAt: nowRef.current,
      };
      tokens.set(key, row);
      return row;
    },
    deleteByUserAndProvider: async (uid: string, provider: string) => {
      tokens.delete(`${uid}:${provider}`);
    },
  };

  const meetingRepo = {
    findById: async (id: string) => meetingsById.get(id) ?? null,
    findByCalendarEventId: async (eventId: string) => meetingsByEventId.get(eventId) ?? null,
    listUpcoming: async (uid: string, fromTime: Date = nowRef.current) =>
      [...meetingsById.values()]
        .filter((m) => m.userId === uid && m.scheduledEnd.getTime() >= fromTime.getTime())
        .sort((a, b) => a.scheduledStart.getTime() - b.scheduledStart.getTime()),
    listRecent: async (uid: string, limit = 25) =>
      [...meetingsById.values()]
        .filter((m) => m.userId === uid)
        .sort((a, b) => b.scheduledStart.getTime() - a.scheduledStart.getTime())
        .slice(0, limit),
    upsertFromCalendar: async (input: {
      userId: string;
      calendarEventId: string;
      meetUrl?: string | null;
      title: string;
      description?: string | null;
      attendeesJson?: MeetingAttendee[];
      scheduledStart: Date;
      scheduledEnd: Date;
      autoJoin?: boolean;
    }): Promise<MeetingRow> => {
      const existing = meetingsByEventId.get(input.calendarEventId);
      if (existing) {
        const updated: MeetingRow = {
          ...existing,
          meetUrl: input.meetUrl ?? null,
          title: input.title,
          description: input.description ?? null,
          attendeesJson: input.attendeesJson ?? [],
          scheduledStart: input.scheduledStart,
          scheduledEnd: input.scheduledEnd,
          updatedAt: nowRef.current,
        };
        meetingsById.set(updated.id, updated);
        meetingsByEventId.set(updated.calendarEventId, updated);
        return updated;
      }
      const created: MeetingRow = {
        id: randomUUID(),
        userId: input.userId,
        calendarEventId: input.calendarEventId,
        meetUrl: input.meetUrl ?? null,
        title: input.title,
        description: input.description ?? null,
        attendeesJson: input.attendeesJson ?? [],
        scheduledStart: input.scheduledStart,
        scheduledEnd: input.scheduledEnd,
        state: 'SCHEDULED',
        version: 1,
        autoJoin: input.autoJoin ?? true,
        skipToday: false,
        morningNote: null,
        compiledBriefJson: null,
        lastError: null,
        joinedAt: null,
        endedAt: null,
        createdAt: nowRef.current,
        updatedAt: nowRef.current,
      };
      meetingsById.set(created.id, created);
      meetingsByEventId.set(created.calendarEventId, created);
      return created;
    },
    updateSettings: async (input: {
      id: string;
      autoJoin?: boolean;
      skipToday?: boolean;
      morningNote?: string | null;
    }): Promise<MeetingRow> => {
      const existing = meetingsById.get(input.id);
      if (!existing) throw new Error('Meeting not found');
      const updated: MeetingRow = {
        ...existing,
        autoJoin: input.autoJoin ?? existing.autoJoin,
        skipToday: input.skipToday ?? existing.skipToday,
        morningNote: input.morningNote !== undefined ? input.morningNote : existing.morningNote,
        updatedAt: nowRef.current,
      };
      meetingsById.set(updated.id, updated);
      meetingsByEventId.set(updated.calendarEventId, updated);
      return updated;
    },
    transitionState: async (input: {
      id: string;
      expectedVersion: number;
      toState: MeetingState;
      lastError?: string | null;
    }): Promise<MeetingRow> => {
      const existing = meetingsById.get(input.id);
      if (!existing) throw new Error('Meeting not found');
      const updated: MeetingRow = {
        ...existing,
        state: input.toState,
        version: existing.version + 1,
        lastError: input.lastError !== undefined ? input.lastError : existing.lastError,
        updatedAt: nowRef.current,
      };
      meetingsById.set(updated.id, updated);
      meetingsByEventId.set(updated.calendarEventId, updated);
      return updated;
    },
  };

  const personaRepo = {
    findByUserId: async (uid: string) => (persona && persona.userId === uid ? persona : null),
    upsert: async (input: {
      userId: string;
      gmailAllowlist?: string[];
      driveAllowlist?: string[];
      dailyAutoJoinDefault?: boolean;
    }): Promise<PersonaProfileRow> => {
      persona = {
        id: persona?.id ?? randomUUID(),
        userId: input.userId,
        roleSummary: persona?.roleSummary ?? '',
        currentFocus: persona?.currentFocus ?? '',
        styleGuide: persona?.styleGuide ?? '',
        styleExamplesJson: persona?.styleExamplesJson ?? [],
        neverDiscloseRules: persona?.neverDiscloseRules ?? [],
        voiceId: persona?.voiceId ?? null,
        gmailAllowlist: input.gmailAllowlist ?? persona?.gmailAllowlist ?? [],
        driveAllowlist: input.driveAllowlist ?? persona?.driveAllowlist ?? [],
        ownerPresencePolicy: persona?.ownerPresencePolicy ?? 'shadow_notetaker',
        dailyAutoJoinDefault:
          input.dailyAutoJoinDefault ?? persona?.dailyAutoJoinDefault ?? true,
        createdAt: persona?.createdAt ?? nowRef.current,
        updatedAt: nowRef.current,
      };
      return persona;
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
        syncedAt: nowRef.current,
        createdAt: existing?.createdAt ?? nowRef.current,
        updatedAt: nowRef.current,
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
        createdAt: nowRef.current,
        updatedAt: nowRef.current,
      }));
      chunksByDoc.set(doc.id, rows);
      return rows;
    },
  };

  const oauthFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
    if (url.includes('/token') && params.get('grant_type') === 'authorization_code') {
      return new Response(
        JSON.stringify({
          access_token: 'ya29.test-access',
          refresh_token: '1//test-refresh',
          expires_in: 3600,
          scope: GOOGLE_WORKSPACE_SCOPES.join(' '),
        }),
        { status: 200 },
      );
    }
    if (url.includes('/revoke')) {
      return new Response('', { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  });

  const oauthClient = new GoogleOAuthClient({
    clientId: 'google-client-id',
    clientSecret: 'google-client-secret',
    redirectUri: 'http://localhost:4000/api/oauth/google/callback',
    fetchFn: oauthFetch,
    now: () => nowRef.current,
  });

  const tokenService = new GoogleTokenService({
    oauthClient,
    tokenRepo,
    masterEncryptionKey: MASTER_KEY,
    meetingRepo,
    now: () => nowRef.current,
  });

  const calendarEvents = [
    {
      id: 'daily-11am-instance-1',
      recurringEventId: 'daily-11am-master',
      status: 'confirmed',
      summary: 'Daily 11:00 AM Engineering Sync',
      hangoutLink: 'https://meet.google.com/dai-lysy-nc1',
      start: { dateTime: '2026-11-26T11:00:00.000Z' },
      end: { dateTime: '2026-11-26T11:30:00.000Z' },
      organizer: { email: TEST_AUTH.ownerEmail, self: true },
      attendees: [{ email: TEST_AUTH.ownerEmail, responseStatus: 'accepted' }],
    },
  ];

  const calendarClient = new GoogleCalendarClient({
    getAccessToken: () => tokenService.getValidAccessToken(userId),
    fetchFn: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (init?.method === 'PATCH') {
        const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as {
          attendees: Array<{ email: string }>;
        };
        calendarEvents[0]!.attendees = body.attendees.map((a) => ({
          email: a.email,
          responseStatus: 'needsAction',
        }));
        return new Response(JSON.stringify(calendarEvents[0]), { status: 200 });
      }
      expect(url.searchParams.get('singleEvents')).toBe('true');
      return new Response(JSON.stringify({ items: calendarEvents }), { status: 200 });
    },
  });

  const gmailClient = new GoogleGmailClient({
    getAccessToken: () => tokenService.getValidAccessToken(userId),
    fetchFn: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith('/users/me/messages')) {
        return new Response(
          JSON.stringify({ messages: [{ id: 'gm-1', threadId: 'th-1' }] }),
          { status: 200 },
        );
      }
      if (url.pathname.endsWith('/messages/gm-1')) {
        return new Response(
          JSON.stringify({
            id: 'gm-1',
            threadId: 'th-1',
            labelIds: ['INBOX'],
            payload: {
              headers: [
                { name: 'Subject', value: 'API Integration Status' },
                { name: 'From', value: 'eng@company.com' },
              ],
              mimeType: 'text/plain',
              body: { data: Buffer.from('API routes ready for review.').toString('base64url') },
            },
          }),
          { status: 200 },
        );
      }
      if (url.pathname.endsWith('/messages/send')) {
        return new Response(JSON.stringify({ id: 'sent-1', threadId: 'th-sent' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const driveClient = new GoogleDriveClient({
    getAccessToken: () => tokenService.getValidAccessToken(userId),
    fetchFn: async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === '/drive/v3/files') {
        return new Response(
          JSON.stringify({
            files: [{ id: 'drv-1', name: 'Release Checklist', mimeType: GOOGLE_DOC_MIME }],
          }),
          { status: 200 },
        );
      }
      if (url.pathname === '/drive/v3/files/drv-1/export') {
        return new Response('Release checklist item 1: verify T3 routes.', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const embeddingsClient: EmbeddingsClient = {
    embed: async (inputs) => inputs.map(() => Array.from({ length: 1024 }, () => 0.1)),
  };
  const indexer = new IncrementalContextIndexer({ contextRepo, embeddingsClient });

  const jobQueue = new InMemoryJobQueue();
  const scheduler = new MeetingScheduler({ queue: jobQueue, now: () => nowRef.current });
  const calendarSyncService = new CalendarSyncService({
    calendarClient,
    meetingRepo,
    personaRepo,
    scheduler,
    now: () => nowRef.current,
  });
  const contextSyncService = new WorkspaceContextSyncService({
    personaRepo,
    gmailClient,
    driveClient,
    indexer,
  });
  const emailer = new WorkspaceEmailer({ gmailClient });

  return {
    userId,
    delegateEmail,
    tokenRepo,
    meetingRepo,
    personaRepo,
    documents,
    oauthClient,
    tokenService,
    jobQueue,
    scheduler,
    calendarSyncService,
    contextSyncService,
    emailer,
    resolveOwnerUser: async (email: string) => ({ id: userId, email, delegateEmail }),
  };
}

describe('Google Workspace REST API Routes & Scheduler Worker', () => {
  it('fails closed with 503 on Google Calendar webhook when GOOGLE_WEBHOOK_CHANNEL_TOKEN is not configured', async () => {
    const nowRef = { current: new Date('2026-11-26T09:00:00.000Z') };
    const harness = createTestGoogleHarness(nowRef);

    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      google: {
        ownerEmail: TEST_AUTH.ownerEmail,
        defaultDelegateEmail: harness.delegateEmail,
        // Intentionally omit webhookChannelToken
        resolveOwnerUser: harness.resolveOwnerUser,
        oauthClient: harness.oauthClient,
        tokenService: harness.tokenService,
        meetingRepo: harness.meetingRepo,
        personaRepo: harness.personaRepo,
        calendarSyncService: harness.calendarSyncService,
        scheduler: harness.scheduler,
        contextSyncService: harness.contextSyncService,
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/webhooks/google/calendar',
      headers: { 'x-goog-resource-state': 'exists' },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: string }>().error).toBe('webhook_not_configured');
    await app.close();
  });

  it('handles OAuth connect/callback/status/disconnect, calendar webhook/sync, meeting PATCH settings, and allowlist context sync', async () => {
    const nowRef = { current: new Date('2026-11-26T09:00:00.000Z') };
    const harness = createTestGoogleHarness(nowRef);

    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      google: {
        ownerEmail: TEST_AUTH.ownerEmail,
        defaultDelegateEmail: harness.delegateEmail,
        webhookChannelToken: 'secret-channel-token',
        resolveOwnerUser: harness.resolveOwnerUser,
        oauthClient: harness.oauthClient,
        tokenService: harness.tokenService,
        meetingRepo: harness.meetingRepo,
        personaRepo: harness.personaRepo,
        calendarSyncService: harness.calendarSyncService,
        scheduler: harness.scheduler,
        contextSyncService: harness.contextSyncService,
      },
    });

    // Unauthenticated requests are rejected
    const unauthStatus = await app.inject({ method: 'GET', url: '/api/oauth/google/status' });
    expect(unauthStatus.statusCode).toBe(401);

    // Login
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginCookies = parseCookies(loginRes.headers['set-cookie']);
    const authCookies = {
      [SESSION_COOKIE_NAME]: loginCookies[SESSION_COOKIE_NAME]!,
      [CSRF_COOKIE_NAME]: loginCookies[CSRF_COOKIE_NAME]!,
    };
    const csrfHeaders = { [CSRF_HEADER_NAME]: loginCookies[CSRF_COOKIE_NAME]! };

    // Initial OAuth status -> disconnected
    const statusBefore = await app.inject({
      method: 'GET',
      url: '/api/oauth/google/status',
      cookies: authCookies,
    });
    expect(statusBefore.statusCode).toBe(200);
    expect(statusBefore.json<{ connected: boolean; delegateEmail: string }>().connected).toBe(false);
    expect(statusBefore.json<{ delegateEmail: string }>().delegateEmail).toBe(
      'kunal.ai@company.com',
    );

    // POST /api/oauth/google/connect returns authUrl + state and sets state cookie
    const connectRes = await app.inject({
      method: 'POST',
      url: '/api/oauth/google/connect',
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(connectRes.statusCode).toBe(200);
    const connectBody = connectRes.json<{ authUrl: string; state: string }>();
    expect(connectBody.authUrl).toContain('accounts.google.com/o/oauth2/v2/auth');
    const oauthStateCookie = parseCookies(connectRes.headers['set-cookie'])[GOOGLE_OAUTH_STATE_COOKIE]!;
    expect(oauthStateCookie).toBe(connectBody.state);

    // GET /api/oauth/google/callback rejects mismatched state
    const badCallback = await app.inject({
      method: 'GET',
      url: '/api/oauth/google/callback?code=abc&state=wrong-state',
      cookies: { [GOOGLE_OAUTH_STATE_COOKIE]: oauthStateCookie },
    });
    expect(badCallback.statusCode).toBe(400);

    // GET /api/oauth/google/callback with matching state stores encrypted tokens & syncs initial calendar
    const goodCallback = await app.inject({
      method: 'GET',
      url: `/api/oauth/google/callback?code=valid-code&state=${connectBody.state}`,
      cookies: { [GOOGLE_OAUTH_STATE_COOKIE]: oauthStateCookie },
    });
    expect(goodCallback.statusCode).toBe(200);
    expect(goodCallback.json<{ connected: boolean }>().connected).toBe(true);

    // Token stored encrypted
    const storedToken = await harness.tokenRepo.findByUserAndProvider(harness.userId, 'google');
    expect(storedToken?.encryptedAccessToken).toMatch(/^v1:/);

    // GET /api/meetings lists the synced 11:00 AM meeting
    const listMeetings = await app.inject({
      method: 'GET',
      url: '/api/meetings',
      cookies: authCookies,
    });
    expect(listMeetings.statusCode).toBe(200);
    const meetingsList = listMeetings.json<{
      meetings: Array<{ id: string; title: string; autoJoin: boolean; skipToday: boolean }>;
    }>().meetings;
    expect(meetingsList).toHaveLength(1);
    const meetingId = meetingsList[0]!.id;
    expect(meetingsList[0]!.title).toBe('Daily 11:00 AM Engineering Sync');
    expect(harness.jobQueue.getAllDelayedJobs()).toHaveLength(3);

    // GET /api/meetings/:id returns single meeting
    const getMeeting = await app.inject({
      method: 'GET',
      url: `/api/meetings/${meetingId}`,
      cookies: authCookies,
    });
    expect(getMeeting.statusCode).toBe(200);

    // PATCH /api/meetings/:id/settings sets skipToday=true and morningNote -> cancels BullMQ jobs immediately
    const patchSkip = await app.inject({
      method: 'PATCH',
      url: `/api/meetings/${meetingId}/settings`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: {
        skipToday: true,
        morningNote: 'Say I am out at doctor appointment.',
      },
    });
    expect(patchSkip.statusCode).toBe(200);
    expect(patchSkip.json<{ meeting: { skipToday: boolean; morningNote: string } }>().meeting.skipToday).toBe(
      true,
    );
    expect(harness.jobQueue.getAllDelayedJobs()).toHaveLength(0);

    // PATCH back skipToday=false & autoJoin=true -> re-schedules all 3 jobs immediately
    const patchResume = await app.inject({
      method: 'PATCH',
      url: `/api/meetings/${meetingId}/settings`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: {
        skipToday: false,
        autoJoin: true,
      },
    });
    expect(patchResume.statusCode).toBe(200);
    expect(harness.jobQueue.getAllDelayedJobs()).toHaveLength(3);

    // POST /api/webhooks/google/calendar validates channel token and triggers sync idempotently
    const badWebhook = await app.inject({
      method: 'POST',
      url: '/api/webhooks/google/calendar',
      headers: { 'x-goog-channel-token': 'wrong' },
    });
    expect(badWebhook.statusCode).toBe(401);

    const goodWebhook = await app.inject({
      method: 'POST',
      url: '/api/webhooks/google/calendar',
      headers: {
        'x-goog-channel-token': 'secret-channel-token',
        'x-goog-resource-state': 'exists',
      },
    });
    expect(goodWebhook.statusCode).toBe(200);
    expect(goodWebhook.json<{ synced: boolean; syncedCount: number }>().syncedCount).toBe(1);

    // Manual POST /api/calendar/sync
    const manualSync = await app.inject({
      method: 'POST',
      url: '/api/calendar/sync',
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(manualSync.statusCode).toBe(200);
    expect(manualSync.json<{ updatedCount: number }>().updatedCount).toBe(1);

    // Allowlists GET -> empty initially, PUT -> updates, POST /api/workspace/sync-context -> ingests
    const allowlistsBefore = await app.inject({
      method: 'GET',
      url: '/api/workspace/allowlists',
      cookies: authCookies,
    });
    expect(allowlistsBefore.statusCode).toBe(200);
    expect(allowlistsBefore.json<{ gmailAllowlist: string[]; driveAllowlist: string[] }>()).toEqual({
      gmailAllowlist: [],
      driveAllowlist: [],
    });

    const updateAllowlists = await app.inject({
      method: 'PUT',
      url: '/api/workspace/allowlists',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: {
        gmailAllowlist: ['eng@company.com'],
        driveAllowlist: ['Release Checklist'],
      },
    });
    expect(updateAllowlists.statusCode).toBe(200);
    expect(updateAllowlists.json<{ gmailAllowlist: string[]; driveAllowlist: string[] }>()).toEqual({
      gmailAllowlist: ['eng@company.com'],
      driveAllowlist: ['Release Checklist'],
    });

    const syncContext = await app.inject({
      method: 'POST',
      url: '/api/workspace/sync-context',
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(syncContext.statusCode).toBe(200);
    const syncContextBody = syncContext.json<{
      gmail: { indexedCount: number };
      drive: { indexedCount: number };
    }>();
    expect(syncContextBody.gmail.indexedCount).toBe(1);
    expect(syncContextBody.drive.indexedCount).toBe(1);
    expect(harness.documents.size).toBe(2);

    // POST /api/oauth/google/disconnect revokes and removes encrypted token
    const disconnectRes = await app.inject({
      method: 'POST',
      url: '/api/oauth/google/disconnect',
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(disconnectRes.statusCode).toBe(200);
    expect(await harness.tokenRepo.findByUserAndProvider(harness.userId, 'google')).toBeNull();

    await app.close();
  });

  it('executes scheduler worker stages and enforces BullMQ retry/backoff and retention caps', async () => {
    const nowRef = { current: new Date('2026-11-26T09:00:00.000Z') };
    const harness = createTestGoogleHarness(nowRef);

    // Verify BullMQ dispatchers & defaults configure retries, exponential backoff, and retention caps
    const addSpy = vi.fn<
      (name: string, data: unknown, opts?: Record<string, unknown>) => Promise<never>
    >(async () => ({}) as never);
    const joinDispatcher = new BullMqBotJoinDispatcher({ add: addSpy });
    await joinDispatcher.dispatchJoin({
      meetingId: '11111111-1111-4111-8111-111111111111',
      userId: harness.userId,
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      title: 'Standup',
      scheduledStart: nowRef.current.toISOString(),
      scheduledEnd: nowRef.current.toISOString(),
    });
    expect(addSpy).toHaveBeenCalledTimes(1);
    const [joinJobName, , joinJobOpts] = addSpy.mock.calls[0]!;
    expect(joinJobName).toBe('join_meeting');
    expect(joinJobOpts).toMatchObject({
      attempts: 2,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 100 },
    });

    expect(DEFAULT_POST_CALL_JOB_OPTIONS).toMatchObject({
      attempts: 3,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 100 },
    });

    // Seed encrypted tokens & sync calendar
    await harness.tokenService.storeCodeExchange(harness.userId, 'seed-code');
    const syncRes = await harness.calendarSyncService.syncUserCalendar({
      userId: harness.userId,
      delegateEmail: harness.delegateEmail,
    });
    const meeting = syncRes.meetings[0]!;

    const dispatchedJoins: BotJoinJobPayload[] = [];
    const compileMock = vi.fn(async () => ({
      compiledAt: nowRef.current,
      summary: 'Compiled brief',
      recentDecisions: [],
      openActionItems: [],
      keyFacts: [],
      citedChunkIds: [],
      morningNote: null,
    }));

    const workerDeps = {
      calendarSyncService: harness.calendarSyncService,
      meetingRepo: harness.meetingRepo,
      userRepo: {
        findById: async (id: string) => ({
          id,
          email: TEST_AUTH.ownerEmail,
          delegateEmail: harness.delegateEmail,
          displayName: 'Kunal',
          createdAt: nowRef.current,
          updatedAt: nowRef.current,
        }),
      },
      briefCompiler: { compileForMeeting: compileMock },
      tokenService: harness.tokenService,
      emailer: harness.emailer,
      botDispatcher: {
        dispatchJoin: async (payload: BotJoinJobPayload) => {
          dispatchedJoins.push(payload);
        },
      },
      defaultDelegateEmail: harness.delegateEmail,
    };

    // 1. calendar_reconcile
    const reconcileRes = await processSchedulerJob(
      'calendar_reconcile',
      { kind: 'calendar_reconcile', userId: harness.userId },
      workerDeps,
    );
    expect(reconcileRes.action).toBe('calendar_reconciled');

    // 2. auth_canary (passes)
    const canaryJobId = buildMeetingJobId(meeting.id, 'auth_canary', meeting.scheduledStart);
    const canaryJob = harness.jobQueue.getJob(canaryJobId)!;
    const canaryRes = await processSchedulerJob('auth_canary', canaryJob.data, workerDeps);
    expect(canaryRes.action).toBe('auth_canary_passed');

    // 3. pre_call_brief (transitions SCHEDULED -> PREPARING and compiles brief)
    const briefJobId = buildMeetingJobId(meeting.id, 'pre_call_brief', meeting.scheduledStart);
    const briefJob = harness.jobQueue.getJob(briefJobId)!;
    const briefRes = await processSchedulerJob('pre_call_brief', briefJob.data, workerDeps);
    expect(briefRes.action).toBe('brief_compiled');
    expect(compileMock).toHaveBeenCalledWith({ meetingId: meeting.id });
    expect((await harness.meetingRepo.findById(meeting.id))?.state).toBe('PREPARING');

    // 4. join_meeting (dispatches to Redis bot queue)
    const joinJobId = buildMeetingJobId(meeting.id, 'join_meeting', meeting.scheduledStart);
    const joinJob = harness.jobQueue.getJob(joinJobId)!;
    const joinRes = await processSchedulerJob('join_meeting', joinJob.data, workerDeps);
    expect(joinRes.action).toBe('dispatched_join');
    expect(dispatchedJoins).toHaveLength(1);
    expect(dispatchedJoins[0]?.meetUrl).toBe('https://meet.google.com/dai-lysy-nc1');

    // 5. auth_canary failure transitions meeting to NEEDS_AUTH and emails alert (best-effort)
    const sendAlertSpy = vi
      .spyOn(harness.emailer, 'sendAuthExpiredAlert')
      .mockRejectedValueOnce(new Error('Gmail OAuth expired'));
    const failedCanaryRes = await processSchedulerJob('auth_canary', canaryJob.data, {
      ...workerDeps,
      runAuthCanary: async () => ({ ok: false, reason: 'Google session cookie expired' }),
    });
    expect(failedCanaryRes.action).toBe('auth_canary_failed');
    expect((await harness.meetingRepo.findById(meeting.id))?.state).toBe('NEEDS_AUTH');
    expect(sendAlertSpy).toHaveBeenCalledTimes(1);
  });
});

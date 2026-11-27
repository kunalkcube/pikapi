import type { BotCommand, LiveMeetingEvent } from '@pikapi/core';
import type { AgentTurnRow, MeetingRow, TranscriptSegmentRow } from '@pikapi/db';
import { describe, expect, it, vi } from 'vitest';
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  SESSION_COOKIE_NAME,
  buildApp,
  executeDelegateControlRpc,
  parseGoogleMeetUrl,
  type ActiveBotStatus,
  type BotJoinEnqueuePayload,
  type DryRunDispatchInput,
  type LiveRouteDependencies,
} from '../src/index.js';

const TEST_AUTH = {
  ownerEmail: 'kunal@company.com',
  ownerPassword: 'correct-horse-battery-staple',
  sessionSecret: 'test-session-secret-with-at-least-32-chars',
  cookieSecure: false,
};

const OWNER_USER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'kunal@company.com',
  delegateEmail: 'kunal.ai@company.com',
};

const OTHER_USER_ID = '99999999-9999-4999-8999-999999999991';
const MEETING_ID = '22222222-2222-4222-8222-222222222222';
const SCHEDULED_MEETING_ID = '22222222-2222-4222-8222-222222222223';
const FAILED_MEETING_ID = '22222222-2222-4222-8222-222222222224';
const NO_URL_MEETING_ID = '22222222-2222-4222-8222-222222222225';
const ADHOC_MEETING_ID = '22222222-2222-4222-8222-222222222226';
const OTHER_USER_MEETING_ID = '22222222-2222-4222-8222-222222222227';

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

function createFakeMeeting(overrides: Partial<MeetingRow> = {}): MeetingRow {
  return {
    id: MEETING_ID,
    userId: OWNER_USER.id,
    calendarEventId: 'cal-live-1',
    meetUrl: 'https://meet.google.com/abc-defg-hij',
    title: 'Live Architecture Sync',
    description: null,
    attendeesJson: [],
    scheduledStart: new Date('2026-11-26T10:00:00Z'),
    scheduledEnd: new Date('2026-11-26T11:00:00Z'),
    state: 'ACTIVE_LISTENING',
    version: 3,
    autoJoin: true,
    skipToday: false,
    morningNote: null,
    compiledBriefJson: null,
    lastError: null,
    joinedAt: new Date('2026-11-26T10:00:05Z'),
    endedAt: null,
    createdAt: new Date('2026-11-26T09:00:00Z'),
    updatedAt: new Date('2026-11-26T10:00:05Z'),
    ...overrides,
  };
}

function createLiveDeps(initialActiveBot: ActiveBotStatus | null = {
  workerId: 'meet-bot-1',
  meetingId: MEETING_ID,
  title: 'Live Architecture Sync',
  startedAt: '2026-11-26T10:00:00.000Z',
}): {
  deps: LiveRouteDependencies;
  meetings: Map<string, MeetingRow>;
  setActiveBot: (bot: ActiveBotStatus | null) => void;
  emitEvent: (event: LiveMeetingEvent) => void;
  publishedCommands: Array<{ channel: string; command: BotCommand }>;
  dryRunEnqueued: DryRunDispatchInput[];
  botJoinEnqueued: BotJoinEnqueuePayload[];
  schedulerSyncSpy: ReturnType<typeof vi.fn>;
  briefCompileSpy: ReturnType<typeof vi.fn>;
  unsubscribedSpy: ReturnType<typeof vi.fn>;
} {
  const now = Date.now();
  let activeBot: ActiveBotStatus | null = initialActiveBot;
  const meetings = new Map<string, MeetingRow>([
    [MEETING_ID, createFakeMeeting()],
    [
      SCHEDULED_MEETING_ID,
      createFakeMeeting({
        id: SCHEDULED_MEETING_ID,
        calendarEventId: 'cal-sched-1',
        meetUrl: 'https://meet.google.com/std-up00-111',
        title: 'Scheduled Standup',
        state: 'SCHEDULED',
        version: 1,
        joinedAt: null,
        scheduledStart: new Date(now + 5 * 60_000),
        scheduledEnd: new Date(now + 35 * 60_000),
      }),
    ],
    [
      FAILED_MEETING_ID,
      createFakeMeeting({
        id: FAILED_MEETING_ID,
        calendarEventId: 'cal-failed-1',
        meetUrl: 'https://meet.google.com/fld-call-222',
        title: 'Failed Call',
        state: 'FAILED',
        version: 2,
        lastError: 'Chromium crashed',
        joinedAt: null,
        scheduledStart: new Date(now + 5 * 60_000),
        scheduledEnd: new Date(now + 35 * 60_000),
      }),
    ],
    [
      NO_URL_MEETING_ID,
      createFakeMeeting({
        id: NO_URL_MEETING_ID,
        calendarEventId: 'cal-nourl-1',
        title: 'In-Person Chat',
        meetUrl: null,
        state: 'SCHEDULED',
        version: 1,
        joinedAt: null,
      }),
    ],
    [
      OTHER_USER_MEETING_ID,
      createFakeMeeting({
        id: OTHER_USER_MEETING_ID,
        userId: OTHER_USER_ID,
        calendarEventId: 'cal-other-1',
        title: 'Someone Else Private Call',
        state: 'SCHEDULED',
        version: 1,
      }),
    ],
  ]);

  const publishedCommands: Array<{ channel: string; command: BotCommand }> = [];
  const dryRunEnqueued: DryRunDispatchInput[] = [];
  const botJoinEnqueued: BotJoinEnqueuePayload[] = [];
  const listeners = new Set<(ev: LiveMeetingEvent) => void>();
  const unsubscribedSpy = vi.fn();
  const schedulerSyncSpy = vi.fn(async () => ({ scheduled: 3, cancelled: 0 }));
  const briefCompileSpy = vi.fn(async () => ({ ok: true }));

  const segments: TranscriptSegmentRow[] = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      meetingId: MEETING_ID,
      speakerName: 'Riya',
      speakerEmail: 'riya@company.com',
      text: 'Welcome everyone',
      source: 'audio',
      startedAtMs: 1000,
      endedAtMs: 2000,
      isFinal: true,
      createdAt: new Date('2026-11-26T10:00:10Z'),
    },
  ];
  const turns: AgentTurnRow[] = [];

  const deps: LiveRouteDependencies = {
    defaultDelegateEmail: 'kunal.ai@company.com',
    keepAliveIntervalMs: 40,
    resolveOwnerUser: async () => OWNER_USER,
    meetingRepo: {
      findById: async (id) => meetings.get(id) ?? null,
      findMatchingByMeetUrlInWindow: async (userId, meetUrl, windowStart, windowEnd) => {
        const candidates = [...meetings.values()].filter(
          (m) =>
            m.userId === userId &&
            m.meetUrl === meetUrl &&
            m.state !== 'READY' &&
            m.state !== 'POST_PROCESSING' &&
            m.scheduledStart >= windowStart &&
            m.scheduledStart <= windowEnd,
        );
        candidates.sort((a, b) => {
          const aAdhoc = a.calendarEventId.startsWith('adhoc-') ? 1 : 0;
          const bAdhoc = b.calendarEventId.startsWith('adhoc-') ? 1 : 0;
          if (aAdhoc !== bAdhoc) return aAdhoc - bAdhoc;
          return Math.abs(a.scheduledStart.getTime() - Date.now()) - Math.abs(b.scheduledStart.getTime() - Date.now());
        });
        return candidates[0] ?? null;
      },
      upsertFromCalendar: async (input) => {
        const row = createFakeMeeting({
          id: ADHOC_MEETING_ID,
          userId: input.userId,
          calendarEventId: input.calendarEventId,
          meetUrl: input.meetUrl ?? null,
          title: input.title,
          description: input.description ?? null,
          scheduledStart: input.scheduledStart,
          scheduledEnd: input.scheduledEnd,
          state: 'SCHEDULED',
          version: 1,
          autoJoin: input.autoJoin ?? true,
          skipToday: false,
          joinedAt: null,
        });
        meetings.set(row.id, row);
        return row;
      },
      updateSettings: async (input) => {
        const existing = meetings.get(input.id);
        if (!existing) throw new Error('Meeting not found');
        const updated: MeetingRow = {
          ...existing,
          autoJoin: input.autoJoin ?? existing.autoJoin,
          skipToday: input.skipToday ?? existing.skipToday,
          morningNote: input.morningNote !== undefined ? input.morningNote : existing.morningNote,
        };
        meetings.set(updated.id, updated);
        return updated;
      },
      transitionState: async (input) => {
        const existing = meetings.get(input.id);
        if (!existing) throw new Error('Meeting not found');
        const updated: MeetingRow = {
          ...existing,
          state: input.toState,
          version: existing.version + 1,
          lastError: input.lastError !== undefined ? input.lastError : existing.lastError,
        };
        meetings.set(updated.id, updated);
        return updated;
      },
    },
    transcriptRepo: {
      listByMeeting: async () => segments,
    },
    agentTurnRepo: {
      listByMeeting: async () => turns,
    },
    botJoinService: {
      enqueueJoin: async (payload) => {
        botJoinEnqueued.push(payload);
        return { jobId: `join-${payload.meetingId}__now` };
      },
    },
    scheduler: {
      syncMeetingJobs: schedulerSyncSpy,
    },
    briefCompiler: {
      compileForMeeting: briefCompileSpy,
    },
    subscribeEvents: async (_channel, onEvent) => {
      listeners.add(onEvent);
      return () => {
        listeners.delete(onEvent);
        unsubscribedSpy();
      };
    },
    publishCommand: async (channel, command) => {
      publishedCommands.push({ channel, command });
    },
    getDelegateHealth: async () => ({
      status: 'valid',
      delegateEmail: 'kunal.ai@company.com',
      lastCheckedAt: '2026-11-26T09:00:00.000Z',
      url: 'https://meet.google.com/',
    }),
    getActiveBotStatus: async () => activeBot,
    checkConnectivity: async () => ({
      redis: { configured: true, ok: true, latencyMs: 1 },
      verloc: { configured: true, ok: true, latencyMs: 5 },
      deepgram: { configured: true, ok: true },
      fishAudio: { configured: true, ok: true },
    }),
    reauthService: {
      start: vi.fn(async () => ({
        active: true,
        url: 'http://localhost:6080/vnc.html?autoconnect=1&resize=scale',
        startedAt: '2026-11-26T10:05:00.000Z',
        expiresAt: '2026-11-26T10:20:00.000Z',
        display: ':99',
        wsPort: 6080,
      })),
      stop: vi.fn(async () => ({
        active: false,
        url: null,
        startedAt: '2026-11-26T10:05:00.000Z',
        expiresAt: '2026-11-26T10:20:00.000Z',
        reason: 'api_requested',
      })),
      getStatus: vi.fn(async () => ({
        active: true,
        url: 'http://localhost:6080/vnc.html?autoconnect=1&resize=scale',
        startedAt: '2026-11-26T10:05:00.000Z',
        expiresAt: '2026-11-26T10:20:00.000Z',
        display: ':99',
        wsPort: 6080,
      })),
    },
    dryRunService: {
      enqueue: async (input) => {
        dryRunEnqueued.push(input);
        return {
          queued: true,
          jobId: 'dry-run-1234',
          meetUrl: input.meetUrl,
          leaveAfterMs: input.leaveAfterMs ?? 15_000,
          sendTestChat: input.sendTestChat ?? false,
        };
      },
      getStatus: async (jobId) => {
        if (jobId !== 'dry-run-1234') return null;
        return {
          jobId: 'dry-run-1234',
          state: 'completed',
          meetUrl: 'https://meet.google.com/dry-run-call',
          report: {
            ok: true,
            meetUrl: 'https://meet.google.com/dry-run-call',
            joined: true,
            admitted: true,
            lobbyWaiting: false,
            lobbyDenied: false,
            chatPosted: true,
            audioInBytes: 256_000,
            participantsCount: 2,
            durationMs: 16_200,
          },
        };
      },
    },
  };

  return {
    deps,
    meetings,
    setActiveBot: (bot) => {
      activeBot = bot;
    },
    emitEvent: (ev) => {
      for (const l of listeners) l(ev);
    },
    publishedCommands,
    dryRunEnqueued,
    botJoinEnqueued,
    schedulerSyncSpy,
    briefCompileSpy,
    unsubscribedSpy,
  };
}

async function loginAndGetCookies(app: Awaited<ReturnType<typeof buildApp>>) {
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
  });
  expect(loginRes.statusCode).toBe(200);
  const cookies = parseCookies(loginRes.headers['set-cookie']);
  return {
    sessionCookie: cookies[SESSION_COOKIE_NAME]!,
    csrfCookie: cookies[CSRF_COOKIE_NAME]!,
    cookieHeader: `${SESSION_COOKIE_NAME}=${cookies[SESSION_COOKIE_NAME]}; ${CSRF_COOKIE_NAME}=${cookies[CSRF_COOKIE_NAME]}`,
  };
}

describe('Live Cockpit & Delegate API Routes', () => {
  it('strictly validates Google Meet URLs and blocks SSRF, credentials, non-default ports, and malformed paths', () => {
    expect(parseGoogleMeetUrl('https://meet.google.com/abc-defg-hij')).toEqual({
      normalizedUrl: 'https://meet.google.com/abc-defg-hij',
      code: 'abc-defg-hij',
    });

    for (const malicious of [
      'http://meet.google.com/abc-defg-hij',
      'http://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
      'https://evil.com/abc-defg-hij',
      'https://meet.google.com.evil.com/abc-defg-hij',
      'https://user:pass@meet.google.com/abc-defg-hij',
      'https://meet.google.com:8443/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij/extra',
      'https://meet.google.com/..%2fetc',
      'https://meet.google.com/ab',
    ]) {
      expect(parseGoogleMeetUrl(malicious)).toBeNull();
    }
  });

  it('enforces auth/CSRF, user scoping, SSRF protection, and dispatches bot commands', async () => {
    const { deps, publishedCommands, dryRunEnqueued } = createLiveDeps();
    const app = await buildApp({ auth: TEST_AUTH, logger: false, live: deps });
    const { sessionCookie, csrfCookie } = await loginAndGetCookies(app);
    const authCookies = { [SESSION_COOKIE_NAME]: sessionCookie, [CSRF_COOKIE_NAME]: csrfCookie };
    const csrfHeaders = { [CSRF_HEADER_NAME]: csrfCookie };

    // Unauthenticated rejected
    const unauthHealth = await app.inject({ method: 'GET', url: '/api/delegate/health' });
    expect(unauthHealth.statusCode).toBe(401);

    // Missing CSRF rejected on mutating route
    const noCsrfCmd = await app.inject({
      method: 'POST',
      url: `/api/meetings/${MEETING_ID}/commands`,
      cookies: authCookies,
      payload: { type: 'mute' },
    });
    expect(noCsrfCmd.statusCode).toBe(403);

    // Valid command: mute (spoofed issuedBy is overwritten with authenticated session email)
    const muteRes = await app.inject({
      method: 'POST',
      url: `/api/meetings/${MEETING_ID}/commands`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { type: 'mute', issuedBy: 'attacker@evil.com' },
    });
    expect(muteRes.statusCode).toBe(200);
    expect(publishedCommands).toHaveLength(1);
    expect(publishedCommands[0]?.channel).toBe(`pikapi:meeting:${MEETING_ID}:commands`);
    expect(publishedCommands[0]?.command.type).toBe('mute');
    expect(publishedCommands[0]?.command.issuedBy).toBe(OWNER_USER.email);

    // Valid command: whisper
    const whisperRes = await app.inject({
      method: 'POST',
      url: `/api/meetings/${MEETING_ID}/commands`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { type: 'whisper', text: 'Let them know we ship Friday.', channel: 'voice' },
    });
    expect(whisperRes.statusCode).toBe(200);
    expect(publishedCommands[1]?.command.type).toBe('whisper');

    // Invalid command rejected with 400
    const badCmd = await app.inject({
      method: 'POST',
      url: `/api/meetings/${MEETING_ID}/commands`,
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { type: 'whisper', text: '' },
    });
    expect(badCmd.statusCode).toBe(400);

    // Cross-user IDOR attempts return 404
    for (const [method, url] of [
      ['POST', `/api/meetings/${OTHER_USER_MEETING_ID}/commands`],
      ['POST', `/api/meetings/${OTHER_USER_MEETING_ID}/join`],
      ['POST', `/api/meetings/${OTHER_USER_MEETING_ID}/retry`],
      ['GET', `/api/meetings/${OTHER_USER_MEETING_ID}/stream`],
    ] as const) {
      const idorRes = await app.inject({
        method,
        url,
        cookies: authCookies,
        headers: method === 'POST' ? csrfHeaders : undefined,
        payload: method === 'POST' ? { type: 'leave' } : undefined,
      });
      expect(idorRes.statusCode).toBe(404);
    }

    // Unknown meeting returns 404
    const missingRes = await app.inject({
      method: 'POST',
      url: '/api/meetings/99999999-9999-4999-8999-999999999999/commands',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { type: 'leave' },
    });
    expect(missingRes.statusCode).toBe(404);

    // GET /api/delegate/health
    const healthRes = await app.inject({
      method: 'GET',
      url: '/api/delegate/health',
      cookies: authCookies,
    });
    expect(healthRes.statusCode).toBe(200);
    const healthBody = healthRes.json<{
      delegate: { status: string; delegateEmail: string };
      activeBot: { meetingId: string };
      connectivity: { verloc: { ok: boolean } };
    }>();
    expect(healthBody.delegate.status).toBe('valid');
    expect(healthBody.activeBot.meetingId).toBe(MEETING_ID);
    expect(healthBody.connectivity.verloc.ok).toBe(true);

    // GET /api/delegate/reauth
    const getReauth = await app.inject({
      method: 'GET',
      url: '/api/delegate/reauth',
      cookies: authCookies,
    });
    expect(getReauth.statusCode).toBe(200);
    expect(getReauth.json<{ active: boolean; url: string }>().active).toBe(true);
    expect(getReauth.json<{ active: boolean; url: string }>().url).toContain('6080/vnc.html');

    // POST /api/delegate/reauth start & stop
    const startReauth = await app.inject({
      method: 'POST',
      url: '/api/delegate/reauth',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { action: 'start', ttlMs: 300_000 },
    });
    expect(startReauth.statusCode).toBe(200);
    expect(startReauth.json<{ active: boolean; url: string }>().active).toBe(true);

    const stopReauth = await app.inject({
      method: 'POST',
      url: '/api/delegate/reauth',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { action: 'stop' },
    });
    expect(stopReauth.statusCode).toBe(200);
    expect(stopReauth.json<{ active: boolean }>().active).toBe(false);

    // POST /api/delegate/dry-run blocks non-Meet SSRF URLs
    for (const badUrl of ['not-a-url', 'http://169.254.169.254/latest/meta-data', 'https://evil.com/abc']) {
      const badDryRun = await app.inject({
        method: 'POST',
        url: '/api/delegate/dry-run',
        cookies: authCookies,
        headers: csrfHeaders,
        payload: { meetUrl: badUrl },
      });
      expect(badDryRun.statusCode).toBe(400);
    }

    const dryRunRes = await app.inject({
      method: 'POST',
      url: '/api/delegate/dry-run',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: {
        meetUrl: 'https://meet.google.com/dry-run-call',
        leaveAfterMs: 10_000,
        sendTestChat: true,
      },
    });
    expect(dryRunRes.statusCode).toBe(202);
    expect(dryRunRes.json<{ queued: boolean; jobId: string }>().queued).toBe(true);
    expect(dryRunEnqueued).toHaveLength(1);
    expect(dryRunEnqueued[0]?.meetUrl).toBe('https://meet.google.com/dry-run-call');

    // GET /api/delegate/dry-run/:jobId
    const dryRunStatusRes = await app.inject({
      method: 'GET',
      url: '/api/delegate/dry-run/dry-run-1234',
      cookies: authCookies,
    });
    expect(dryRunStatusRes.statusCode).toBe(200);
    const statusBody = dryRunStatusRes.json<{
      jobId: string;
      state: string;
      report: { ok: boolean; audioInBytes: number };
    }>();
    expect(statusBody.state).toBe('completed');
    expect(statusBody.report.ok).toBe(true);
    expect(statusBody.report.audioInBytes).toBe(256_000);

    const missingDryRunRes = await app.inject({
      method: 'GET',
      url: '/api/delegate/dry-run/dry-run-does-not-exist',
      cookies: authCookies,
    });
    expect(missingDryRunRes.statusCode).toBe(404);

    await app.close();
  });

  it('supports POST /api/meetings/join-now (including calendar deduplication & busy guard), :id/join, and :id/retry', async () => {
    const { deps, meetings, setActiveBot, botJoinEnqueued, schedulerSyncSpy, briefCompileSpy } =
      createLiveDeps(null);
    const app = await buildApp({ auth: TEST_AUTH, logger: false, live: deps });
    const { sessionCookie, csrfCookie } = await loginAndGetCookies(app);
    const authCookies = { [SESSION_COOKIE_NAME]: sessionCookie, [CSRF_COOKIE_NAME]: csrfCookie };
    const csrfHeaders = { [CSRF_HEADER_NAME]: csrfCookie };

    // Invalid non-Google-Meet URLs rejected
    for (const badUrl of [
      'https://zoom.us/j/123456',
      'https://user:pass@meet.google.com/zdx-gfqm-jyu',
      'https://meet.google.com:8443/zdx-gfqm-jyu',
      'https://meet.google.com/zdx-gfqm-jyu/extra',
    ]) {
      const badJoinNow = await app.inject({
        method: 'POST',
        url: '/api/meetings/join-now',
        cookies: authCookies,
        headers: csrfHeaders,
        payload: { meetUrl: badUrl },
      });
      expect(badJoinNow.statusCode).toBe(400);
    }

    // Valid ad-hoc live join (no matching calendar event -> creates ad-hoc row)
    const joinNowRes = await app.inject({
      method: 'POST',
      url: '/api/meetings/join-now',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: {
        meetUrl: 'https://meet.google.com/zdx-gfqm-jyu',
        mode: 'OBSERVE_ONLY',
      },
    });
    expect(joinNowRes.statusCode).toBe(202);
    const joinNowBody = joinNowRes.json<{
      ok: boolean;
      meetingId: string;
      jobId: string;
      meetUrl: string;
      status: string;
      title: string;
      attachedExisting: boolean;
    }>();
    expect(joinNowBody.ok).toBe(true);
    expect(joinNowBody.meetingId).toBe(ADHOC_MEETING_ID);
    expect(joinNowBody.title).toBe('Ad-Hoc Meet (zdx-gfqm-jyu)');
    expect(joinNowBody.status).toBe('SCHEDULED');
    expect(joinNowBody.attachedExisting).toBe(false);
    expect(botJoinEnqueued).toHaveLength(1);
    expect(botJoinEnqueued[0]?.meetUrl).toBe('https://meet.google.com/zdx-gfqm-jyu');
    expect(meetings.get(ADHOC_MEETING_ID)?.morningNote).toBe('Participation mode: OBSERVE_ONLY');

    // Join-now matching an existing scheduled calendar meeting attaches to it instead of creating a duplicate
    const attachRes = await app.inject({
      method: 'POST',
      url: '/api/meetings/join-now',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: {
        meetUrl: 'https://meet.google.com/std-up00-111',
      },
    });
    expect(attachRes.statusCode).toBe(202);
    const attachBody = attachRes.json<{
      ok: boolean;
      meetingId: string;
      title: string;
      attachedExisting: boolean;
    }>();
    expect(attachBody.ok).toBe(true);
    expect(attachBody.meetingId).toBe(SCHEDULED_MEETING_ID);
    expect(attachBody.title).toBe('Scheduled Standup');
    expect(attachBody.attachedExisting).toBe(true);
    expect(botJoinEnqueued).toHaveLength(2);
    expect(botJoinEnqueued[1]?.meetingId).toBe(SCHEDULED_MEETING_ID);

    // Manual join on existing scheduled meeting
    const manualJoinRes = await app.inject({
      method: 'POST',
      url: `/api/meetings/${SCHEDULED_MEETING_ID}/join`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(manualJoinRes.statusCode).toBe(202);
    expect(manualJoinRes.json<{ ok: boolean; meetingId: string }>().meetingId).toBe(
      SCHEDULED_MEETING_ID,
    );
    expect(botJoinEnqueued).toHaveLength(3);

    // Concurrent-call collision guard: when another call owns the delegate profile, return 409 delegate_busy
    setActiveBot({
      workerId: 'meet-bot-1',
      meetingId: MEETING_ID,
      title: 'Live Architecture Sync',
      startedAt: '2026-11-26T10:00:00.000Z',
    });

    const busyJoinNow = await app.inject({
      method: 'POST',
      url: '/api/meetings/join-now',
      cookies: authCookies,
      headers: csrfHeaders,
      payload: { meetUrl: 'https://meet.google.com/new-call-999' },
    });
    expect(busyJoinNow.statusCode).toBe(409);
    expect(busyJoinNow.json<{ error: string; activeMeetingId: string }>().error).toBe('delegate_busy');
    expect(busyJoinNow.json<{ error: string; activeMeetingId: string }>().activeMeetingId).toBe(MEETING_ID);

    const busyManualJoin = await app.inject({
      method: 'POST',
      url: `/api/meetings/${SCHEDULED_MEETING_ID}/join`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(busyManualJoin.statusCode).toBe(409);
    expect(busyManualJoin.json<{ error: string }>().error).toBe('delegate_busy');

    setActiveBot(null);

    // Manual join on meeting without meetUrl returns 400
    const noUrlJoin = await app.inject({
      method: 'POST',
      url: `/api/meetings/${NO_URL_MEETING_ID}/join`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(noUrlJoin.statusCode).toBe(400);

    // Manual join on active meeting returns 409
    const activeJoin = await app.inject({
      method: 'POST',
      url: `/api/meetings/${MEETING_ID}/join`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(activeJoin.statusCode).toBe(409);

    // Retry FAILED meeting resets to SCHEDULED, syncs jobs, and compiles brief when starting soon
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/meetings/${FAILED_MEETING_ID}/retry`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(retryRes.statusCode).toBe(200);
    const retryBody = retryRes.json<{
      ok: boolean;
      meetingId: string;
      status: string;
      briefCompiled: boolean;
    }>();
    expect(retryBody.ok).toBe(true);
    expect(retryBody.status).toBe('SCHEDULED');
    expect(retryBody.briefCompiled).toBe(true);
    expect(meetings.get(FAILED_MEETING_ID)?.state).toBe('SCHEDULED');
    expect(meetings.get(FAILED_MEETING_ID)?.lastError).toBeNull();
    expect(schedulerSyncSpy).toHaveBeenCalledTimes(1);
    expect(briefCompileSpy).toHaveBeenCalledWith({ meetingId: FAILED_MEETING_ID });

    // Retrying a SCHEDULED meeting returns 409
    const retryConflict = await app.inject({
      method: 'POST',
      url: `/api/meetings/${FAILED_MEETING_ID}/retry`,
      cookies: authCookies,
      headers: csrfHeaders,
    });
    expect(retryConflict.statusCode).toBe(409);

    await app.close();
  });

  it('executeDelegateControlRpc awaits reply-channel subscription BEFORE publishing control request', async () => {
    const events: string[] = [];
    const subscribers = new Map<string, (msg: string) => void>();

    const status = await executeDelegateControlRpc(
      {
        requestIdFactory: () => 'req-order-1',
        timeoutMs: 2_000,
        subscribeChannel: async (channel, listener) => {
          events.push('subscribe:start');
          // Simulate Redis network RTT before subscription is confirmed
          await new Promise((resolve) => setTimeout(resolve, 25));
          subscribers.set(channel, listener);
          events.push('subscribe:ready');
          return async () => {
            subscribers.delete(channel);
            events.push('unsubscribe');
          };
        },
        publishControl: async (_channel, rawPayload) => {
          events.push('publish');
          const parsed = JSON.parse(rawPayload) as { replyChannel: string };
          const listener = subscribers.get(parsed.replyChannel);
          // Immediate worker reply right inside publish; would be dropped if subscribe wasn't awaited
          expect(listener).toBeDefined();
          listener?.(
            JSON.stringify({
              ok: true,
              status: {
                active: false,
                url: null,
                startedAt: null,
                expiresAt: null,
                reason: 'stopped_fast',
              },
            }),
          );
        },
      },
      'stop_reauth',
    );

    expect(status.active).toBe(false);
    expect(status.reason).toBe('stopped_fast');
    expect(events).toEqual(['subscribe:start', 'subscribe:ready', 'publish', 'unsubscribe']);
  });

  it('streams initial snapshot, live events, keepalive pings, security headers, and cleans up on SSE disconnect', async () => {
    const { deps, emitEvent, unsubscribedSpy } = createLiveDeps();
    const app = await buildApp({ auth: TEST_AUTH, logger: false, live: deps });
    const { cookieHeader } = await loginAndGetCookies(app);

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();

    try {
      const response = await fetch(`${address}/api/meetings/${MEETING_ID}/stream`, {
        headers: { cookie: cookieHeader },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('x-frame-options')).toBe('DENY');

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let received = '';

      // Read initial snapshot
      while (!received.includes('event: snapshot')) {
        const chunk = (await reader.read()) as { done: boolean; value?: Uint8Array };
        if (chunk.done) break;
        if (chunk.value) {
          received += decoder.decode(chunk.value, { stream: true });
        }
      }
      expect(received).toContain('Live Architecture Sync');

      // Emit a live event and wait for it + keepalive
      emitEvent({
        type: 'bot_heartbeat',
        meetingId: MEETING_ID,
        workerId: 'worker-1',
        state: 'ACTIVE_LISTENING',
        ownerPresent: false,
        muted: true,
        timestamp: new Date().toISOString(),
      });

      while (!received.includes('event: bot_heartbeat') || !received.includes(': keepalive')) {
        const chunk = (await reader.read()) as { done: boolean; value?: Uint8Array };
        if (chunk.done) break;
        if (chunk.value) {
          received += decoder.decode(chunk.value, { stream: true });
        }
      }
      expect(received).toContain('event: bot_heartbeat');
      expect(received).toContain(': keepalive');

      controller.abort();
      await new Promise((r) => setTimeout(r, 30));
      expect(unsubscribedSpy).toHaveBeenCalled();
    } finally {
      controller.abort();
      await app.close();
    }
  });
});

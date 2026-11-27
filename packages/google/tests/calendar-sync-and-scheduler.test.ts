import { randomUUID } from 'node:crypto';
import type { MeetingAttendee } from '@pikapi/core';
import type { MeetingRow, PersonaProfileRow } from '@pikapi/db';
import { describe, expect, it } from 'vitest';
import {
  CalendarSyncService,
  GoogleCalendarClient,
  GoogleNeedsAuthError,
  BullMqJobQueue,
  InMemoryJobQueue,
  MeetingScheduler,
  buildMeetingJobId,
  extractMeetUrl,
  verifyCalendarWebhookHeaders,
  type GoogleCalendarEvent,
} from '../src/index.js';

function createInMemoryMeetingRepo() {
  const byId = new Map<string, MeetingRow>();
  const byCalendarEventId = new Map<string, MeetingRow>();

  return {
    byId,
    findById: async (id: string) => byId.get(id) ?? null,
    findByCalendarEventId: async (calendarEventId: string) =>
      byCalendarEventId.get(calendarEventId) ?? null,
    listUpcoming: async (userId: string, fromTime: Date = new Date()) =>
      [...byId.values()]
        .filter((m) => m.userId === userId && m.scheduledEnd.getTime() >= fromTime.getTime())
        .sort((a, b) => a.scheduledStart.getTime() - b.scheduledStart.getTime()),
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
      const existing = byCalendarEventId.get(input.calendarEventId);
      const now = new Date();
      if (existing) {
        const updated: MeetingRow = {
          ...existing,
          meetUrl: input.meetUrl ?? null,
          title: input.title,
          description: input.description ?? null,
          attendeesJson: input.attendeesJson ?? [],
          scheduledStart: input.scheduledStart,
          scheduledEnd: input.scheduledEnd,
          updatedAt: now,
        };
        byId.set(updated.id, updated);
        byCalendarEventId.set(updated.calendarEventId, updated);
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
        createdAt: now,
        updatedAt: now,
      };
      byId.set(created.id, created);
      byCalendarEventId.set(created.calendarEventId, created);
      return created;
    },
    updateSettings: async (input: {
      id: string;
      autoJoin?: boolean;
      skipToday?: boolean;
      morningNote?: string | null;
    }): Promise<MeetingRow> => {
      const existing = byId.get(input.id);
      if (!existing) throw new Error('Meeting not found');
      const updated: MeetingRow = {
        ...existing,
        autoJoin: input.autoJoin ?? existing.autoJoin,
        skipToday: input.skipToday ?? existing.skipToday,
        morningNote: input.morningNote !== undefined ? input.morningNote : existing.morningNote,
        updatedAt: new Date(),
      };
      byId.set(updated.id, updated);
      byCalendarEventId.set(updated.calendarEventId, updated);
      return updated;
    },
  };
}

describe('extractMeetUrl', () => {
  it('extracts Meet URLs from hangoutLink, conferenceData, location, and description', () => {
    expect(
      extractMeetUrl({
        id: '1',
        hangoutLink: 'https://meet.google.com/abc-defg-hij',
      }),
    ).toBe('https://meet.google.com/abc-defg-hij');

    expect(
      extractMeetUrl({
        id: '2',
        conferenceData: {
          entryPoints: [
            { entryPointType: 'phone', uri: 'tel:+1234567890' },
            { entryPointType: 'video', uri: 'https://meet.google.com/xyz-uvwx-rst' },
          ],
        },
      }),
    ).toBe('https://meet.google.com/xyz-uvwx-rst');

    expect(
      extractMeetUrl({
        id: '3',
        location: 'Google Meet: https://meet.google.com/loc-meet-url',
      }),
    ).toBe('https://meet.google.com/loc-meet-url');

    expect(
      extractMeetUrl({
        id: '4',
        description: 'Join here (https://meet.google.com/des-crip-tin). Thanks!',
      }),
    ).toBe('https://meet.google.com/des-crip-tin');

    expect(
      extractMeetUrl({
        id: '5',
        summary: 'Lunch break',
        location: 'Cafeteria',
      }),
    ).toBeNull();
  });
});

describe('verifyCalendarWebhookHeaders', () => {
  it('fails closed when token is unset, rejects mismatched token/channelId, and accepts valid headers', () => {
    // Missing expectedToken fails closed by default
    expect(
      verifyCalendarWebhookHeaders({
        headers: {
          'x-goog-channel-id': 'chan-1',
          'x-goog-resource-state': 'exists',
        },
      }),
    ).toMatchObject({ valid: false, reason: 'webhook_token_not_configured' });

    // Mismatched token rejected
    expect(
      verifyCalendarWebhookHeaders({
        headers: {
          'X-Goog-Channel-Id': 'chan-1',
          'X-Goog-Channel-Token': 'wrong-secret',
          'X-Goog-Resource-State': 'exists',
        },
        expectedToken: 'super-secret-token',
      }),
    ).toMatchObject({ valid: false, reason: 'invalid_channel_token' });

    // Mismatched channelId rejected
    expect(
      verifyCalendarWebhookHeaders({
        headers: {
          'x-goog-channel-id': 'chan-other',
          'x-goog-channel-token': 'super-secret-token',
          'x-goog-resource-state': 'exists',
        },
        expectedToken: 'super-secret-token',
        expectedChannelId: 'chan-1',
      }),
    ).toMatchObject({ valid: false, reason: 'invalid_channel_id' });

    // Missing resource-state rejected
    expect(
      verifyCalendarWebhookHeaders({
        headers: {
          'x-goog-channel-id': 'chan-1',
          'x-goog-channel-token': 'super-secret-token',
        },
        expectedToken: 'super-secret-token',
      }),
    ).toMatchObject({ valid: false, reason: 'missing_resource_state' });

    // Valid webhook headers accepted
    expect(
      verifyCalendarWebhookHeaders({
        headers: {
          'X-Goog-Channel-Id': 'chan-1',
          'X-Goog-Channel-Token': 'super-secret-token',
          'X-Goog-Resource-State': 'exists',
          'X-Goog-Resource-Id': 'res-99',
          'X-Goog-Message-Number': '42',
        },
        expectedToken: 'super-secret-token',
        expectedChannelId: 'chan-1',
      }),
    ).toEqual({
      valid: true,
      channelId: 'chan-1',
      resourceState: 'exists',
      resourceId: 'res-99',
      messageNumber: '42',
    });
  });
});

describe('CalendarSyncService & MeetingScheduler', () => {
  it('expands recurring daily 11:00 AM events idempotently, invites delegate cleanly, and schedules T-60m/T-15m/T-1m jobs', async () => {
    const userId = randomUUID();
    const now = new Date('2026-11-26T08:00:00.000Z');
    const patchedBodies: Array<{ eventId: string; attendees: Array<{ email: string }> }> = [];

    const recurringEvents: GoogleCalendarEvent[] = [
      {
        id: 'daily_standup_20261126',
        recurringEventId: 'daily_standup_master',
        status: 'confirmed',
        summary: 'Daily 11:00 AM Standup',
        hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc',
        start: { dateTime: '2026-11-26T11:00:00.000Z' },
        end: { dateTime: '2026-11-26T11:30:00.000Z' },
        organizer: { email: 'kunal@company.com', self: true },
        attendees: [
          { email: 'kunal@company.com', displayName: 'Kunal', responseStatus: 'accepted' },
          { email: 'alex@company.com', displayName: 'Alex', responseStatus: 'accepted' },
        ],
      },
      {
        id: 'daily_standup_20261127',
        recurringEventId: 'daily_standup_master',
        status: 'confirmed',
        summary: 'Daily 11:00 AM Standup',
        conferenceData: {
          entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/aaa-bbbb-ccc' }],
        },
        start: { dateTime: '2026-11-27T11:00:00.000Z' },
        end: { dateTime: '2026-11-27T11:30:00.000Z' },
        organizer: { email: 'pm@company.com', self: false },
        guestsCanInviteOthers: true,
        attendees: [
          { email: 'pm@company.com', responseStatus: 'accepted' },
          { email: 'kunal@company.com', responseStatus: 'accepted' },
        ],
      },
      {
        id: 'restricted_external_call',
        status: 'confirmed',
        summary: 'External Partner Sync',
        hangoutLink: 'https://meet.google.com/ext-call-url',
        start: { dateTime: '2026-11-26T15:00:00.000Z' },
        end: { dateTime: '2026-11-26T15:30:00.000Z' },
        organizer: { email: 'partner@external.io', self: false },
        guestsCanInviteOthers: true,
        attendees: [{ email: 'partner@external.io' }, { email: 'kunal@company.com' }],
      },
      {
        id: 'lunch_block_no_meet',
        status: 'confirmed',
        summary: 'Lunch',
        start: { dateTime: '2026-11-26T12:30:00.000Z' },
        end: { dateTime: '2026-11-26T13:00:00.000Z' },
      },
    ];

    const calendarClient = new GoogleCalendarClient({
      getAccessToken: async () => 'access-token',
      fetchFn: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (init?.method === 'PATCH') {
          const eventId = decodeURIComponent(url.pathname.split('/').pop() ?? '');
          const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
            attendees: Array<{ email: string }>;
          };

          if (eventId === 'restricted_external_call') {
            return new Response(
              JSON.stringify({
                error: { code: 403, message: 'Forbidden to modify attendees', status: 'PERMISSION_DENIED' },
              }),
              { status: 403, headers: { 'content-type': 'application/json' } },
            );
          }

          patchedBodies.push({ eventId, attendees: body.attendees });
          const original = recurringEvents.find((e) => e.id === eventId)!;
          original.attendees = body.attendees;
          return new Response(JSON.stringify(original), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }

        // Verify singleEvents=true and orderBy=startTime
        expect(url.searchParams.get('singleEvents')).toBe('true');
        expect(url.searchParams.get('orderBy')).toBe('startTime');
        return new Response(JSON.stringify({ items: recurringEvents }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const meetingRepo = createInMemoryMeetingRepo();
    const personaRepo = {
      findByUserId: async (): Promise<PersonaProfileRow | null> => ({
        id: randomUUID(),
        userId,
        roleSummary: '',
        currentFocus: '',
        styleGuide: '',
        styleExamplesJson: [],
        neverDiscloseRules: [],
        voiceId: null,
        gmailAllowlist: [],
        driveAllowlist: [],
        ownerPresencePolicy: 'shadow_notetaker',
        dailyAutoJoinDefault: true,
        createdAt: now,
        updatedAt: now,
      }),
    };

    const jobQueue = new InMemoryJobQueue();
    const scheduler = new MeetingScheduler({ queue: jobQueue, now: () => now });
    const syncService = new CalendarSyncService({
      calendarClient,
      meetingRepo,
      personaRepo,
      scheduler,
      now: () => now,
    });

    // First sync
    const res1 = await syncService.syncUserCalendar({
      userId,
      delegateEmail: 'kunal.ai@company.com',
    });

    // Lunch without Meet URL is skipped; 3 Meet events synced
    expect(res1.syncedCount).toBe(3);
    expect(res1.createdCount).toBe(3);
    expect(res1.delegateInvitedCount).toBe(2);
    expect(res1.delegateInviteWarnings).toBe(1); // 403 handled gracefully without failing sync!
    expect(patchedBodies[0]?.attendees.map((a) => a.email)).toEqual([
      'kunal@company.com',
      'alex@company.com',
      'kunal.ai@company.com',
    ]);

    // 3 meetings * 3 stages = 9 deterministic delayed jobs
    expect(jobQueue.getAllDelayedJobs()).toHaveLength(9);

    const firstMeeting = res1.meetings[0]!;
    const canaryJob = jobQueue.getJob(
      buildMeetingJobId(firstMeeting.id, 'auth_canary', firstMeeting.scheduledStart),
    );
    const briefJob = jobQueue.getJob(
      buildMeetingJobId(firstMeeting.id, 'pre_call_brief', firstMeeting.scheduledStart),
    );
    const joinJob = jobQueue.getJob(
      buildMeetingJobId(firstMeeting.id, 'join_meeting', firstMeeting.scheduledStart),
    );

    // ScheduledStart = 11:00, now = 08:00 -> T-60m=10:00 (2h), T-15m=10:45 (2h45m), T-1m=10:59 (2h59m)
    expect(canaryJob?.delayMs).toBe(2 * 60 * 60 * 1000);
    expect(briefJob?.delayMs).toBe(165 * 60 * 1000);
    expect(joinJob?.delayMs).toBe(179 * 60 * 1000);

    // Re-running sync produces ZERO duplicate meetings and ZERO duplicate jobs
    const res2 = await syncService.syncUserCalendar({
      userId,
      delegateEmail: 'kunal.ai@company.com',
    });
    expect(res2.createdCount).toBe(0);
    expect(res2.updatedCount).toBe(3);
    expect(meetingRepo.byId.size).toBe(3);
    expect(jobQueue.getAllDelayedJobs()).toHaveLength(9);
  });

  it('bounds Calendar listAllEvents pagination and isolates per-event sync errors while rethrowing NEEDS_AUTH', async () => {
    let pageCalls = 0;
    const loopingClient = new GoogleCalendarClient({
      getAccessToken: async () => 'token',
      fetchFn: async () => {
        pageCalls++;
        return new Response(
          JSON.stringify({
            items: [{ id: `evt-${pageCalls}` }],
            nextPageToken: pageCalls < 3 ? `tok-${pageCalls}` : 'tok-1', // cycle!
          }),
          { status: 200 },
        );
      },
    });
    const events = await loopingClient.listAllEvents({ maxPages: 10 });
    expect(pageCalls).toBe(3);
    expect(events).toHaveLength(3);

    // Per-event error isolation: 1 bad event fails, remaining events still sync
    const userId = randomUUID();
    const now = new Date('2026-11-26T08:00:00.000Z');
    const meetingRepo = createInMemoryMeetingRepo();
    const origUpsert = meetingRepo.upsertFromCalendar;
    meetingRepo.upsertFromCalendar = async (input) => {
      if (input.calendarEventId === 'bad-event') {
        throw new Error('Transient DB constraint error');
      }
      return origUpsert(input);
    };

    const syncService = new CalendarSyncService({
      calendarClient: {
        listAllEvents: async () => [
          {
            id: 'bad-event',
            status: 'confirmed',
            summary: 'Broken Event',
            hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc',
            start: { dateTime: '2026-11-26T11:00:00.000Z' },
            end: { dateTime: '2026-11-26T11:30:00.000Z' },
          },
          {
            id: 'good-event',
            status: 'confirmed',
            summary: 'Healthy Event',
            hangoutLink: 'https://meet.google.com/ddd-eeee-fff',
            start: { dateTime: '2026-11-26T12:00:00.000Z' },
            end: { dateTime: '2026-11-26T12:30:00.000Z' },
          },
        ],
        patchEventAttendees: async () => ({ patched: false, event: { id: 'x' } }),
      },
      meetingRepo,
      personaRepo: { findByUserId: async () => null },
      now: () => now,
    });

    const syncRes = await syncService.syncUserCalendar({ userId });
    expect(syncRes.syncedCount).toBe(1);
    expect(syncRes.failedCount).toBe(1);
    expect(syncRes.meetings[0]?.calendarEventId).toBe('good-event');

    // GoogleNeedsAuthError must propagate immediately rather than being swallowed
    const authFailSync = new CalendarSyncService({
      calendarClient: {
        listAllEvents: async () => [
          {
            id: 'auth-fail-event',
            status: 'confirmed',
            summary: 'Auth Fail Event',
            hangoutLink: 'https://meet.google.com/aaa-bbbb-ccc',
            start: { dateTime: '2026-11-26T11:00:00.000Z' },
            end: { dateTime: '2026-11-26T11:30:00.000Z' },
            organizer: { email: 'kunal@company.com', self: true },
          },
        ],
        patchEventAttendees: async () => {
          throw new GoogleNeedsAuthError('Revoked');
        },
      },
      meetingRepo,
      personaRepo: { findByUserId: async () => null },
      now: () => now,
    });
    await expect(
      authFailSync.syncUserCalendar({ userId, delegateEmail: 'bot@company.com' }),
    ).rejects.toBeInstanceOf(GoogleNeedsAuthError);
  });

  it('replaces stale jobs on reschedule and cancels jobs when skipToday or autoJoin=false is toggled', async () => {
    const now = new Date('2026-11-26T09:00:00.000Z');
    const userId = randomUUID();
    const meetingId = randomUUID();
    const jobQueue = new InMemoryJobQueue();
    const scheduler = new MeetingScheduler({ queue: jobQueue, now: () => now });

    const originalStart = new Date('2026-11-26T11:00:00.000Z');
    const meeting: MeetingRow = {
      id: meetingId,
      userId,
      calendarEventId: 'evt-reschedule',
      meetUrl: 'https://meet.google.com/res-ched-ule',
      title: '11 AM Sync',
      description: null,
      attendeesJson: [],
      scheduledStart: originalStart,
      scheduledEnd: new Date('2026-11-26T11:30:00.000Z'),
      state: 'SCHEDULED',
      version: 1,
      autoJoin: true,
      skipToday: false,
      morningNote: null,
      compiledBriefJson: null,
      lastError: null,
      joinedAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await scheduler.syncMeetingJobs(meeting);
    expect(jobQueue.getAllDelayedJobs()).toHaveLength(3);
    expect(
      jobQueue.getJob(buildMeetingJobId(meetingId, 'join_meeting', originalStart)),
    ).toBeDefined();

    // Reschedule meeting to 14:00
    const newStart = new Date('2026-11-26T14:00:00.000Z');
    const rescheduled: MeetingRow = {
      ...meeting,
      scheduledStart: newStart,
      scheduledEnd: new Date('2026-11-26T14:30:00.000Z'),
    };
    const reschedResult = await scheduler.syncMeetingJobs(rescheduled);
    expect(reschedResult.removedJobIds).toHaveLength(3);
    expect(reschedResult.scheduledJobIds).toHaveLength(3);
    expect(jobQueue.getAllDelayedJobs()).toHaveLength(3);
    expect(
      jobQueue.getJob(buildMeetingJobId(meetingId, 'join_meeting', originalStart)),
    ).toBeUndefined();
    expect(
      jobQueue.getJob(buildMeetingJobId(meetingId, 'join_meeting', newStart))?.delayMs,
    ).toBe(299 * 60 * 1000);

    // Toggle skipToday = true -> removes all pending jobs
    const skipResult = await scheduler.syncMeetingJobs({ ...rescheduled, skipToday: true });
    expect(skipResult.eligible).toBe(false);
    expect(skipResult.removedJobIds).toHaveLength(3);
    expect(jobQueue.getAllDelayedJobs()).toHaveLength(0);

    // Re-enable skipToday=false -> restores jobs; then autoJoin=false -> cancels jobs
    await scheduler.syncMeetingJobs(rescheduled);
    expect(jobQueue.getAllDelayedJobs()).toHaveLength(3);
    await scheduler.syncMeetingJobs({ ...rescheduled, autoJoin: false });
    expect(jobQueue.getAllDelayedJobs()).toHaveLength(0);

    // Register 5-minute repeatable calendar_reconcile job
    const repeatable = await scheduler.ensureCalendarReconcileJob(userId);
    expect(repeatable.everyMs).toBe(5 * 60 * 1000);
    expect(jobQueue.getRepeatableJobs()).toHaveLength(1);
  });

  it('BullMqJobQueue.upsertDelayedJob replaces retained completed/failed jobs on retry but skips active/delayed jobs', async () => {
    const added: Array<{ name: string; jobId?: string }> = [];
    const removed: string[] = [];
    const jobStates = new Map<string, string>([
      ['job-failed', 'failed'],
      ['job-completed', 'completed'],
      ['job-delayed', 'delayed'],
    ]);

    const fakeQueue = {
      getJob: async (id: string) => {
        const state = jobStates.get(id);
        if (!state) return null;
        return {
          id,
          getState: async () => state,
          remove: async () => {
            removed.push(id);
            jobStates.delete(id);
          },
        };
      },
      add: async (name: string, _data: unknown, opts: { jobId?: string }) => {
        added.push({ name, jobId: opts.jobId });
      },
    };

    const wrapper = new BullMqJobQueue(fakeQueue as never);
    const baseData = {
      kind: 'join_meeting' as const,
      meetingId: 'm-1',
      userId: 'u-1',
      calendarEventId: 'e-1',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      scheduledStartIso: '2026-11-27T11:00:00.000Z',
    };

    await wrapper.upsertDelayedJob({ jobId: 'job-failed', name: 'join_meeting', data: baseData, delayMs: 0, runAt: new Date() });
    await wrapper.upsertDelayedJob({ jobId: 'job-completed', name: 'join_meeting', data: baseData, delayMs: 0, runAt: new Date() });
    await wrapper.upsertDelayedJob({ jobId: 'job-delayed', name: 'join_meeting', data: baseData, delayMs: 0, runAt: new Date() });

    expect(removed).toEqual(['job-failed', 'job-completed']);
    expect(added.map((a) => a.jobId)).toEqual(['job-failed', 'job-completed']);
  });
});

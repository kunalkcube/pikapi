import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { MeetingRow } from '@pikapi/db';
import type {
  BrowserContextLike,
  LaunchPersistentBrowserOptions,
  LocatorLike,
  MeetingTransport,
  SpawnedProcessLike,
} from '@pikapi/transport';
import { describe, expect, it, vi } from 'vitest';
import {
  UNAUTHENTICATED_MEET_SIGN_IN_SELECTOR,
  isUnauthenticatedMeetMarketingUrl,
  runDelegateAuthCanary,
} from '../src/canary.js';
import { DELEGATE_HEALTH_REDIS_KEY } from '../src/constants.js';
import { runDryRunMeetCheck } from '../src/dry-run.js';
import {
  DEFAULT_REAUTH_TARGET_URL,
  DEFAULT_WEBSOCKIFY_READY_TIMEOUT_MS,
  DEFAULT_X11VNC_READY_TIMEOUT_MS,
  DEFAULT_X11_READY_TIMEOUT_MS,
  ReAuthPortalController,
} from '../src/reauth-portal.js';
import {
  DELEGATE_ACTIVE_BOT_REDIS_KEY,
  DEFAULT_WORKER_LOCK_DURATION_MS,
  DEFAULT_WORKER_MAX_STALLED_COUNT,
  DEFAULT_WORKER_STALLED_INTERVAL_MS,
  RedisMeetingLock,
  createMeetBotWorker,
  processMeetBotJob,
} from '../src/worker.js';

function createFakeRedisStore() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string, ...args: Array<string | number>) {
      const hasNx = args.includes('NX');
      if (hasNx && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return 'OK' as const;
    },
    async eval(script: string, _numkeys: number, ...args: Array<string | number>) {
      const key = String(args[0]);
      const expectedOwner = String(args[1]);
      if (store.get(key) !== expectedOwner) {
        return 0;
      }
      if (script.includes('del')) {
        store.delete(key);
      }
      return 1;
    },
    async del(key: string) {
      return store.delete(key) ? 1 : 0;
    },
  };
}

function makeMockLocator(countVal: number): LocatorLike {
  const locator: LocatorLike = {
    count: async () => countVal,
    isVisible: async () => countVal > 0,
    click: async () => undefined,
    fill: async () => undefined,
    getAttribute: async () => null,
    textContent: async () => null,
    first: () => locator,
  };
  return locator;
}

function createFakeMeeting(overrides: Partial<MeetingRow> = {}): MeetingRow {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    calendarEventId: 'evt-worker-1',
    meetUrl: 'https://meet.google.com/xyz-abcd-efg',
    title: 'Weekly Sync',
    description: null,
    attendeesJson: [],
    scheduledStart: new Date('2026-11-26T10:00:00Z'),
    scheduledEnd: new Date('2026-11-26T10:30:00Z'),
    state: 'PREPARING',
    version: 1,
    autoJoin: true,
    skipToday: false,
    morningNote: null,
    compiledBriefJson: null,
    lastError: null,
    joinedAt: null,
    endedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('RedisMeetingLock & MeetBotWorker', () => {
  it('enforces distributed mutex lock ownership and safe Lua release', async () => {
    const redis = createFakeRedisStore();
    const lockA = new RedisMeetingLock({ redis, workerId: 'worker-a', ttlMs: 30_000 });
    const lockB = new RedisMeetingLock({ redis, workerId: 'worker-b', ttlMs: 30_000 });

    const meetingId = '11111111-2222-4333-8444-555555555555';
    expect(await lockA.acquire(meetingId)).toBe(true);
    expect(await lockB.acquire(meetingId)).toBe(false);

    // Worker B cannot renew or release Worker A's lock
    expect(await lockB.renew(meetingId)).toBe(false);
    expect(await lockB.release(meetingId)).toBe(false);

    // Worker A can renew and release
    expect(await lockA.renew(meetingId)).toBe(true);
    expect(await lockA.release(meetingId)).toBe(true);
    expect(await lockB.acquire(meetingId)).toBe(true);
  });

  it('dispatches join_meeting with lock guard and configures concurrency=1 and 300s lockDuration on BullMQ Worker', async () => {
    const redis = createFakeRedisStore();
    const lock = new RedisMeetingLock({ redis, workerId: 'worker-1' });
    const meeting = createFakeMeeting();
    const runSpy = vi.fn(async () => ({
      meetingId: meeting.id,
      exitReason: 'host_ended' as const,
      finalState: 'POST_PROCESSING' as const,
      introSent: true,
      transcriptSegmentsCount: 3,
      spokenTurnsCount: 1,
    }));

    const result = await processMeetBotJob(
      'join_meeting',
      {
        meetingId: meeting.id,
        userId: meeting.userId,
        meetUrl: meeting.meetUrl!,
        title: meeting.title,
        scheduledStart: meeting.scheduledStart.toISOString(),
        scheduledEnd: meeting.scheduledEnd.toISOString(),
      },
      {
        workerId: 'worker-1',
        lock,
        meetingRepo: { findById: async () => meeting },
        activeBotStore: redis,
        createRunner: () => ({ run: runSpy }),
      },
    );

    expect(result.handled).toBe(true);
    expect(result.action).toBe('call_host_ended');
    expect(runSpy).toHaveBeenCalledOnce();
    // Lock must be released after completion
    expect(redis.store.size).toBe(0);

    // Skips if another worker already holds lock
    const otherLock = new RedisMeetingLock({ redis, workerId: 'worker-other' });
    await otherLock.acquire(meeting.id);
    const busyRes = await processMeetBotJob(
      'join_meeting',
      {
        meetingId: meeting.id,
        userId: meeting.userId,
        meetUrl: meeting.meetUrl!,
        title: meeting.title,
        scheduledStart: meeting.scheduledStart.toISOString(),
        scheduledEnd: meeting.scheduledEnd.toISOString(),
      },
      {
        workerId: 'worker-1',
        lock,
        meetingRepo: { findById: async () => meeting },
        createRunner: () => ({ run: runSpy }),
      },
    );
    expect(busyRes.action).toBe('lock_busy');

    // Verify BullMQ worker enforces concurrency=1, 300s lockDuration, and bounded fail retention
    const worker = createMeetBotWorker('redis://localhost:6379', {
      lock,
      meetingRepo: { findById: async () => null },
      createRunner: () => ({ run: runSpy }),
    });
    expect(worker.opts.concurrency).toBe(1);
    expect(worker.opts.lockDuration).toBe(DEFAULT_WORKER_LOCK_DURATION_MS);
    expect(worker.opts.lockDuration).toBe(300_000);
    expect(worker.opts.stalledInterval).toBe(DEFAULT_WORKER_STALLED_INTERVAL_MS);
    expect(worker.opts.maxStalledCount).toBe(DEFAULT_WORKER_MAX_STALLED_COUNT);
    expect(worker.opts.removeOnFail).toEqual({ count: 100 });
    await worker.close();
  });

  it('stops active noVNC re-auth portal before running dry_run_join to release delegate profile lock', async () => {
    const redis = createFakeRedisStore();
    const lock = new RedisMeetingLock({ redis, workerId: 'worker-1' });
    let active = true;
    const stopSession = vi.fn(async (reason?: string) => {
      active = false;
      return {
        active: false,
        url: null,
        startedAt: null,
        expiresAt: null,
        display: ':99',
        wsPort: 6080,
        reason,
      };
    });
    const runDryRun = vi.fn(async () => ({
      ok: true,
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      joined: true,
      admitted: true,
      lobbyWaiting: false,
      lobbyDenied: false,
      chatPosted: false,
      audioInBytes: 1280,
      participantsCount: 2,
      durationMs: 1200,
    }));

    const result = await processMeetBotJob(
      'dry_run_join',
      { meetUrl: 'https://meet.google.com/abc-defg-hij', leaveAfterMs: 5000 },
      {
        workerId: 'worker-1',
        lock,
        meetingRepo: { findById: async () => null },
        createRunner: () => ({ run: vi.fn() }),
        reauthPortal: {
          startSession: vi.fn(),
          stopSession,
          getStatus: () => ({
            active,
            url: active ? 'http://localhost:6080/vnc.html?autoconnect=1&resize=scale' : null,
            startedAt: null,
            expiresAt: null,
            display: ':99',
            wsPort: 6080,
          }),
        },
        runDryRun,
      },
    );

    expect(stopSession).toHaveBeenCalledWith('preempted_by_dry_run_join');
    expect(runDryRun).toHaveBeenCalledOnce();
    expect(result.action).toBe('dry_run_passed');
  });

  it('renews DELEGATE_ACTIVE_BOT_REDIS_KEY during long calls and guards auth_canary / dry_run_join against concurrent reauth', async () => {
    const redis = createFakeRedisStore();
    const setSpy = vi.spyOn(redis, 'set');
    const lock = new RedisMeetingLock({ redis, workerId: 'worker-1' });
    const meeting = createFakeMeeting();

    // 1. Long join_meeting renews active bot marker periodically and deletes on exit
    await processMeetBotJob(
      'join_meeting',
      {
        meetingId: meeting.id,
        userId: meeting.userId,
        meetUrl: meeting.meetUrl!,
        title: meeting.title,
        scheduledStart: meeting.scheduledStart.toISOString(),
        scheduledEnd: meeting.scheduledEnd.toISOString(),
      },
      {
        workerId: 'worker-1',
        lock,
        meetingRepo: { findById: async () => meeting },
        activeBotStore: redis,
        activeBotTtlMs: 200,
        activeBotRenewIntervalMs: 25,
        createRunner: () => ({
          run: async () => {
            await new Promise((r) => setTimeout(r, 75));
            return {
              meetingId: meeting.id,
              exitReason: 'host_ended' as const,
              finalState: 'POST_PROCESSING' as const,
              introSent: true,
              transcriptSegmentsCount: 1,
              spokenTurnsCount: 0,
            };
          },
        }),
      },
    );

    const activeBotSets = setSpy.mock.calls.filter(
      (call) => call[0] === DELEGATE_ACTIVE_BOT_REDIS_KEY,
    );
    expect(activeBotSets.length).toBeGreaterThanOrEqual(2);
    expect(redis.store.has(DELEGATE_ACTIVE_BOT_REDIS_KEY)).toBe(false);

    // 2. auth_canary sets active bot key while running and clears it afterward
    let keySetDuringCanary = false;
    await processMeetBotJob(
      'auth_canary',
      { delegateEmail: 'delegate@company.com' },
      {
        workerId: 'worker-1',
        lock,
        meetingRepo: { findById: async () => null },
        activeBotStore: redis,
        createRunner: () => ({ run: vi.fn() }),
        runCanary: async () => {
          keySetDuringCanary = redis.store.has(DELEGATE_ACTIVE_BOT_REDIS_KEY);
          return {
            ok: true,
            record: {
              status: 'valid',
              lastCheckedAt: new Date().toISOString(),
              delegateEmail: 'delegate@company.com',
            },
          };
        },
      },
    );
    expect(keySetDuringCanary).toBe(true);
    expect(redis.store.has(DELEGATE_ACTIVE_BOT_REDIS_KEY)).toBe(false);
  });
});

describe('Delegate Auth Canary, noVNC ReAuth Portal & Dry-Run', () => {
  it('detects valid Meet vs workspace marketing vs accounts.google.com redirects and avoids SignOutOptions false positives', async () => {
    expect(isUnauthenticatedMeetMarketingUrl('https://workspace.google.com/products/meet/')).toBe(
      true,
    );
    expect(isUnauthenticatedMeetMarketingUrl('https://meet.google.com/landing')).toBe(false);
    // Selector must not match signed-in account avatar link `accounts.google.com/SignOutOptions`
    expect(UNAUTHENTICATED_MEET_SIGN_IN_SELECTOR).not.toContain('a[href*="accounts.google.com"]');
    expect(UNAUTHENTICATED_MEET_SIGN_IN_SELECTOR).toContain('accounts.google.com/ServiceLogin');

    const redis = createFakeRedisStore();
    const expiredNotifications: string[] = [];

    const makeMockContext = (url: string, signInCount = 0): BrowserContextLike => {
      const page = {
        goto: vi.fn(async () => undefined),
        url: () => url,
        locator: () => makeMockLocator(signInCount),
        evaluate: async () => undefined as never,
        waitForTimeout: async () => undefined,
      };
      return {
        pages: () => [page],
        newPage: async () => page,
        route: async () => undefined,
        close: async () => undefined,
      };
    };

    const validRes = await runDelegateAuthCanary({
      delegateEmail: 'kunal.ai@company.com',
      browserLauncher: async () => makeMockContext('https://meet.google.com/landing', 0),
      redis,
    });
    expect(validRes.ok).toBe(true);
    expect(validRes.record.status).toBe('valid');
    expect(
      (JSON.parse(redis.store.get(DELEGATE_HEALTH_REDIS_KEY)!) as { status: string }).status,
    ).toBe('valid');

    const marketingRes = await runDelegateAuthCanary({
      delegateEmail: 'kunal.ai@company.com',
      browserLauncher: async () =>
        makeMockContext('https://workspace.google.com/products/meet/', 0),
      redis,
      onAuthExpired: (rec) => {
        expiredNotifications.push(rec.reason ?? 'expired');
      },
    });
    expect(marketingRes.ok).toBe(false);
    expect(marketingRes.record.status).toBe('expired');
    expect(marketingRes.record.redirectUrl).toBe('https://workspace.google.com/products/meet/');
    expect(
      (JSON.parse(redis.store.get(DELEGATE_HEALTH_REDIS_KEY)!) as { status: string }).status,
    ).toBe('expired');

    const expiredRes = await runDelegateAuthCanary({
      delegateEmail: 'kunal.ai@company.com',
      browserLauncher: async () =>
        makeMockContext('https://accounts.google.com/v3/signin/identifier', 0),
      redis,
      onAuthExpired: (rec) => {
        expiredNotifications.push(rec.reason ?? 'expired');
      },
    });
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.record.status).toBe('expired');
    expect(expiredNotifications).toHaveLength(2);
    expect(
      (JSON.parse(redis.store.get(DELEGATE_HEALTH_REDIS_KEY)!) as { status: string }).status,
    ).toBe('expired');
  });

  it('starts password-protected noVNC ReAuth portal with ServiceLogin target, extended startup timeouts, and clean cookie/render flags', async () => {
    expect(DEFAULT_REAUTH_TARGET_URL).toBe(
      'https://accounts.google.com/ServiceLogin?continue=https://meet.google.com/',
    );
    expect(DEFAULT_X11_READY_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_X11VNC_READY_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_WEBSOCKIFY_READY_TIMEOUT_MS).toBe(30_000);

    const spawned: Array<{ cmd: string; args: readonly string[]; proc: SpawnedProcessLike }> = [];
    const spawnFn = (cmd: string, args: readonly string[]): SpawnedProcessLike => {
      const proc = new EventEmitter() as SpawnedProcessLike;
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.exitCode = null;
      proc.killed = false;
      proc.kill = vi.fn(() => {
        proc.killed = true;
        proc.exitCode = 0;
        proc.emit('exit', 0, 'SIGTERM');
        return true;
      });
      spawned.push({ cmd, args, proc });
      return proc;
    };

    const gotoSpy = vi.fn(async () => undefined);
    const capturedLaunch: { opts?: LaunchPersistentBrowserOptions } = {};
    const ctxClosed = vi.fn(async () => undefined);
    const browserLauncher = vi.fn(
      async (opts: LaunchPersistentBrowserOptions): Promise<BrowserContextLike> => {
        capturedLaunch.opts = opts;
        const page = {
          goto: gotoSpy,
          url: () => DEFAULT_REAUTH_TARGET_URL,
          locator: () => makeMockLocator(0),
          evaluate: async () => undefined as never,
          waitForTimeout: async () => undefined,
        };
        return {
          pages: () => [page],
          newPage: async () => page,
          route: async () => undefined,
          close: ctxClosed,
        };
      },
    );

    const noPwdPortal = new ReAuthPortalController({ spawnFn, browserLauncher });
    await expect(noPwdPortal.startSession()).rejects.toThrow(/NOVNC_PASSWORD/);

    const redis = createFakeRedisStore();
    const portal = new ReAuthPortalController({
      novncPassword: 'secret-vnc-password',
      publicBaseUrl: 'https://kcube.local:4000',
      wsPort: 6080,
      defaultTtlMs: 1_000,
      spawnFn,
      browserLauncher,
      redis,
    });

    const status = await portal.startSession({ ttlMs: 1_000 });
    expect(status.active).toBe(true);
    expect(status.url).toBe('https://kcube.local:6080/vnc.html?autoconnect=1&resize=scale');
    expect(spawned.map((s) => s.cmd)).toEqual(['Xvfb', 'x11vnc', 'websockify']);

    // Verify target URL and cookie/render flags
    expect(gotoSpy).toHaveBeenCalledWith(DEFAULT_REAUTH_TARGET_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 45_000,
    });
    expect(capturedLaunch.opts?.args).toEqual(
      expect.arrayContaining([
        '--disable-sync',
        '--password-store=basic',
        '--use-mock-keychain',
        '--disable-gpu',
        '--disable-gpu-compositing',
        '--disable-webgl',
        '--disable-3d-apis',
        '--disable-accelerated-2d-canvas',
      ]),
    );

    // Verify password and -noxdamage passed to x11vnc, and explicit 0.0.0.0 bind to websockify
    const x11vncCall = spawned.find((s) => s.cmd === 'x11vnc')!;
    expect(x11vncCall.args).toContain('secret-vnc-password');
    expect(x11vncCall.args).toContain('-noxdamage');
    const wsCall = spawned.find((s) => s.cmd === 'websockify')!;
    expect(wsCall.args).toContain('0.0.0.0:6080');

    const stopped = await portal.stopSession('verified');
    expect(stopped.active).toBe(false);
    expect(ctxClosed).toHaveBeenCalledOnce();
    expect(spawned.every((s) => s.proc.killed)).toBe(true);
  });

  it('executes dry-run verification harness for admitted calls, lobbyWaiting (ok: true), and lobbyDenied (ok: false)', async () => {
    const makeTransport = (onJoin: (emitter: EventEmitter, audio: PassThrough) => void) => {
      const emitter = new EventEmitter();
      const audioInStream = new PassThrough();
      const sentChats: string[] = [];
      const leftReasons: string[] = [];

      const transport: MeetingTransport = Object.assign(emitter, {
        audioInStream,
        audioOutSink: {
          writeFrame: () => undefined,
          flush: () => undefined,
        },
        join: async () => {
          onJoin(emitter, audioInStream);
        },
        leave: async (reason?: string) => {
          leftReasons.push(reason ?? '');
        },
        mute: async () => undefined,
        unmute: async () => undefined,
        isMuted: () => true,
        sendChat: async (msg: string) => {
          sentChats.push(msg);
        },
        getParticipants: async () => [
          { name: 'Kunal AI', email: 'kunal.ai@company.com', isSpeaking: false, isSelf: true },
          { name: 'Test Host', email: 'host@company.com', isSpeaking: false, isSelf: false },
        ],
        getActiveSpeaker: async () => null,
      });

      return { transport, sentChats, leftReasons };
    };

    // 1. Admitted call
    const admittedCase = makeTransport((emitter, audio) => {
      emitter.emit('admitted');
      audio.write(Buffer.alloc(640));
    });
    const admittedReport = await runDryRunMeetCheck({
      meetUrl: 'https://meet.google.com/dry-run-test',
      leaveAfterMs: 10,
      sendTestChat: true,
      transport: admittedCase.transport,
    });
    expect(admittedReport.ok).toBe(true);
    expect(admittedReport.joined).toBe(true);
    expect(admittedReport.admitted).toBe(true);
    expect(admittedReport.chatPosted).toBe(true);
    expect(admittedReport.audioInBytes).toBe(640);
    expect(admittedReport.participantsCount).toBe(2);
    expect(admittedCase.sentChats).toHaveLength(1);
    expect(admittedCase.leftReasons).toEqual(['dry_run_complete']);

    // 2. Reached lobby waiting room ("Ask to join") -> ok: true
    const lobbyCase = makeTransport((emitter) => {
      emitter.emit('lobby_waiting');
    });
    const lobbyReport = await runDryRunMeetCheck({
      meetUrl: 'https://meet.google.com/dry-run-lobby',
      leaveAfterMs: 10,
      transport: lobbyCase.transport,
    });
    expect(lobbyReport.ok).toBe(true);
    expect(lobbyReport.joined).toBe(true);
    expect(lobbyReport.admitted).toBe(false);
    expect(lobbyReport.lobbyWaiting).toBe(true);
    expect(lobbyReport.lobbyDenied).toBe(false);
    expect(lobbyReport.error).toBeUndefined();

    // 3. Denied in lobby during stay wait -> exits early with ok: false and error
    const deniedCase = makeTransport((emitter) => {
      emitter.emit('lobby_waiting');
      setTimeout(() => emitter.emit('lobby_denied', 'Host denied request'), 20);
    });
    const started = Date.now();
    const deniedReport = await runDryRunMeetCheck({
      meetUrl: 'https://meet.google.com/dry-run-denied',
      leaveAfterMs: 5_000,
      transport: deniedCase.transport,
    });
    expect(deniedReport.ok).toBe(false);
    expect(deniedReport.lobbyDenied).toBe(true);
    expect(deniedReport.error).toBe('Host denied request');
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

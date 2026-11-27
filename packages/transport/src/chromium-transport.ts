import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { createLogger, PikapiError, type Logger } from '@pikapi/core';
import { chromium } from 'playwright-core';
import {
  MEET_SELECTORS,
  chunkChatMessage,
  detectMicMutedFromAttributes,
  normalizeChatTextForCompare,
  resolveFirstMatchingSelector,
  sanitizeChatMessageText,
  sanitizeChatSenderName,
  type LocatorLike,
  type PageLike,
} from './meet-selectors.js';
import { PulseAudioBridge } from './pulseaudio.js';
import type {
  AudioPlaybackSink,
  JoinMeetingOptions,
  MeetChatMessage,
  MeetingParticipant,
  MeetingTransport,
  MeetingTransportEventMap,
} from './types.js';

export const AUDIO_ONLY_CHROMIUM_FLAGS: readonly string[] = [
  '--use-fake-ui-for-media-stream',
  '--disable-gpu',
  '--disable-gpu-compositing',
  '--disable-webgl',
  '--disable-3d-apis',
  '--disable-accelerated-2d-canvas',
  '--disable-software-rasterizer',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-blink-features=AutomationControlled',
  '--js-flags=--max-old-space-size=256',
  '--autoplay-policy=no-user-gesture-required',
];

export const DELEGATE_IGNORE_DEFAULT_ARGS: readonly string[] = [
  '--mute-audio',
  '--enable-automation',
  '--enable-unsafe-swiftshader',
];

export const DEFAULT_DELEGATE_USER_DATA_DIR = '/data/chrome-profile';
export const DEFAULT_JOIN_TIMEOUT_MS = 90_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_CHROMIUM_LAUNCH_TIMEOUT_MS = 120_000;
export const DEFAULT_CONTEXT_CLOSE_TIMEOUT_MS = 15_000;

const XVFB_BINARY_PATH = '/usr/bin/Xvfb';
const EPHEMERAL_XVFB_DISPLAY_MIN = 90;
const EPHEMERAL_XVFB_DISPLAY_MAX = 98; // Keep :99 reserved for noVNC Re-Auth Portal
const FALLBACK_NON_HEADLESS_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const PRE_JOIN_INITIALIZING_PATTERN =
  /getting ready|checking your|system info will be sent|one moment/i;

/**
 * Removes stale Chromium profile lock files (`SingletonLock`, `SingletonSocket`,
 * `SingletonCookie`) left behind by crashed containers or killed Chromium runs.
 * Preserves locks owned by a currently running process on this host.
 */
export function cleanupStaleChromiumProfileLocks(userDataDir: string, logger?: Logger): boolean {
  try {
    const lockPath = path.join(userDataDir, 'SingletonLock');
    if (!fs.existsSync(lockPath)) {
      try {
        fs.lstatSync(lockPath);
      } catch {
        return false;
      }
    }

    let ownerAlive = false;
    try {
      const target = fs.readlinkSync(lockPath);
      const match = /^(.*)-(\d+)$/.exec(target);
      if (match) {
        const lockHost = match[1];
        const lockPid = Number(match[2]);
        if (lockHost === os.hostname() && Number.isInteger(lockPid) && lockPid > 0) {
          try {
            process.kill(lockPid, 0);
            ownerAlive = true;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'EPERM') {
              ownerAlive = true;
            }
          }
        }
      }
    } catch {
      // Not a readable symlink — treat as stale lock
    }

    if (ownerAlive) {
      return false;
    }

    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      fs.rmSync(path.join(userDataDir, name), { force: true });
    }
    logger?.info({ userDataDir }, 'Cleaned stale Chromium Singleton* lock files');
    return true;
  } catch {
    return false;
  }
}

export interface EphemeralXvfbHandle {
  display: string;
  stop: () => Promise<void>;
}

function pickAvailableXvfbDisplay(): number | null {
  for (let num = EPHEMERAL_XVFB_DISPLAY_MIN; num <= EPHEMERAL_XVFB_DISPLAY_MAX; num++) {
    const lockFile = `/tmp/.X${num}-lock`;
    const socketFile = `/tmp/.X11-unix/X${num}`;
    if (!fs.existsSync(lockFile) && !fs.existsSync(socketFile)) {
      return num;
    }
    // Check if the lock belongs to a dead PID
    if (fs.existsSync(lockFile)) {
      try {
        const rawPid = fs.readFileSync(lockFile, 'utf8').trim();
        const pid = Number(rawPid);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            continue; // Still alive
          } catch {
            // Dead Xvfb lock — safe to reclaim
            fs.rmSync(lockFile, { force: true });
            fs.rmSync(socketFile, { force: true });
            return num;
          }
        }
      } catch {
        // Ignore read error and try next display
      }
    }
  }
  return null;
}

async function startEphemeralXvfb(): Promise<EphemeralXvfbHandle | null> {
  if (process.platform !== 'linux' || !fs.existsSync(XVFB_BINARY_PATH)) {
    return null;
  }

  const displayNum = pickAvailableXvfbDisplay();
  if (displayNum === null) {
    return null;
  }
  const display = `:${displayNum}`;
  const lockFile = `/tmp/.X${displayNum}-lock`;
  const socketFile = `/tmp/.X11-unix/X${displayNum}`;

  let child: ChildProcess;
  let spawnFailed = false;
  try {
    child = nodeSpawn(
      XVFB_BINARY_PATH,
      [display, '-screen', '0', '1280x720x24', '-nolisten', 'tcp'],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    child.on('error', () => {
      spawnFailed = true;
    });
  } catch {
    return null;
  }

  const stop = async (): Promise<void> => {
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => {
        let doneFlag = false;
        let timer: NodeJS.Timeout | null = null;
        const finish = () => {
          if (doneFlag) return;
          doneFlag = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          child.off('exit', finish);
          child.off('close', finish);
          resolve();
        };
        child.once('exit', finish);
        child.once('close', finish);
        timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish();
        }, 1_500);
        timer.unref?.();
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
        }
      });
    }
    try {
      fs.rmSync(lockFile, { force: true });
      fs.rmSync(socketFile, { force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (spawnFailed || child.exitCode !== null) {
      await stop();
      return null;
    }
    if (fs.existsSync(socketFile)) {
      return { display, stop };
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  await stop();
  return null;
}

function dedupeFlags(flags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const flag of flags) {
    if (!seen.has(flag)) {
      seen.add(flag);
      out.push(flag);
    }
  }
  return out;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => {
      void promise.catch(() => undefined);
      resolve({ timedOut: true });
    }, Math.max(1, timeoutMs));
    timer.unref?.();
  });

  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function closeContextWithTimeout(
  closeFn: () => Promise<void>,
  pagesFn: () => BrowserPageLike[],
  timeoutMs: number,
  logger?: Logger,
): Promise<void> {
  // Close open pages first so active Meet WebRTC / JS tears down immediately
  // before Browser.close flushes profile cookies to disk.
  let pages: BrowserPageLike[] = [];
  try {
    pages = pagesFn();
  } catch {
    pages = [];
  }

  if (pages.length > 0) {
    const pageCloseTimeoutMs = Math.min(4_000, Math.max(250, Math.floor(timeoutMs / 3)));
    await Promise.all(
      pages.map((p) => {
        if (p.isClosed?.() || typeof p.close !== 'function') {
          return Promise.resolve();
        }
        return withTimeout(p.close().catch(() => undefined), pageCloseTimeoutMs);
      }),
    );
  }

  const res = await withTimeout(closeFn().catch(() => undefined), timeoutMs);
  if (res.timedOut) {
    logger?.warn(
      { timeoutMs },
      'Chromium context.close() timed out after clean close window; proceeding with cleanup',
    );
  }
}

export interface LaunchDelegateBrowserDeps {
  launchPersistentContext?: (
    userDataDir: string,
    options?: Record<string, unknown>,
  ) => Promise<BrowserContextLike>;
  startXvfb?: () => Promise<EphemeralXvfbHandle | null>;
  closeTimeoutMs?: number;
  logger?: Logger;
}

/**
 * Shared Playwright persistent-context launcher for both Google Meet bot joins
 * and the delegate auth canary.
 *
 * Google Meet actively rejects `HeadlessChrome` user-agents and old headless
 * mode during its pre-join anti-bot check ("System info will be sent to confirm
 * you're not a bot"). On Linux where `Xvfb` is installed, this launches real
 * headed Chromium (`headless: false`) on an ephemeral virtual display so Meet
 * sees an authentic `Chrome/...` browser matching the noVNC sign-in session.
 *
 * Strips Playwright's default `--enable-unsafe-swiftshader` and disables
 * WebGL/3D/GPU-compositing while keeping software 2D X11 rendering active so
 * SwiftShader WebGL does not saturate CPU/RAM on low-power hosts.
 */
export async function launchDelegateBrowserContext(
  opts: LaunchPersistentBrowserOptions,
  deps: LaunchDelegateBrowserDeps = {},
): Promise<BrowserContextLike> {
  cleanupStaleChromiumProfileLocks(opts.userDataDir, deps.logger);
  const cleanEnv = Object.fromEntries(
    Object.entries(opts.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const launchPersistent =
    deps.launchPersistentContext ??
    ((dir: string, launchOpts?: Record<string, unknown>) =>
      chromium.launchPersistentContext(
        dir,
        launchOpts,
      ) as unknown as Promise<BrowserContextLike>);
  const startXvfbFn = deps.startXvfb ?? startEphemeralXvfb;
  const closeTimeoutMs = deps.closeTimeoutMs ?? DEFAULT_CONTEXT_CLOSE_TIMEOUT_MS;

  const sharedCookieFlags = [
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-sync',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-blink-features=AutomationControlled',
  ];

  // Disable SwiftShader WebGL & 3D acceleration while preserving X11 2D software painting
  const lightweightRenderFlags = [
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--disable-webgl',
    '--disable-3d-apis',
    '--disable-accelerated-2d-canvas',
  ];

  // Prefer headed Chromium inside an ephemeral Xvfb display when headless was requested on Linux
  const xvfb = opts.headless ? await startXvfbFn() : null;

  try {
    if (xvfb) {
      // On Xvfb, omit --disable-software-rasterizer so X11 2D painting works cleanly without GPU/SwiftShader WebGL
      const headedArgs = dedupeFlags([
        ...opts.args.filter(
          (a) =>
            a !== '--disable-software-rasterizer' &&
            a !== '--headless' &&
            a !== '--headless=new',
        ),
        ...lightweightRenderFlags,
        ...sharedCookieFlags,
      ]);
      const ctx = await launchPersistent(opts.userDataDir, {
        headless: false,
        args: headedArgs,
        env: {
          ...cleanEnv,
          DISPLAY: xvfb.display,
        },
        executablePath: opts.executablePath,
        permissions: ['microphone'],
        ignoreDefaultArgs: [...DELEGATE_IGNORE_DEFAULT_ARGS],
        viewport: { width: 1280, height: 720 },
        timeout: DEFAULT_CHROMIUM_LAUNCH_TIMEOUT_MS,
      });

      const origClose = ctx.close.bind(ctx);
      const origPages = ctx.pages.bind(ctx);
      ctx.close = async () => {
        try {
          await closeContextWithTimeout(origClose, origPages, closeTimeoutMs, deps.logger);
        } finally {
          await xvfb.stop().catch(() => undefined);
        }
      };
      return ctx;
    }

    // Fallback when Xvfb is unavailable (or caller already passed headless: false with DISPLAY)
    const fallbackArgs = dedupeFlags([
      ...(opts.headless ? ['--headless=new'] : []),
      ...opts.args,
      ...lightweightRenderFlags,
      ...sharedCookieFlags,
    ]);
    const ctx = await launchPersistent(opts.userDataDir, {
      headless: opts.headless,
      args: fallbackArgs,
      env: cleanEnv,
      executablePath: opts.executablePath,
      ...(opts.headless ? { userAgent: FALLBACK_NON_HEADLESS_UA } : {}),
      permissions: ['microphone'],
      ignoreDefaultArgs: opts.headless
        ? [...DELEGATE_IGNORE_DEFAULT_ARGS, '--headless']
        : [...DELEGATE_IGNORE_DEFAULT_ARGS],
      viewport: { width: 1280, height: 720 },
      timeout: DEFAULT_CHROMIUM_LAUNCH_TIMEOUT_MS,
    });

    const origClose = ctx.close.bind(ctx);
    const origPages = ctx.pages.bind(ctx);
    ctx.close = async () => {
      await closeContextWithTimeout(origClose, origPages, closeTimeoutMs, deps.logger);
    };
    return ctx;
  } catch (err) {
    if (xvfb) {
      await xvfb.stop().catch(() => undefined);
    }
    throw err;
  }
}

export class DelegateAuthRequiredError extends PikapiError {
  public readonly redirectUrl: string;

  constructor(redirectUrl: string, detail?: string) {
    super(
      'NEEDS_AUTH',
      detail ??
        `Delegate Google session requires re-authentication (redirected to ${redirectUrl})`,
    );
    this.redirectUrl = redirectUrl;
  }
}

export interface BrowserPageLike extends PageLike {
  url(): string;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  addInitScript?(script: string | (() => void)): Promise<void>;
  waitForTimeout?(timeout: number): Promise<void>;
  keyboard?: { press(key: string): Promise<void> };
  evaluate?<R>(fn: (...args: unknown[]) => R, arg?: unknown): Promise<R>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  isClosed?(): boolean;
  close?(): Promise<void>;
}

export interface BrowserContextLike {
  pages(): BrowserPageLike[];
  newPage(): Promise<BrowserPageLike>;
  route?(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (route: { abort(): Promise<void>; continue(): Promise<void>; request(): { resourceType(): string } }) => Promise<void> | void,
  ): Promise<void>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  close(): Promise<void>;
}

export interface LaunchPersistentBrowserOptions {
  userDataDir: string;
  headless: boolean;
  args: string[];
  env: Record<string, string | undefined>;
  executablePath?: string;
}

export type BrowserLauncherFn = (
  options: LaunchPersistentBrowserOptions,
) => Promise<BrowserContextLike>;

export interface SelfHostedChromiumTransportOptions {
  userDataDir?: string;
  delegateEmail?: string;
  displayName?: string;
  headless?: boolean;
  executablePath?: string;
  extraChromiumArgs?: string[];
  pollIntervalMs?: number;
  joinTimeoutMs?: number;
  enableAudioOnlyMode?: boolean;
  blockVideoTracks?: boolean;
  pulseAudio?: PulseAudioBridge;
  browserLauncher?: BrowserLauncherFn;
  logger?: Logger;
}

function defaultBrowserLauncher(opts: LaunchPersistentBrowserOptions): Promise<BrowserContextLike> {
  return launchDelegateBrowserContext(opts);
}

interface DomElementLike {
  textContent: string | null;
  parentElement?: DomElementLike | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): DomElementLike | null;
  querySelectorAll?(selector: string): Iterable<DomElementLike>;
  closest(selector: string): DomElementLike | null;
  cloneNode?(deep?: boolean): DomElementLike;
  remove?(): void;
  getBoundingClientRect?(): { width: number; height: number };
}

interface DomDocumentLike {
  title?: string;
  readyState?: string;
  body?: { innerText?: string | null; textContent?: string | null } | null;
  querySelectorAll(selector: string): Iterable<DomElementLike>;
}

interface PreJoinDiagnostics {
  url: string;
  title: string;
  readyState: string;
  snippet: string;
  visibleButtons: string[];
  evalError?: string;
}

function participantKey(p: MeetingParticipant): string {
  if (p.id && p.id.trim().length > 0) {
    return `id:${p.id.trim().toLowerCase()}`;
  }
  return `${p.isSelf ? 'self' : 'peer'}:${(p.email ?? p.name).trim().toLowerCase()}`;
}

export function isGoogleSignInUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === 'accounts.google.com' ||
      parsed.hostname.endsWith('.accounts.google.com')
    );
  } catch {
    return url.includes('accounts.google.com');
  }
}

export function isUnauthenticatedMeetMarketingUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (
      parsed.hostname === 'workspace.google.com' ||
      parsed.hostname === 'apps.google.com'
    ) {
      return true;
    }
    if (parsed.hostname === 'meet.google.com' && parsed.pathname.startsWith('/about')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function formatDiagnosticsSuffix(diag: PreJoinDiagnostics): string {
  const parts: string[] = [`url=${diag.url}`];
  if (diag.title) {
    parts.push(`title="${diag.title}"`);
  }
  if (diag.readyState && !diag.snippet) {
    parts.push(`readyState=${diag.readyState}`);
  }
  if (diag.visibleButtons.length > 0) {
    parts.push(`buttons=[${diag.visibleButtons.join(', ')}]`);
  }
  if (diag.snippet) {
    parts.push(`page="${diag.snippet}"`);
  }
  if (diag.evalError) {
    parts.push(`evalError="${diag.evalError}"`);
  }
  return parts.join(', ');
}

export class SelfHostedChromiumTransport implements MeetingTransport {
  private readonly emitter = new EventEmitter();
  private readonly userDataDir: string;
  private readonly defaultDelegateEmail?: string;
  private readonly defaultDisplayName?: string;
  private readonly headless: boolean;
  private readonly executablePath?: string;
  private readonly extraChromiumArgs: string[];
  private readonly pollIntervalMs: number;
  private readonly defaultJoinTimeoutMs: number;
  private readonly enableAudioOnlyMode: boolean;
  private readonly blockVideoTracks: boolean;
  private readonly pulseAudio: PulseAudioBridge;
  private readonly browserLauncher: BrowserLauncherFn;
  private readonly logger: Logger;

  private context: BrowserContextLike | null = null;
  private page: BrowserPageLike | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private lobbyPollTimer: NodeJS.Timeout | null = null;

  private _isMuted = true;
  private joined = false;
  private admitted = false;
  private admittedAtMs = 0;
  private leaving = false;
  private currentDelegateEmail?: string;
  private currentDisplayName?: string;
  private knownParticipants = new Map<string, MeetingParticipant>();
  private lastActiveSpeakerKey: string | null = null;
  private pollsWithPeersWithoutSpeaker = 0;
  private speakerDriftWarned = false;
  private nameDriftWarned = false;
  private seenChatIds = new Set<string>();
  private emittedChatCounts = new Map<string, number>();
  private sentChatTexts = new Set<string>();
  private micOpChain: Promise<void> = Promise.resolve();
  private pollInFlight = false;
  private lobbyPollInFlight = false;
  private handlingUnexpectedDisconnect = false;
  private pageCrashed = false;
  private cleanupPromise: Promise<void> | null = null;
  private lifecycleDetachFns: Array<() => void> = [];

  constructor(options: SelfHostedChromiumTransportOptions = {}) {
    this.userDataDir = options.userDataDir ?? DEFAULT_DELEGATE_USER_DATA_DIR;
    this.defaultDelegateEmail = options.delegateEmail;
    this.defaultDisplayName = options.displayName;
    this.headless = options.headless ?? true;
    this.executablePath = options.executablePath;
    this.extraChromiumArgs = options.extraChromiumArgs ?? [];
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.defaultJoinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
    this.enableAudioOnlyMode = options.enableAudioOnlyMode ?? true;
    this.blockVideoTracks = options.blockVideoTracks ?? false;
    this.pulseAudio = options.pulseAudio ?? new PulseAudioBridge({ logger: options.logger });
    this.browserLauncher = options.browserLauncher ?? defaultBrowserLauncher;
    this.logger = options.logger ?? createLogger({ name: 'chromium-transport' });
  }

  public get audioInStream(): Readable {
    return this.pulseAudio.audioInStream;
  }

  public get audioOutSink(): AudioPlaybackSink {
    return this.pulseAudio.audioOutSink;
  }

  public isMuted(): boolean {
    return this._isMuted;
  }

  public on<K extends keyof MeetingTransportEventMap>(
    event: K,
    listener: (...args: MeetingTransportEventMap[K]) => void,
  ): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public once<K extends keyof MeetingTransportEventMap>(
    event: K,
    listener: (...args: MeetingTransportEventMap[K]) => void,
  ): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public off<K extends keyof MeetingTransportEventMap>(
    event: K,
    listener: (...args: MeetingTransportEventMap[K]) => void,
  ): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public async join(options: JoinMeetingOptions): Promise<void> {
    if (this.joined || this.context) {
      throw new PikapiError('TRANSPORT_ALREADY_ACTIVE', 'Transport is already active in a meeting');
    }

    this.leaving = false;
    this.admitted = false;
    this.handlingUnexpectedDisconnect = false;
    this.pageCrashed = false;
    this.cleanupPromise = null;
    this.pollInFlight = false;
    this.lobbyPollInFlight = false;
    this._isMuted = true;
    this.knownParticipants.clear();
    this.lastActiveSpeakerKey = null;
    this.pollsWithPeersWithoutSpeaker = 0;
    this.speakerDriftWarned = false;
    this.nameDriftWarned = false;
    this.seenChatIds.clear();
    this.emittedChatCounts.clear();
    this.sentChatTexts.clear();
    this.currentDelegateEmail = options.delegateEmail ?? this.defaultDelegateEmail;
    this.currentDisplayName = options.displayName ?? this.defaultDisplayName;

    const userDataDir = options.userDataDir ?? this.userDataDir;
    const headless = options.headless ?? this.headless;
    const joinTimeoutMs = options.joinTimeoutMs ?? this.defaultJoinTimeoutMs;
    const enableAudioOnly = options.enableAudioOnlyMode ?? this.enableAudioOnlyMode;

    try {
      await this.pulseAudio.start();

      const args = [...AUDIO_ONLY_CHROMIUM_FLAGS, ...this.extraChromiumArgs];
      const env = {
        ...process.env,
        ...this.pulseAudio.getChromiumEnv(),
      };

      this.context = await this.browserLauncher({
        userDataDir,
        headless,
        args,
        env,
        executablePath: this.executablePath,
      });

      if (this.leaving) {
        throw new PikapiError('TRANSPORT_ABORTED', 'Transport left during browser launch');
      }

      const existingPages = this.context.pages();
      this.page = existingPages[0] ?? (await this.context.newPage());
      this.attachBrowserLifecycleListeners(this.context, this.page);

      // Note: never monkey-patch RTCPeerConnection.prototype.addTransceiver — Google Meet
      // aborts joining with "Sorry, we've encountered a problem with joining this video call".
      if (this.blockVideoTracks && typeof this.page.addInitScript === 'function') {
        await this.page.addInitScript(() => {
          const nav = globalThis.navigator as
            | {
                mediaDevices?: {
                  getUserMedia?: (constraints?: Record<string, unknown>) => Promise<unknown>;
                };
              }
            | undefined;
          if (nav?.mediaDevices?.getUserMedia) {
            const origGetUserMedia = nav.mediaDevices.getUserMedia.bind(nav.mediaDevices);
            nav.mediaDevices.getUserMedia = (constraints?: Record<string, unknown>) => {
              if (constraints && constraints.audio) {
                return origGetUserMedia({ ...constraints, video: false });
              }
              return origGetUserMedia(constraints);
            };
          }
        });
      }

      this.logger.info({ meetUrl: options.meetUrl }, 'Navigating Chromium to Google Meet');
      await this.page.goto(options.meetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: joinTimeoutMs,
      });

      const currentUrl = this.page.url();
      if (isGoogleSignInUrl(currentUrl) || isUnauthenticatedMeetMarketingUrl(currentUrl)) {
        throw new DelegateAuthRequiredError(currentUrl);
      }

      const preJoinState = await this.waitForPreJoinReady(joinTimeoutMs);
      if (preJoinState === 'already_in_call') {
        this.joined = true;
        await this.onAdmitted();
        return;
      }

      await this.preparePreJoin(enableAudioOnly);
      await this.clickJoinButton();

      this.joined = true;
      await this.resolvePostJoinOutcome(joinTimeoutMs);
    } catch (err) {
      await this.cleanupResources();
      throw err;
    }
  }

  public async leave(reason = 'normal_leave'): Promise<void> {
    if (this.leaving) {
      if (this.cleanupPromise) {
        await this.cleanupPromise;
      }
      return;
    }
    this.leaving = true;
    this.stopPolling();

    try {
      if (this.page && !this.page.isClosed?.()) {
        const leaveBtn = await resolveFirstMatchingSelector(
          this.page,
          MEET_SELECTORS.leaveCallButton,
          { logger: this.logger },
        );
        if (leaveBtn?.locator.click) {
          await leaveBtn.locator.click({ timeout: 2000 }).catch(() => undefined);
        }
      }
    } finally {
      await this.cleanupResources();
      this.emitEvent('disconnected', reason);
    }
  }

  private async toggleMicWithVerification(
    locator: LocatorLike,
    desiredMuted: boolean,
  ): Promise<boolean | null> {
    if (this.leaving || !this.page || this.page.isClosed?.()) {
      return null;
    }
    await locator.click?.({ timeout: 2000 });
    let domMutedAfter = await this.readMicMutedState(locator);
    if (domMutedAfter === desiredMuted || domMutedAfter === null) {
      return domMutedAfter;
    }

    await this.sleep(80);
    if (this.leaving || !this.page || this.page.isClosed?.()) {
      return domMutedAfter;
    }
    domMutedAfter = await this.readMicMutedState(locator);
    if (domMutedAfter === desiredMuted) {
      return domMutedAfter;
    }

    await locator.click?.({ timeout: 2000 }).catch(() => undefined);
    await this.sleep(80);
    if (this.leaving || !this.page || this.page.isClosed?.()) {
      return domMutedAfter;
    }
    domMutedAfter = await this.readMicMutedState(locator);
    if (domMutedAfter === desiredMuted) {
      return domMutedAfter;
    }

    if (this.page?.keyboard?.press && !this.leaving && !this.page.isClosed?.()) {
      await this.page.keyboard.press('Control+d').catch(() => undefined);
      await this.sleep(80);
      if (!this.leaving && this.page && !this.page.isClosed?.()) {
        domMutedAfter = await this.readMicMutedState(locator);
      }
    }
    return domMutedAfter;
  }

  private runSerializedMicOp(op: () => Promise<void>): Promise<void> {
    const next = this.micOpChain.then(op, op);
    this.micOpChain = next.catch(() => undefined);
    return next;
  }

  public async mute(): Promise<void> {
    return this.runSerializedMicOp(() => this.muteInternal());
  }

  public async unmute(): Promise<void> {
    return this.runSerializedMicOp(() => this.unmuteInternal());
  }

  private async muteInternal(): Promise<void> {
    if (!this.page || this.page.isClosed?.()) {
      this._isMuted = true;
      return;
    }

    const micBtn = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.inCallMicButton, {
      logger: this.logger,
    });
    if (!micBtn) {
      this._isMuted = true;
      return;
    }

    const domMuted = await this.readMicMutedState(micBtn.locator);
    if (domMuted === true) {
      this._isMuted = true;
      return;
    }

    let domMutedAfter: boolean | null = domMuted;
    if (domMuted === false || !this._isMuted) {
      domMutedAfter = await this.toggleMicWithVerification(micBtn.locator, true);
    }
    this._isMuted = true;
    if (domMutedAfter !== true) {
      this.logger.warn(
        { selector: micBtn.selector, domMutedBefore: domMuted, domMutedAfter },
        'Meet mic DOM state did not confirm muted after retry',
      );
    }
  }

  private async unmuteInternal(): Promise<void> {
    if (!this.page || this.page.isClosed?.()) {
      throw new PikapiError('TRANSPORT_NOT_CONNECTED', 'Cannot unmute when page is closed');
    }

    const micBtn = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.inCallMicButton, {
      logger: this.logger,
    });
    if (!micBtn) {
      throw new PikapiError('MIC_BUTTON_NOT_FOUND', 'In-call microphone button not found');
    }

    const domMuted = await this.readMicMutedState(micBtn.locator);
    if (domMuted === false) {
      this._isMuted = false;
      this.logger.info({ selector: micBtn.selector, domMutedBefore: false }, 'Meet mic already unmuted');
      return;
    }

    let domMutedAfter: boolean | null = domMuted;
    if (domMuted === true || this._isMuted) {
      domMutedAfter = await this.toggleMicWithVerification(micBtn.locator, false);
    }
    if (domMutedAfter === true) {
      this._isMuted = true;
      this.logger.warn(
        { selector: micBtn.selector, domMutedBefore: domMuted, domMutedAfter },
        'Meet mic DOM state remained muted after unmute retry',
      );
      return;
    }
    this._isMuted = false;
    this.logger.info(
      { selector: micBtn.selector, domMutedBefore: domMuted, domMutedAfter },
      'Unmuted Meet microphone',
    );
  }

  public async sendChat(message: string): Promise<void> {
    const chunks = chunkChatMessage(message, 500);
    if (chunks.length === 0) {
      return;
    }
    if (!this.page || this.page.isClosed?.()) {
      throw new PikapiError('TRANSPORT_NOT_CONNECTED', 'Cannot send chat when page is closed');
    }

    let textarea = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.chatTextarea, {
      logger: this.logger,
    });

    if (!textarea) {
      const chatToggle = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.chatToggle, {
        logger: this.logger,
      });
      if (chatToggle?.locator.click) {
        await chatToggle.locator.click({ timeout: 3000 });
        const chatDeadline = Date.now() + 3_000;
        while (!textarea && Date.now() <= chatDeadline && !this.leaving) {
          await this.sleep(150);
          textarea = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.chatTextarea, {
            logger: this.logger,
          });
        }
      }
    }

    if (!textarea) {
      throw new PikapiError('CHAT_INPUT_NOT_FOUND', 'Google Meet chat textarea not found');
    }

    for (const chunk of chunks) {
      const normalizedSent = normalizeChatTextForCompare(chunk);
      if (normalizedSent) {
        this.sentChatTexts.add(normalizedSent);
      }
      await textarea.locator.fill?.(chunk, { timeout: 3000 });

      const sendBtn = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.chatSendButton,
        { logger: this.logger },
      );
      if (sendBtn?.locator.click) {
        await sendBtn.locator.click({ timeout: 2000 });
      } else if (textarea.locator.press) {
        await textarea.locator.press('Enter');
      }
    }
  }

  public async getParticipants(): Promise<MeetingParticipant[]> {
    if (!this.page || this.page.isClosed?.()) {
      return [];
    }

    if (typeof this.page.evaluate === 'function') {
      try {
        const delegateEmail = this.currentDelegateEmail?.toLowerCase() ?? null;
        const displayName = this.currentDisplayName?.toLowerCase() ?? null;
        const rows = await this.page.evaluate(
          (arg: unknown) => {
            const ctx = arg as { delegateEmail: string | null; displayName: string | null };
            const doc = (globalThis as { document?: DomDocumentLike }).document;
            if (!doc) return [];

            const rowEls = Array.from(
              doc.querySelectorAll(
                '[role="list"][aria-label*="Participants" i] [role="listitem"], [role="listitem"][data-participant-id], [data-participant-id]',
              ),
            );
            const anyHasSelfMarker = rowEls.some(
              (el) =>
                /\(You\)/i.test(el.textContent ?? '') ||
                el.getAttribute('data-is-self') === 'true',
            );
            const results: MeetingParticipant[] = [];
            const seen = new Set<string>();

            for (const el of rowEls) {
              const selfNameEl = el.querySelector('[data-self-name]');
              const nameEl =
                selfNameEl ??
                el.querySelector('.zWGUib') ??
                el.querySelector('.XEazBc') ??
                el.querySelector('.notranslate') ??
                el.querySelector('span[jsslot]');
              const attrSelfName = selfNameEl?.getAttribute('data-self-name')?.trim();
              let rawName = (
                attrSelfName ||
                nameEl?.textContent ||
                el.getAttribute('aria-label') ||
                el.textContent ||
                ''
              )
                .replace(/\s*\(You\)\s*$/i, '')
                .replace(
                  /(?:mic_off|more_vert|keep_off|push_pin|visual_effects|videocam_off|present_to_all|back_hand)/g,
                  ' ',
                )
                .replace(/(?:^|(?<=[^a-z]))(?:devices|videocam|mic)(?=$|[^a-z])/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();

              if (rawName.length >= 4 && rawName.length % 2 === 0) {
                const half = rawName.slice(0, rawName.length / 2);
                if (half.toLowerCase() === rawName.slice(rawName.length / 2).toLowerCase()) {
                  rawName = half.trim();
                }
              }

              if (!rawName) continue;

              const emailEl =
                el.querySelector('[data-hovercard-id]') ??
                el.querySelector('[data-email]') ??
                el.querySelector('[title*="@"]');
              const email =
                emailEl?.getAttribute('data-hovercard-id') ??
                emailEl?.getAttribute('data-email') ??
                emailEl?.getAttribute('title') ??
                el.getAttribute('data-email') ??
                undefined;

              const speakingEl = el.querySelector(
                '[data-speaking="true"], [data-is-speaking="true"], [aria-label*="speaking" i], [aria-label*="talking" i], .IisKdb.gjg47c, .IisKdb[class*="speaking" i]',
              );
              let isSpeaking =
                el.getAttribute('data-speaking') === 'true' ||
                el.getAttribute('data-is-speaking') === 'true' ||
                Boolean(speakingEl);

              // Self-healing fallback when Meet changes obfuscated active-speaker CSS classes:
              // check computed blue speaking ring or animated audio-level bars on unmuted tiles.
              if (!isSpeaking) {
                const isTileMuted = Boolean(
                  el.querySelector('[data-is-muted="true"], [aria-label*="muted" i]') ||
                    /\bmic_off\b/i.test(el.textContent ?? ''),
                );
                const getCS = (
                  globalThis as {
                    getComputedStyle?: (node: unknown) => {
                      borderColor?: string;
                      borderWidth?: string;
                      outlineColor?: string;
                      outlineWidth?: string;
                      boxShadow?: string;
                    };
                  }
                ).getComputedStyle;
                if (!isTileMuted && typeof getCS === 'function') {
                  const hasBlueRing = (cssText: string | undefined): boolean => {
                    if (!cssText) return false;
                    const re = /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)/gi;
                    let m: RegExpExecArray | null;
                    while ((m = re.exec(cssText)) !== null) {
                      const r = Number(m[1]);
                      const g = Number(m[2]);
                      const b = Number(m[3]);
                      const a = m[4] !== undefined ? Number(m[4]) : 1;
                      if (Number.isFinite(a) && a >= 0.25 && b >= 180 && b - r >= 45 && g >= 90) {
                        return true;
                      }
                    }
                    return false;
                  };
                  try {
                    const cs = getCS(el);
                    const hasVisibleBorder =
                      Boolean(cs.borderWidth) && !/^0(?:px)?(?:\s+0(?:px)?)*$/.test(cs.borderWidth ?? '');
                    const hasVisibleOutline =
                      Boolean(cs.outlineWidth) && !/^0(?:px)?$/.test(cs.outlineWidth ?? '');
                    if (
                      (hasVisibleBorder && hasBlueRing(cs.borderColor)) ||
                      (hasVisibleOutline && hasBlueRing(cs.outlineColor)) ||
                      (cs.boxShadow && cs.boxShadow !== 'none' && hasBlueRing(cs.boxShadow))
                    ) {
                      isSpeaking = true;
                    }
                  } catch {
                    // Ignore style evaluation errors on detached nodes
                  }
                }
              }

              const hasSelfMarker =
                /\(You\)/i.test(el.textContent ?? '') ||
                el.getAttribute('data-is-self') === 'true';
              const isSelf = anyHasSelfMarker
                ? hasSelfMarker
                : hasSelfMarker ||
                  (ctx.delegateEmail !== null && email?.toLowerCase() === ctx.delegateEmail) ||
                  (ctx.displayName !== null && rawName.toLowerCase() === ctx.displayName);

              const participantId = el.getAttribute('data-participant-id')?.trim() || undefined;
              const key = participantId
                ? `id:${participantId.toLowerCase()}`
                : `${isSelf ? 'self' : 'peer'}:${(email ?? rawName).toLowerCase()}`;
              if (seen.has(key)) continue;
              seen.add(key);

              results.push({
                id: participantId,
                name: rawName,
                ...(email ? { email } : {}),
                isSpeaking,
                isSelf,
              });
            }
            return results;
          },
          { delegateEmail, displayName },
        );

        if (Array.isArray(rows) && rows.length > 0) {
          return rows;
        }
      } catch (err) {
        this.logger.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed evaluate-based participant scrape; falling back to locator scrape',
        );
      }
    }

    return this.scrapeParticipantsFromLocators();
  }

  public async getActiveSpeaker(): Promise<MeetingParticipant | null> {
    const participants = await this.getParticipants();
    return participants.find((p) => p.isSpeaking && !p.isSelf) ?? null;
  }

  private async waitForPreJoinReady(timeoutMs: number): Promise<'ready' | 'already_in_call'> {
    if (!this.page) {
      return 'ready';
    }

    const effectiveTimeoutMs = Math.max(500, timeoutMs);
    let deadline = Date.now() + effectiveTimeoutMs;
    const pollDelay = Math.max(20, Math.min(this.pollIntervalMs, 300));
    let guestNameFilled = false;
    let sawDisabledJoinButton = false;
    let extendedForGettingReady = false;

    while (!this.leaving) {
      if (this.page.isClosed?.() || this.pageCrashed) {
        throw new PikapiError(
          'TRANSPORT_DISCONNECTED',
          'Browser page closed or crashed during Google Meet pre-join',
        );
      }
      const currentUrl = this.page.url();
      if (isGoogleSignInUrl(currentUrl) || isUnauthenticatedMeetMarketingUrl(currentUrl)) {
        throw new DelegateAuthRequiredError(currentUrl);
      }

      // Already inside call (e.g. direct reconnect) — ignore if Meet waiting-room banner is visible
      const leaveBtn = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.leaveCallButton,
        { logger: this.logger },
      );
      if (leaveBtn) {
        const inLobbyBanner = await resolveFirstMatchingSelector(
          this.page,
          MEET_SELECTORS.lobbyWaitingIndicator,
          { logger: this.logger },
        );
        if (!inLobbyBanner) {
          return 'already_in_call';
        }
      }

      // Dismiss blocking pre-join dialogs ("Continue without microphone and camera", "Got it", etc.)
      const dismissBtn = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.preJoinDismissDialog,
        { logger: this.logger },
      );
      if (dismissBtn?.locator.click) {
        this.logger.info(
          { selector: dismissBtn.selector },
          'Dismissing Google Meet pre-join dialog',
        );
        await dismissBtn.locator.click({ timeout: 2000 }).catch(() => undefined);
        await this.sleep(200);
        continue;
      }

      // Explicit sign-in / access restriction notice
      const authNotice = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.preJoinAuthRequired,
        { logger: this.logger },
      );
      if (authNotice) {
        const noticeText = (await authNotice.locator.textContent?.().catch(() => null))?.trim();
        throw new DelegateAuthRequiredError(
          currentUrl,
          noticeText
            ? `Delegate Google session requires sign-in: ${noticeText}`
            : `Delegate Google session requires sign-in to join ${currentUrl}`,
        );
      }

      // Unauthenticated guest join screen ("Enter your name" / "Your name")
      if (!guestNameFilled) {
        const nameInput = await resolveFirstMatchingSelector(
          this.page,
          MEET_SELECTORS.preJoinGuestNameInput,
          { logger: this.logger },
        );
        if (nameInput?.locator.fill) {
          const guestName = this.currentDisplayName?.trim() || 'Pikapi AI Delegate';
          const existingValue =
            typeof nameInput.locator.inputValue === 'function'
              ? await nameInput.locator.inputValue({ timeout: 1000 }).catch(() => '')
              : '';
          if (!existingValue.trim()) {
            this.logger.info(
              { guestName },
              'Filling Google Meet guest display name on pre-join screen',
            );
            await nameInput.locator.fill(guestName, { timeout: 2000 }).catch(() => undefined);
          }
          guestNameFilled = true;
        }
      }

      // Check for an enabled "Join now" or "Ask to join" button
      const joinNow = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.joinNowButton, {
        logger: this.logger,
      });
      if (joinNow) {
        const disabled = await this.isLocatorDisabled(joinNow.locator);
        if (!disabled) {
          return 'ready';
        }
        sawDisabledJoinButton = true;
      }

      const askToJoin = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.askToJoinButton,
        { logger: this.logger },
      );
      if (askToJoin) {
        const disabled = await this.isLocatorDisabled(askToJoin.locator);
        if (!disabled) {
          return 'ready';
        }
        sawDisabledJoinButton = true;
      }

      if (Date.now() > deadline) {
        const probeDiag = await this.collectPreJoinDiagnostics();
        if (
          !extendedForGettingReady &&
          PRE_JOIN_INITIALIZING_PATTERN.test(probeDiag.snippet)
        ) {
          extendedForGettingReady = true;
          const extensionMs = Math.min(30_000, Math.max(250, Math.floor(effectiveTimeoutMs / 2)));
          this.logger.info(
            {
              url: probeDiag.url,
              title: probeDiag.title,
              snippet: probeDiag.snippet,
              extensionMs,
            },
            'Google Meet pre-join still initializing; extending wait deadline',
          );
          deadline = Date.now() + extensionMs;
          await this.sleep(pollDelay);
          continue;
        }

        const signInPrompt = await resolveFirstMatchingSelector(
          this.page,
          MEET_SELECTORS.preJoinSignInPrompt,
          { logger: this.logger },
        );

        this.logger.warn(
          {
            ...probeDiag,
            sawDisabledJoinButton,
            hasSignInPrompt: Boolean(signInPrompt),
          },
          'Google Meet pre-join screen did not become ready before timeout',
        );

        const diagSuffix = formatDiagnosticsSuffix(probeDiag);
        if (
          signInPrompt &&
          !sawDisabledJoinButton &&
          !PRE_JOIN_INITIALIZING_PATTERN.test(probeDiag.snippet)
        ) {
          throw new DelegateAuthRequiredError(
            probeDiag.url,
            `Google Meet requires delegate sign-in via Re-Auth Portal (${diagSuffix})`,
          );
        }

        const reasonDetail = sawDisabledJoinButton
          ? 'Join button stayed disabled on Meet pre-join screen'
          : 'Could not find Join now or Ask to join button on Meet pre-join screen';
        throw new PikapiError('JOIN_BUTTON_NOT_FOUND', `${reasonDetail} (${diagSuffix})`);
      }

      await this.sleep(pollDelay);
    }

    const diag = await this.collectPreJoinDiagnostics();
    throw new PikapiError(
      'JOIN_BUTTON_NOT_FOUND',
      `Meet pre-join aborted while leaving (${formatDiagnosticsSuffix(diag)})`,
    );
  }

  private async isLocatorDisabled(locator: LocatorLike): Promise<boolean> {
    try {
      if (typeof locator.isDisabled === 'function') {
        return await locator.isDisabled();
      }
      if (typeof locator.getAttribute === 'function') {
        const disabledAttr = await locator.getAttribute('disabled', { timeout: 1000 });
        if (disabledAttr !== null) {
          return true;
        }
        const ariaDisabled = await locator.getAttribute('aria-disabled', { timeout: 1000 });
        if (ariaDisabled === 'true') {
          return true;
        }
      }
    } catch {
      // Ignore transient attribute errors during SPA hydration
    }
    return false;
  }

  private async collectPreJoinDiagnostics(): Promise<PreJoinDiagnostics> {
    const url = this.page?.url() ?? '';
    const empty: PreJoinDiagnostics = {
      url,
      title: '',
      readyState: '',
      snippet: '',
      visibleButtons: [],
    };
    if (!this.page) {
      return empty;
    }

    let evalError: string | undefined;

    if (typeof this.page.evaluate === 'function') {
      try {
        const evalPromise = this.page.evaluate(() => {
          const doc = (globalThis as { document?: DomDocumentLike }).document;
          if (!doc) {
            return { title: '', readyState: '', snippet: '', visibleButtons: [] as string[] };
          }

          const rawText = (doc.body?.innerText || doc.body?.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();

          const visibleButtons: string[] = [];
          const seen = new Set<string>();
          const buttonEls = doc.querySelectorAll('button, [role="button"], a[role="button"]');
          for (const el of buttonEls) {
            if (visibleButtons.length >= 12) break;
            if (typeof el.getBoundingClientRect === 'function') {
              const rect = el.getBoundingClientRect();
              if (rect.width === 0 && rect.height === 0) {
                continue;
              }
            }
            const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
            const aria = el.getAttribute('aria-label')?.replace(/\s+/g, ' ').trim() ?? '';
            const label = (text || aria).slice(0, 60);
            if (!label) continue;
            const disabled =
              el.getAttribute('disabled') !== null || el.getAttribute('aria-disabled') === 'true';
            const entry = disabled ? `${label} [disabled]` : label;
            if (seen.has(entry)) continue;
            seen.add(entry);
            visibleButtons.push(entry);
          }

          return {
            title: (doc.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
            readyState: doc.readyState ?? '',
            snippet: rawText.slice(0, 280),
            visibleButtons,
          };
        });

        const res = await withTimeout<unknown>(evalPromise, 5_000);
        if (res.timedOut) {
          evalError = 'evaluate_timeout';
        } else if (typeof res.value === 'string') {
          return {
            ...empty,
            snippet: res.value.replace(/\s+/g, ' ').trim().slice(0, 280),
          };
        } else if (res.value && typeof res.value === 'object' && !Array.isArray(res.value)) {
          const data = res.value as Partial<PreJoinDiagnostics>;
          return {
            url,
            title: typeof data.title === 'string' ? data.title : '',
            readyState: typeof data.readyState === 'string' ? data.readyState : '',
            snippet: typeof data.snippet === 'string' ? data.snippet : '',
            visibleButtons: Array.isArray(data.visibleButtons)
              ? data.visibleButtons.filter((b): b is string => typeof b === 'string')
              : [],
          };
        }
      } catch (err) {
        evalError = err instanceof Error ? err.message : String(err);
      }
    }

    // Fallback: try reading body text via locator if evaluate was unavailable or failed
    let fallbackSnippet = '';
    try {
      const bodyLoc = this.page.locator('body').first();
      const raw =
        (await bodyLoc.innerText?.({ timeout: 2_000 }).catch(() => null)) ??
        (await bodyLoc.textContent?.({ timeout: 2_000 }).catch(() => null)) ??
        '';
      fallbackSnippet = raw.replace(/\s+/g, ' ').trim().slice(0, 280);
    } catch {
      // ignore fallback errors
    }

    return {
      ...empty,
      snippet: fallbackSnippet,
      ...(evalError ? { evalError } : {}),
    };
  }

  private async preparePreJoin(enableAudioOnly: boolean): Promise<void> {
    if (!this.page) return;

    // Ensure microphone is muted in pre-join
    const preMic = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.preJoinMicToggle, {
      logger: this.logger,
    });
    if (preMic) {
      const muted = await this.readMicMutedState(preMic.locator);
      if (muted === false) {
        await preMic.locator.click?.({ timeout: 2000 });
      }
      this._isMuted = true;
    }

    // Ensure camera is turned off in pre-join
    const preCam = await resolveFirstMatchingSelector(
      this.page,
      MEET_SELECTORS.preJoinCameraToggle,
      { logger: this.logger },
    );
    if (preCam) {
      const camMuted = await this.readMicMutedState(preCam.locator);
      const label = (await preCam.locator.getAttribute?.('aria-label'))?.toLowerCase() ?? '';
      if (camMuted === false || label.includes('turn off camera')) {
        await preCam.locator.click?.({ timeout: 2000 });
      }
    }

    // Attempt low-bandwidth / audio-only toggle if requested
    if (enableAudioOnly) {
      try {
        const moreMenu = await resolveFirstMatchingSelector(
          this.page,
          MEET_SELECTORS.moreOptionsMenu,
          { logger: this.logger },
        );
        if (moreMenu?.locator.click) {
          await moreMenu.locator.click({ timeout: 1500 });
          const audioOnly = await resolveFirstMatchingSelector(
            this.page,
            MEET_SELECTORS.audioOnlyOption,
            { logger: this.logger },
          );
          if (audioOnly?.locator.click) {
            await audioOnly.locator.click({ timeout: 1500 });
            this.logger.info('Enabled Google Meet audio-only / low-bandwidth mode');
          } else {
            // Close menu so it doesn't obscure pre-join controls
            await this.page.keyboard?.press('Escape').catch(() => undefined);
          }
        }
      } catch {
        // Non-fatal: Meet UI varies across accounts/regions
      }
    }
  }

  private async clickJoinButton(): Promise<void> {
    if (!this.page) return;

    const joinNow = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.joinNowButton, {
      logger: this.logger,
    });
    if (joinNow?.locator.click && !(await this.isLocatorDisabled(joinNow.locator))) {
      await joinNow.locator.click({ timeout: 5000 });
      return;
    }

    const askToJoin = await resolveFirstMatchingSelector(
      this.page,
      MEET_SELECTORS.askToJoinButton,
      { logger: this.logger },
    );
    if (askToJoin?.locator.click && !(await this.isLocatorDisabled(askToJoin.locator))) {
      await askToJoin.locator.click({ timeout: 5000 });
      return;
    }

    const diag = await this.collectPreJoinDiagnostics();
    this.logger.warn(diag, 'Could not click Join now or Ask to join button on Meet pre-join screen');
    throw new PikapiError(
      'JOIN_BUTTON_NOT_FOUND',
      `Could not find Join now or Ask to join button on Meet pre-join screen (${formatDiagnosticsSuffix(diag)})`,
    );
  }

  private async resolvePostJoinOutcome(timeoutMs: number): Promise<void> {
    if (!this.page) return;

    const deadline = Date.now() + Math.min(timeoutMs, 15_000);
    let emittedLobby = false;

    while (!this.leaving && Date.now() <= deadline) {
      if (this.page.isClosed?.() || this.pageCrashed) {
        throw new PikapiError(
          'TRANSPORT_DISCONNECTED',
          'Browser page closed or crashed after clicking join',
        );
      }
      const currentUrl = this.page.url();
      if (isGoogleSignInUrl(currentUrl) || isUnauthenticatedMeetMarketingUrl(currentUrl)) {
        throw new DelegateAuthRequiredError(currentUrl);
      }

      const denied = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.lobbyDeniedIndicator,
        { logger: this.logger },
      );
      if (denied) {
        this.emitEvent('lobby_denied', 'Host denied request to join meeting');
        throw new PikapiError('LOBBY_DENIED', 'Host denied request to join meeting');
      }

      const ended = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.callEndedIndicator,
        { logger: this.logger },
      );
      if (ended) {
        this.emitEvent('host_ended', 'Meeting ended before admission');
        throw new PikapiError('MEET_CALL_ENDED', 'Google Meet call ended before admission');
      }

      const joinProblem = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.joinProblemIndicator,
        { logger: this.logger },
      );
      if (joinProblem) {
        const diag = await this.collectPreJoinDiagnostics();
        this.logger.warn(diag, 'Google Meet reported a problem joining the call');
        throw new PikapiError(
          'MEET_JOIN_ERROR',
          `Google Meet reported a problem joining the call (${formatDiagnosticsSuffix(diag)})`,
        );
      }

      const lobby = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.lobbyWaitingIndicator,
        { logger: this.logger },
      );
      if (lobby) {
        if (!emittedLobby) {
          emittedLobby = true;
          this.logger.info({ selector: lobby.selector }, 'Entered Google Meet waiting room (lobby)');
          this.emitEvent('lobby_waiting');
          this.startLobbyMonitor();
        }
        return;
      }

      const leaveBtn = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.leaveCallButton,
        { logger: this.logger },
      );
      if (leaveBtn) {
        await this.onAdmitted();
        return;
      }

      await this.sleep(200);
    }

    // If neither in-call nor explicitly lobby text was matched yet, start lobby monitor
    if (!emittedLobby && !this.leaving) {
      this.emitEvent('lobby_waiting');
      this.startLobbyMonitor();
    }
  }

  private startLobbyMonitor(): void {
    if (this.lobbyPollTimer || this.leaving) {
      return;
    }

    this.lobbyPollTimer = setInterval(() => {
      void this.checkLobbyTick();
    }, Math.min(this.pollIntervalMs, 500));
    this.lobbyPollTimer.unref?.();
  }

  private async checkLobbyTick(): Promise<void> {
    if (this.leaving || !this.page || this.admitted || this.lobbyPollInFlight) {
      return;
    }
    if (this.page.isClosed?.()) {
      await this.handleUnexpectedDisconnect('page_closed');
      return;
    }

    this.lobbyPollInFlight = true;
    try {
      const currentUrl = this.page.url();
      if (isGoogleSignInUrl(currentUrl) || isUnauthenticatedMeetMarketingUrl(currentUrl)) {
        this.stopLobbyMonitor();
        this.emitErrorSafely(new DelegateAuthRequiredError(currentUrl));
        this.emitEvent('host_ended', `Redirected to sign-in while waiting in lobby (${currentUrl})`);
        return;
      }

      const denied = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.lobbyDeniedIndicator,
        { logger: this.logger },
      );
      if (denied) {
        this.stopLobbyMonitor();
        this.emitEvent('lobby_denied', 'Host denied request to join meeting');
        return;
      }

      const joinProblem = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.joinProblemIndicator,
        { logger: this.logger },
      );
      if (joinProblem) {
        const diag = await this.collectPreJoinDiagnostics();
        this.logger.warn(diag, 'Google Meet reported a problem while waiting in lobby');
        this.stopLobbyMonitor();
        this.emitEvent(
          'host_ended',
          `Google Meet error while waiting in lobby (${formatDiagnosticsSuffix(diag)})`,
        );
        return;
      }

      const ended = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.callEndedIndicator,
        { logger: this.logger },
      );
      if (ended) {
        const diag = await this.collectPreJoinDiagnostics();
        this.logger.info(diag, 'Google Meet call ended while in lobby');
        this.stopLobbyMonitor();
        this.emitEvent('host_ended', 'Meeting ended while in lobby');
        return;
      }

      // Google Meet renders the "Leave call" button on the waiting-room screen alongside
      // "Please wait until a meeting host brings you into the call" — stay in lobby until
      // the waiting-room banner disappears.
      const stillInLobby = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.lobbyWaitingIndicator,
        { logger: this.logger },
      );
      if (stillInLobby) {
        return;
      }

      const leaveBtn = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.leaveCallButton,
        { logger: this.logger },
      );
      if (leaveBtn) {
        this.stopLobbyMonitor();
        await this.onAdmitted();
      }
    } catch (err) {
      if (this.page?.isClosed?.()) {
        await this.handleUnexpectedDisconnect('page_closed');
        return;
      }
      if (!this.leaving) {
        this.emitErrorSafely(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      this.lobbyPollInFlight = false;
    }
  }

  private async onAdmitted(): Promise<void> {
    if (this.admitted || this.leaving) {
      return;
    }
    this.admitted = true;
    this.admittedAtMs = Date.now();
    await this.mute();
    this.emitEvent('admitted');
    this.startInCallPolling();
  }

  private startInCallPolling(): void {
    if (this.pollTimer || this.leaving) {
      return;
    }

    this.pollTimer = setInterval(() => {
      void this.pollInCallState();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private async pollInCallState(): Promise<void> {
    if (this.leaving || !this.page || this.pollInFlight) {
      return;
    }
    if (this.page.isClosed?.()) {
      await this.handleUnexpectedDisconnect('page_closed');
      return;
    }

    this.pollInFlight = true;
    try {
      const currentUrl = this.page.url();
      if (isGoogleSignInUrl(currentUrl) || isUnauthenticatedMeetMarketingUrl(currentUrl)) {
        this.stopPolling();
        this.emitErrorSafely(new DelegateAuthRequiredError(currentUrl));
        this.emitEvent('host_ended', `Redirected to sign-in during call (${currentUrl})`);
        await this.leave('auth_redirect');
        return;
      }

      const ended = await resolveFirstMatchingSelector(
        this.page,
        MEET_SELECTORS.callEndedIndicator,
        { logger: this.logger },
      );
      if (ended) {
        this.stopPolling();
        this.emitEvent('host_ended', 'Host ended the call');
        await this.leave('host_ended');
        return;
      }

      const participants = await this.getParticipants();
      const nextMap = new Map<string, MeetingParticipant>();
      for (const p of participants) {
        nextMap.set(participantKey(p), p);
      }

      for (const [key, p] of nextMap) {
        if (!this.knownParticipants.has(key)) {
          this.emitEvent('participant_joined', p);
        }
      }

      for (const [key, prev] of this.knownParticipants) {
        if (!nextMap.has(key)) {
          this.emitEvent('participant_left', prev);
        }
      }

      this.knownParticipants = nextMap;

      const remoteCount = participants.filter((p) => !p.isSelf).length;
      const activeSpeaker = participants.find((p) => p.isSpeaking && !p.isSelf) ?? null;
      const activeKey = activeSpeaker ? participantKey(activeSpeaker) : null;
      if (activeSpeaker) {
        this.pollsWithPeersWithoutSpeaker = 0;
      } else if (remoteCount > 0) {
        this.pollsWithPeersWithoutSpeaker += 1;
        if (this.pollsWithPeersWithoutSpeaker === 45 && !this.speakerDriftWarned) {
          this.speakerDriftWarned = true;
          this.logger.warn(
            {
              code: 'MEET_DOM_DRIFT_SUSPECTED',
              remoteParticipantsCount: remoteCount,
              pollsWithoutSpeaker: this.pollsWithPeersWithoutSpeaker,
            },
            'No Google Meet active-speaker DOM signal detected across 45 polls with peers present; Meet DOM selectors may have drifted',
          );
        }
      } else {
        this.pollsWithPeersWithoutSpeaker = 0;
      }
      if (participants.length === 0 && !this.nameDriftWarned && this.admittedAtMs > 0 && Date.now() - this.admittedAtMs > 15_000) {
        this.nameDriftWarned = true;
        this.logger.warn(
          { code: 'MEET_DOM_PARTICIPANT_NAME_DRIFT' },
          'Zero participants scraped >15s after admission; Google Meet participant tile selectors may have drifted',
        );
      }
      if (activeKey !== this.lastActiveSpeakerKey) {
        this.lastActiveSpeakerKey = activeKey;
        this.emitEvent('active_speaker_changed', activeSpeaker);
      }

      await this.pollChatMessages();
    } catch (err) {
      if (this.page?.isClosed?.()) {
        await this.handleUnexpectedDisconnect('page_closed');
        return;
      }
      if (!this.leaving) {
        this.emitErrorSafely(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  private async pollChatMessages(): Promise<void> {
    if (!this.page || typeof this.page.evaluate !== 'function') {
      return;
    }

    const messages = await this.page.evaluate(() => {
      const doc = (globalThis as { document?: DomDocumentLike }).document;
      if (!doc) return [];

      const CHROME_SELECTOR =
        'button, [role="button"], [role="tooltip"], [aria-hidden="true"], svg, .google-material-icons, .material-icons, .material-symbols-outlined, [data-tooltip-id], .MuzmKe, time, .YTbUzc, .poVWob';

      const readCleanText = (node: DomElementLike | null): string => {
        if (!node) return '';
        if (typeof node.cloneNode === 'function') {
          const clone = node.cloneNode(true);
          if (typeof clone.querySelectorAll === 'function') {
            for (const junk of Array.from(clone.querySelectorAll(CHROME_SELECTOR))) {
              junk.remove?.();
            }
          }
          return (clone.textContent ?? '').trim();
        }
        return (node.textContent ?? '').trim();
      };

      // Avoid double-matching nested outer group containers (.GDhqjd) and inner [data-message-id] bubbles
      const idEls = Array.from(doc.querySelectorAll('[data-message-id]')).filter(
        (el) => !el.querySelector('[data-message-id]'),
      );
      const textEls = Array.from(doc.querySelectorAll('[data-message-text]')).filter(
        (el) => !el.closest('[data-message-id]') || el.getAttribute('data-message-id') !== null,
      );

      let candidates: DomElementLike[] = [];
      if (idEls.length > 0) {
        const seenNodes = new Set<DomElementLike>(idEls);
        candidates = [...idEls];
        for (const t of textEls) {
          if (!seenNodes.has(t)) {
            candidates.push(t);
          }
        }
      } else if (textEls.length > 0) {
        candidates = textEls;
      } else {
        candidates = Array.from(doc.querySelectorAll('.GDhqjd')).filter(
          (el) => !el.querySelector('.GDhqjd'),
        );
      }

      const parsed: Array<{ id?: string; senderName: string; text: string }> = [];
      for (const el of candidates) {
        const attrText = el.getAttribute('data-message-text');
        const bodyEl =
          el.querySelector('[data-message-text]') ??
          el.querySelector('.oIy2qc') ??
          el;
        const rawText =
          attrText !== null && attrText.trim().length > 0
            ? attrText
            : readCleanText(bodyEl);
        const text = rawText
          .replace(/Hover over a message to pin it[\s\S]*$/i, '')
          .replace(/(?:keep_off|push_pin|keep(?:\s*keep)*)\s*(?:Pin|Unpin)\s+message[\s\S]*$/i, '')
          .trim();
        if (!text) continue;

        const isNumericOrTimestamp = (val: string): boolean => {
          const trimmed = val.replace(/\s+/g, ' ').trim();
          if (!trimmed) return true;
          return /^[\d\s:.,/-]+(?:\s*(?:AM|PM))?$/i.test(trimmed);
        };

        const readHeaderCandidate = (node: DomElementLike | null): string => {
          if (!node) return '';
          let raw = '';
          if (typeof node.cloneNode === 'function') {
            const clone = node.cloneNode(true);
            if (typeof clone.querySelectorAll === 'function') {
              for (const junk of Array.from(
                clone.querySelectorAll(
                  'time, .MuzmKe, button, [role="button"], [role="tooltip"], [aria-hidden="true"], svg',
                ),
              )) {
                junk.remove?.();
              }
            }
            raw = (clone.textContent ?? '').trim();
          } else {
            raw = (node.textContent ?? '').trim();
          }
          return isNumericOrTimestamp(raw) ? '' : raw;
        };

        let senderName =
          el.getAttribute('data-sender-name') ??
          el.closest('[data-sender-name]')?.getAttribute('data-sender-name') ??
          '';
        if (isNumericOrTimestamp(senderName)) {
          senderName = '';
        }

        if (!senderName.trim()) {
          const containers: DomElementLike[] = [];
          const seenContainers = new Set<DomElementLike>();
          const pushContainer = (c: DomElementLike | null | undefined) => {
            if (c && !seenContainers.has(c)) {
              seenContainers.add(c);
              containers.push(c);
            }
          };

          pushContainer(el.closest('[data-sender-id]'));
          pushContainer(el.closest('.GDhqjd'));
          let ancestor: DomElementLike | null | undefined = el.parentElement;
          for (let depth = 0; depth < 3 && ancestor; depth++) {
            pushContainer(ancestor);
            ancestor = ancestor.parentElement;
          }
          pushContainer(el);

          for (const container of containers) {
            const attrName = container.getAttribute('data-sender-name') ?? '';
            if (attrName.trim() && !isNumericOrTimestamp(attrName)) {
              senderName = attrName.trim();
              break;
            }
            for (const selector of ['.YTbUzc', '.poVWob', '[data-sender-name]']) {
              const candidate = readHeaderCandidate(container.querySelector(selector));
              if (candidate) {
                senderName = candidate;
                break;
              }
            }
            if (senderName.trim()) {
              break;
            }
          }
        }

        const id = el.getAttribute('data-message-id')?.trim() || undefined;
        parsed.push({ id, senderName: senderName.trim() || 'Participant', text });
      }
      return parsed;
    });

    if (!Array.isArray(messages)) return;

    const pollContentCounts = new Map<string, number>();

    for (const msg of messages) {
      if (!msg || typeof msg.text !== 'string') continue;

      const cleanText = sanitizeChatMessageText(msg.text);
      if (!cleanText) continue;

      const { name: cleanSender, isYouMarker } = sanitizeChatSenderName(msg.senderName);
      const normText = normalizeChatTextForCompare(cleanText);
      const contentKey = `${cleanSender.toLowerCase()}\0${normText}`;
      const occurrence = (pollContentCounts.get(contentKey) ?? 0) + 1;
      pollContentCounts.set(contentKey, occurrence);

      const cleanId = typeof msg.id === 'string' && msg.id.trim().length > 0 ? msg.id.trim() : undefined;
      if (cleanId) {
        if (this.seenChatIds.has(cleanId)) {
          continue;
        }
        this.seenChatIds.add(cleanId);
        const prevCount = this.emittedChatCounts.get(contentKey) ?? 0;
        if (occurrence > prevCount) {
          this.emittedChatCounts.set(contentKey, occurrence);
        }
      } else {
        const prevCount = this.emittedChatCounts.get(contentKey) ?? 0;
        if (occurrence <= prevCount) {
          continue;
        }
        this.emittedChatCounts.set(contentKey, occurrence);
      }

      let isSelf = isYouMarker || this.sentChatTexts.has(normText);
      if (!isSelf && this.sentChatTexts.size > 0) {
        for (const sent of this.sentChatTexts) {
          const isNearCompleteEcho =
            sent.includes(normText) &&
            normText.length >= Math.max(12, Math.floor(sent.length * 0.85));
          if (sent.length >= 12 && (normText.includes(sent) || isNearCompleteEcho)) {
            isSelf = true;
            break;
          }
        }
      }

      const chatEvent: MeetChatMessage = {
        ...(cleanId ? { id: cleanId } : {}),
        senderName: cleanSender,
        text: cleanText,
        timestampMs: this.admittedAtMs > 0 ? Math.max(0, Date.now() - this.admittedAtMs) : 0,
        isSelf,
      };
      this.emitEvent('chat_message', chatEvent);
    }
  }

  private async scrapeParticipantsFromLocators(): Promise<MeetingParticipant[]> {
    if (!this.page) return [];
    const matched = await resolveFirstMatchingSelector(this.page, MEET_SELECTORS.participantRows, {
      requireVisible: false,
      logger: this.logger,
    });
    if (!matched) return [];

    const rowLocator = this.page.locator(matched.selector);
    const count = await rowLocator.count();
    const participants: MeetingParticipant[] = [];

    for (let i = 0; i < count; i++) {
      const row = rowLocator.nth ? rowLocator.nth(i) : rowLocator.first();
      const rawName = ((await row.textContent?.()) ?? (await row.getAttribute?.('aria-label')) ?? '')
        .replace(/\s*\(You\)\s*$/i, '')
        .trim();
      if (!rawName) continue;

      const email =
        (await row.getAttribute?.('data-email')) ??
        (await row.getAttribute?.('data-hovercard-id')) ??
        undefined;
      const isSpeaking =
        (await row.getAttribute?.('data-speaking')) === 'true' ||
        (await row.getAttribute?.('data-is-speaking')) === 'true';
      const isSelf =
        (await row.getAttribute?.('data-is-self')) === 'true' ||
        (this.currentDelegateEmail !== undefined &&
          email?.toLowerCase() === this.currentDelegateEmail.toLowerCase()) ||
        (this.currentDisplayName !== undefined &&
          rawName.toLowerCase() === this.currentDisplayName.toLowerCase());

      participants.push({
        id: (await row.getAttribute?.('data-participant-id')) ?? undefined,
        name: rawName,
        ...(email ? { email } : {}),
        isSpeaking,
        isSelf,
      });
    }

    return participants;
  }

  private async readMicMutedState(locator: LocatorLike): Promise<boolean | null> {
    const dataIsMuted = (await locator.getAttribute?.('data-is-muted')) ?? null;
    const ariaLabel = (await locator.getAttribute?.('aria-label')) ?? null;
    const ariaPressed = (await locator.getAttribute?.('aria-pressed')) ?? null;
    return detectMicMutedFromAttributes({ dataIsMuted, ariaLabel, ariaPressed });
  }

  private stopLobbyMonitor(): void {
    if (this.lobbyPollTimer) {
      clearInterval(this.lobbyPollTimer);
      this.lobbyPollTimer = null;
    }
  }

  private stopPolling(): void {
    this.stopLobbyMonitor();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private attachBrowserLifecycleListeners(
    context: BrowserContextLike,
    page: BrowserPageLike,
  ): void {
    this.detachBrowserLifecycleListeners();

    const onPageCrash = () => {
      this.pageCrashed = true;
      if (this.joined && !this.leaving) {
        void this.handleUnexpectedDisconnect('page_crashed');
      }
    };
    const onPageClose = () => {
      if (this.joined && !this.leaving) {
        void this.handleUnexpectedDisconnect('page_closed');
      }
    };
    const onContextClose = () => {
      if (this.joined && !this.leaving) {
        void this.handleUnexpectedDisconnect('browser_disconnected');
      }
    };

    if (typeof page.on === 'function') {
      page.on('crash', onPageCrash);
      page.on('close', onPageClose);
      this.lifecycleDetachFns.push(() => {
        page.off?.('crash', onPageCrash);
        page.off?.('close', onPageClose);
      });
    }
    if (typeof context.on === 'function') {
      context.on('close', onContextClose);
      this.lifecycleDetachFns.push(() => {
        context.off?.('close', onContextClose);
      });
    }
  }

  private detachBrowserLifecycleListeners(): void {
    while (this.lifecycleDetachFns.length > 0) {
      const detach = this.lifecycleDetachFns.pop();
      try {
        detach?.();
      } catch {
        // ignore listener detach errors
      }
    }
  }

  private async handleUnexpectedDisconnect(reason: string): Promise<void> {
    if (this.leaving || this.handlingUnexpectedDisconnect) {
      return;
    }
    this.handlingUnexpectedDisconnect = true;
    this.leaving = true;
    this.logger.warn({ reason }, 'Chromium Meet session terminated unexpectedly; cleaning up');
    try {
      await this.cleanupResources();
    } finally {
      this.emitEvent('disconnected', reason);
    }
  }

  private cleanupResources(): Promise<void> {
    if (this.cleanupPromise) {
      return this.cleanupPromise;
    }

    this.cleanupPromise = (async () => {
      this.stopPolling();
      this.detachBrowserLifecycleListeners();
      this.pollInFlight = false;
      this.lobbyPollInFlight = false;
      this.joined = false;
      this.admitted = false;
      this.pageCrashed = false;
      this.knownParticipants.clear();
      this.lastActiveSpeakerKey = null;
      this.seenChatIds.clear();
      this.emittedChatCounts.clear();
      this.sentChatTexts.clear();

      const page = this.page;
      this.page = null;
      if (page && !page.isClosed?.() && typeof page.close === 'function') {
        await withTimeout(page.close().catch(() => undefined), 5_000);
      }

      const ctx = this.context;
      this.context = null;
      if (ctx) {
        const closeRes = await withTimeout(
          ctx.close().catch(() => undefined),
          DEFAULT_CONTEXT_CLOSE_TIMEOUT_MS + 5_000,
        );
        if (closeRes.timedOut) {
          this.logger.warn(
            { timeoutMs: DEFAULT_CONTEXT_CLOSE_TIMEOUT_MS + 5_000 },
            'Timed out waiting for browser context cleanup',
          );
        }
      }

      await this.pulseAudio.stop().catch(() => undefined);
    })().finally(() => {
      this.cleanupPromise = null;
    });

    return this.cleanupPromise;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }

  private emitEvent<K extends keyof MeetingTransportEventMap>(
    event: K,
    ...args: MeetingTransportEventMap[K]
  ): void {
    this.emitter.emit(event, ...args);
  }

  private emitErrorSafely(err: Error): void {
    if (this.emitter.listenerCount('error') > 0) {
      this.emitter.emit('error', err);
    } else {
      this.logger.warn({ err: err.message }, 'SelfHostedChromiumTransport error');
    }
  }
}

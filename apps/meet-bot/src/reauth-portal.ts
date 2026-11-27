import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as nodeFs from 'node:fs';
import * as net from 'node:net';
import { createLogger, PikapiError, type Logger } from '@pikapi/core';
import {
  DEFAULT_DELEGATE_USER_DATA_DIR,
  cleanupStaleChromiumProfileLocks,
  type BrowserContextLike,
  type BrowserLauncherFn,
  type SpawnFn,
  type SpawnedProcessLike,
} from '@pikapi/transport';
import { DELEGATE_REAUTH_REDIS_KEY } from './constants.js';

export const DEFAULT_REAUTH_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_REAUTH_DISPLAY = ':99';
export const DEFAULT_REAUTH_VNC_PORT = 5900;
export const DEFAULT_REAUTH_WS_PORT = 6080;
export const DEFAULT_X11_READY_TIMEOUT_MS = 15_000;
export const DEFAULT_X11VNC_READY_TIMEOUT_MS = 30_000;
export const DEFAULT_WEBSOCKIFY_READY_TIMEOUT_MS = 30_000;
export const DEFAULT_REAUTH_TARGET_URL =
  'https://accounts.google.com/ServiceLogin?continue=https://meet.google.com/';

export interface ReAuthSessionStatus {
  active: boolean;
  url: string | null;
  startedAt: string | null;
  expiresAt: string | null;
  display: string;
  wsPort: number;
  reason?: string;
}

export interface ReAuthRedisLike {
  set(key: string, value: string, pxToken: 'PX', ttlMs: number): Promise<unknown>;
  del?(key: string): Promise<unknown>;
}

export interface ReAuthPortalControllerOptions {
  userDataDir?: string;
  novncPassword?: string;
  executablePath?: string;
  publicBaseUrl?: string;
  novncWebRoot?: string;
  display?: string;
  vncPort?: number;
  wsPort?: number;
  defaultTtlMs?: number;
  stopGracePeriodMs?: number;
  spawnFn?: SpawnFn;
  browserLauncher?: BrowserLauncherFn;
  redis?: ReAuthRedisLike;
  now?: () => Date;
  logger?: Logger;
}

export interface StartReAuthSessionOptions {
  novncPassword?: string;
  ttlMs?: number;
  targetUrl?: string;
  userDataDir?: string;
}

function parseDisplayNumber(display: string): string {
  return display.replace(/^:/, '').split('.')[0] || '99';
}

function cleanupStaleX11Display(display: string): void {
  const num = parseDisplayNumber(display);
  try {
    nodeFs.rmSync(`/tmp/.X${num}-lock`, { force: true });
    nodeFs.rmSync(`/tmp/.X11-unix/X${num}`, { force: true });
  } catch {
    // Best-effort cleanup
  }
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

interface AttachedProcessDiagnostics {
  getLastStderr: () => string;
}

/**
 * Drains stdout & stderr on spawned helper daemons (Xvfb, x11vnc, websockify,
 * direct Chromium) so OS pipe buffers never fill up and deadlock the child,
 * while retaining the last few stderr lines for clear startup diagnostics.
 */
function attachProcessDiagnostics(
  proc: SpawnedProcessLike,
  name: string,
  logger: Logger,
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void,
): AttachedProcessDiagnostics {
  const stderrLines: string[] = [];
  const pushStderr = (chunk: Buffer | string) => {
    const text = chunk.toString('utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      stderrLines.push(line);
      if (stderrLines.length > 12) {
        stderrLines.shift();
      }
    }
  };

  proc.stdout?.on('data', () => {
    // Drain stdout to prevent pipe backpressure stalls
  });
  proc.stderr?.on('data', pushStderr);
  proc.on('error', (err: unknown) => {
    logger.warn(
      { process: name, err: err instanceof Error ? err.message : String(err) },
      'Re-auth portal child process error',
    );
  });
  proc.on('exit', (code: unknown, signal: unknown) => {
    const exitCode = typeof code === 'number' ? code : null;
    const exitSignal = typeof signal === 'string' ? (signal as NodeJS.Signals) : null;
    if (exitCode !== null && exitCode !== 0 && !proc.killed) {
      logger.warn(
        { process: name, exitCode, signal: exitSignal, stderrTail: stderrLines.slice(-4).join(' | ') },
        'Re-auth portal child process exited unexpectedly',
      );
    }
    onUnexpectedExit?.(exitCode, exitSignal);
  });

  return {
    getLastStderr: () => stderrLines.slice(-4).join(' | '),
  };
}

async function waitForX11Socket(
  display: string,
  proc: SpawnedProcessLike,
  diag: AttachedProcessDiagnostics,
  isCancelled: () => boolean,
  timeoutMs = DEFAULT_X11_READY_TIMEOUT_MS,
): Promise<void> {
  const displayNum = parseDisplayNumber(display);
  const socketPath = `/tmp/.X11-unix/X${displayNum}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isCancelled()) {
      return;
    }
    if (proc.exitCode !== null && proc.exitCode !== undefined) {
      const detail = diag.getLastStderr();
      throw new Error(
        `Xvfb exited prematurely (code=${proc.exitCode})${detail ? `: ${detail}` : ''}`,
      );
    }
    if (nodeFs.existsSync(socketPath)) {
      return;
    }
    await sleepUnref(100);
  }
  throw new Error(`Xvfb display ${display} did not become ready within ${timeoutMs}ms`);
}

async function probeTcpConnect(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitForTcpPort(
  host: string,
  port: number,
  name: string,
  proc: SpawnedProcessLike,
  diag: AttachedProcessDiagnostics,
  isCancelled: () => boolean,
  timeoutMs = DEFAULT_WEBSOCKIFY_READY_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isCancelled()) {
      return;
    }
    if (proc.exitCode !== null && proc.exitCode !== undefined) {
      const detail = diag.getLastStderr();
      throw new Error(
        `${name} exited prematurely (code=${proc.exitCode})${detail ? `: ${detail}` : ''}`,
      );
    }
    if (await probeTcpConnect(host, port, 400)) {
      return;
    }
    await sleepUnref(150);
  }
  const detail = diag.getLastStderr();
  throw new Error(
    `${name} did not start listening on ${host}:${port} within ${timeoutMs}ms${detail ? ` (${detail})` : ''}`,
  );
}

/**
 * Spawns Chromium directly on the Xvfb display (without Playwright's CDP
 * automation pipe) for human Google sign-in inside noVNC.
 *
 * Launching Chromium directly avoids:
 *  1) Playwright CDP pipe timeouts with Debian bookworm headed Chromium on Xvfb
 *  2) Google's "This browser or app may not be secure" anti-automation block
 *
 * Uses `--password-store=basic --use-mock-keychain --disable-sync` so saved
 * `.google.com` session cookies in `/data/delegate-profile` are 100% readable
 * by automated Meet-bot runs without triggering DICE browser sync mismatches.
 */
function launchDirectHeadedChromium(options: {
  executablePath: string;
  userDataDir: string;
  display: string;
  targetUrl: string;
  logger: Logger;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}): BrowserContextLike {
  cleanupStaleChromiumProfileLocks(options.userDataDir, options.logger);

  const args = [
    `--user-data-dir=${options.userDataDir}`,
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--disable-webgl',
    '--disable-3d-apis',
    '--disable-accelerated-2d-canvas',
    '--disable-dev-shm-usage',
    '--disable-sync',
    '--password-store=basic',
    '--use-mock-keychain',
    '--window-size=1280,800',
    '--window-position=0,0',
    '--start-maximized',
    options.targetUrl,
  ];

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DISPLAY: options.display,
  };

  const child: ChildProcess = nodeSpawn(options.executablePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });

  attachProcessDiagnostics(child, 'chromium', options.logger, (code, signal) => {
    options.onExit?.(code, signal);
  });

  options.logger.info(
    { pid: child.pid, display: options.display, targetUrl: options.targetUrl },
    'Launched headed Chromium directly inside noVNC re-auth portal',
  );

  const closeBrowser = async (): Promise<void> => {
    if (child.exitCode !== null && child.exitCode !== undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        child.off('exit', done);
        child.off('close', done);
        resolve();
      };
      child.once('exit', done);
      child.once('close', done);
      // Give Chromium up to 12s on SIGTERM to flush SQLite cookies & session storage cleanly on slow disks
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 12_000);
      killTimer.unref?.();

      try {
        child.kill('SIGTERM');
      } catch {
        done();
      }
    });
  };

  return {
    pages: () => [],
    newPage: async () => {
      throw new Error('Direct noVNC Chromium session does not expose Playwright pages');
    },
    close: closeBrowser,
  };
}

export class ReAuthPortalController extends EventEmitter {
  private readonly userDataDir: string;
  private readonly defaultPassword?: string;
  private readonly executablePath?: string;
  private readonly publicBaseUrl: string;
  private readonly novncWebRoot: string;
  private readonly display: string;
  private readonly vncPort: number;
  private readonly wsPort: number;
  private readonly defaultTtlMs: number;
  private readonly stopGracePeriodMs: number;
  private readonly spawnFn: SpawnFn;
  private readonly isCustomSpawn: boolean;
  private readonly browserLauncher?: BrowserLauncherFn;
  private readonly redis?: ReAuthRedisLike;
  private readonly now: () => Date;
  private readonly logger: Logger;

  private active = false;
  private sessionGeneration = 0;
  private startingPromise: Promise<ReAuthSessionStatus> | null = null;
  private startedAt: string | null = null;
  private expiresAt: string | null = null;
  private sessionUrl: string | null = null;
  private lastStopReason: string | undefined;

  private expiryTimer: NodeJS.Timeout | null = null;
  private browserContext: BrowserContextLike | null = null;
  private readonly processes: SpawnedProcessLike[] = [];

  constructor(options: ReAuthPortalControllerOptions = {}) {
    super();
    this.userDataDir = options.userDataDir ?? DEFAULT_DELEGATE_USER_DATA_DIR;
    this.defaultPassword = options.novncPassword;
    this.executablePath = options.executablePath;
    this.publicBaseUrl = options.publicBaseUrl ?? 'http://localhost';
    this.novncWebRoot = options.novncWebRoot ?? '/usr/share/novnc';
    this.display = options.display ?? DEFAULT_REAUTH_DISPLAY;
    this.vncPort = options.vncPort ?? DEFAULT_REAUTH_VNC_PORT;
    this.wsPort = options.wsPort ?? DEFAULT_REAUTH_WS_PORT;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_REAUTH_TTL_MS;
    this.stopGracePeriodMs = options.stopGracePeriodMs ?? 500;
    this.isCustomSpawn = options.spawnFn !== undefined;
    this.spawnFn =
      options.spawnFn ??
      ((cmd, args, opts) => nodeSpawn(cmd, [...args], opts ?? {}));
    this.browserLauncher = options.browserLauncher;
    this.redis = options.redis;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? createLogger({ name: 'reauth-portal' });
  }

  public getStatus(): ReAuthSessionStatus {
    return {
      active: this.active,
      url: this.sessionUrl,
      startedAt: this.startedAt,
      expiresAt: this.expiresAt,
      display: this.display,
      wsPort: this.wsPort,
      ...(this.lastStopReason ? { reason: this.lastStopReason } : {}),
    };
  }

  public async startSession(options: StartReAuthSessionOptions = {}): Promise<ReAuthSessionStatus> {
    const password = options.novncPassword ?? this.defaultPassword;
    if (!password || password.trim().length === 0) {
      throw new PikapiError(
        'NOVNC_PASSWORD_REQUIRED',
        'NOVNC_PASSWORD must be configured before starting a re-auth session',
      );
    }

    if (this.active) {
      return this.getStatus();
    }

    if (this.startingPromise) {
      return this.startingPromise;
    }

    const startOp = this.startSessionInternal(password, options);
    this.startingPromise = startOp;
    try {
      return await startOp;
    } finally {
      if (this.startingPromise === startOp) {
        this.startingPromise = null;
      }
    }
  }

  private async startSessionInternal(
    password: string,
    options: StartReAuthSessionOptions,
  ): Promise<ReAuthSessionStatus> {
    const ttlMs = Math.max(1_000, options.ttlMs ?? this.defaultTtlMs);
    const targetUrl = options.targetUrl ?? DEFAULT_REAUTH_TARGET_URL;
    const userDataDir = options.userDataDir ?? this.userDataDir;
    const generation = ++this.sessionGeneration;
    const isCancelled = () => generation !== this.sessionGeneration;

    try {
      if (!this.isCustomSpawn) {
        cleanupStaleX11Display(this.display);
      }

      const xvfb = this.spawnFn(
        'Xvfb',
        [this.display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'],
        { stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
      );
      this.processes.push(xvfb);
      const xvfbDiag = attachProcessDiagnostics(xvfb, 'Xvfb', this.logger);

      if (!this.isCustomSpawn) {
        await waitForX11Socket(
          this.display,
          xvfb,
          xvfbDiag,
          isCancelled,
          DEFAULT_X11_READY_TIMEOUT_MS,
        );
      }
      if (isCancelled()) {
        await this.cleanupOrphanedProcesses();
        return this.getStatus();
      }

      const x11vnc = this.spawnFn(
        'x11vnc',
        [
          '-display',
          this.display,
          '-rfbport',
          String(this.vncPort),
          '-passwd',
          password,
          '-forever',
          '-shared',
          '-localhost',
          '-noxdamage',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
      );
      this.processes.push(x11vnc);
      const x11vncDiag = attachProcessDiagnostics(x11vnc, 'x11vnc', this.logger);

      if (!this.isCustomSpawn) {
        await waitForTcpPort(
          '127.0.0.1',
          this.vncPort,
          'x11vnc',
          x11vnc,
          x11vncDiag,
          isCancelled,
          DEFAULT_X11VNC_READY_TIMEOUT_MS,
        );
      }
      if (isCancelled()) {
        await this.cleanupOrphanedProcesses();
        return this.getStatus();
      }

      const websockify = this.spawnFn(
        'websockify',
        ['--web', this.novncWebRoot, `0.0.0.0:${this.wsPort}`, `127.0.0.1:${this.vncPort}`],
        { stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
      );
      this.processes.push(websockify);
      const websockifyDiag = attachProcessDiagnostics(websockify, 'websockify', this.logger);

      if (!this.isCustomSpawn) {
        await waitForTcpPort(
          '127.0.0.1',
          this.wsPort,
          'websockify',
          websockify,
          websockifyDiag,
          isCancelled,
          DEFAULT_WEBSOCKIFY_READY_TIMEOUT_MS,
        );
      }
      if (isCancelled()) {
        await this.cleanupOrphanedProcesses();
        return this.getStatus();
      }

      if (this.browserLauncher) {
        const ctx = await this.browserLauncher({
          userDataDir,
          headless: false,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--no-first-run',
            '--disable-gpu',
            '--disable-gpu-compositing',
            '--disable-webgl',
            '--disable-3d-apis',
            '--disable-accelerated-2d-canvas',
            '--disable-dev-shm-usage',
            '--disable-sync',
            '--password-store=basic',
            '--use-mock-keychain',
            '--window-size=1280,800',
            '--window-position=0,0',
          ],
          env: {
            ...process.env,
            DISPLAY: this.display,
          },
          executablePath: this.executablePath,
        });

        if (isCancelled()) {
          await ctx.close().catch(() => undefined);
          await this.cleanupOrphanedProcesses();
          return this.getStatus();
        }
        this.browserContext = ctx;

        const pages = ctx.pages();
        const page = pages[0] ?? (await ctx.newPage());
        if (isCancelled()) {
          await this.cleanupOrphanedProcesses();
          return this.getStatus();
        }
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        if (isCancelled()) {
          await this.cleanupOrphanedProcesses();
          return this.getStatus();
        }
      } else {
        this.browserContext = launchDirectHeadedChromium({
          executablePath: this.executablePath ?? '/usr/bin/chromium',
          userDataDir,
          display: this.display,
          targetUrl,
          logger: this.logger,
          onExit: (code, signal) => {
            if (generation === this.sessionGeneration && this.active) {
              this.logger.info(
                { code, signal },
                'Headed Chromium exited during noVNC re-auth session; stopping portal',
              );
              void this.stopSession(code === 0 ? 'browser_closed' : 'browser_exited');
            }
          },
        });
      }

      if (isCancelled()) {
        await this.cleanupOrphanedProcesses();
        return this.getStatus();
      }

      const started = this.now();
      const expires = new Date(started.getTime() + ttlMs);
      const base = this.publicBaseUrl.replace(/\/$/, '');
      const parsedBase = new URL(base);
      const wsHost = `${parsedBase.protocol}//${parsedBase.hostname}:${this.wsPort}`;

      this.active = true;
      this.startedAt = started.toISOString();
      this.expiresAt = expires.toISOString();
      this.sessionUrl = `${wsHost}/vnc.html?autoconnect=1&resize=scale`;
      this.lastStopReason = undefined;

      if (this.expiryTimer) {
        clearTimeout(this.expiryTimer);
      }
      this.expiryTimer = setTimeout(() => {
        void this.stopSession('ttl_expired');
      }, ttlMs);
      this.expiryTimer.unref?.();

      const status = this.getStatus();
      await this.persistStatus(status, ttlMs);
      this.logger.info(
        { expiresAt: this.expiresAt, wsPort: this.wsPort, vncPort: this.vncPort },
        'Started time-boxed noVNC delegate re-auth portal',
      );
      this.emit('started', status);
      return status;
    } catch (err) {
      if (isCancelled()) {
        await this.cleanupOrphanedProcesses();
        return this.getStatus();
      }
      this.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to start noVNC delegate re-auth portal',
      );
      await this.stopSession('startup_failed');
      throw err;
    }
  }

  public async stopSession(reason = 'manual_stop'): Promise<ReAuthSessionStatus> {
    this.sessionGeneration += 1;
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }

    await this.cleanupOrphanedProcesses();

    this.active = false;
    this.sessionUrl = null;
    this.lastStopReason = reason;

    const status = this.getStatus();
    await this.persistStatus(status, 60_000);
    this.logger.info({ reason }, 'Stopped noVNC delegate re-auth portal');
    this.emit('stopped', status);
    return status;
  }

  private async cleanupOrphanedProcesses(): Promise<void> {
    const ctx = this.browserContext;
    this.browserContext = null;
    if (ctx) {
      await ctx.close().catch(() => undefined);
    }

    const procs = this.processes.splice(0, this.processes.length);
    await Promise.all(procs.map((p) => this.terminateProcess(p)));

    if (!this.isCustomSpawn) {
      cleanupStaleX11Display(this.display);
    }
  }

  private async persistStatus(status: ReAuthSessionStatus, ttlMs: number): Promise<void> {
    if (!this.redis) return;
    try {
      await this.redis.set(
        DELEGATE_REAUTH_REDIS_KEY,
        JSON.stringify(status),
        'PX',
        Math.max(1000, ttlMs),
      );
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to persist re-auth status in Redis',
      );
    }
  }

  private async terminateProcess(proc: SpawnedProcessLike): Promise<void> {
    if (proc.exitCode !== null && proc.exitCode !== undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        proc.off('exit', done);
        proc.off('close', done);
        resolve();
      };

      proc.once('exit', done);
      proc.once('close', done);

      killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, this.stopGracePeriodMs);
      killTimer.unref?.();

      try {
        proc.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }
}

import { createLogger, type Logger } from '@pikapi/core';
import {
  AUDIO_ONLY_CHROMIUM_FLAGS,
  DEFAULT_DELEGATE_USER_DATA_DIR,
  isGoogleSignInUrl,
  isUnauthenticatedMeetMarketingUrl,
  launchDelegateBrowserContext,
  type BrowserContextLike,
  type BrowserLauncherFn,
  type LaunchPersistentBrowserOptions,
} from '@pikapi/transport';
import { DELEGATE_HEALTH_REDIS_KEY } from './constants.js';

export const DEFAULT_AUTH_CANARY_TIMEOUT_MS = 60_000;

/**
 * Matches explicit Google Meet sign-in prompts without falsely matching the
 * signed-in account avatar link (`accounts.google.com/SignOutOptions`).
 */
export const UNAUTHENTICATED_MEET_SIGN_IN_SELECTOR =
  'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/AccountChooser"], a:has-text("Sign in"), button:has-text("Sign in")';

export interface DelegateAuthHealthRecord {
  status: 'valid' | 'expired' | 'unknown';
  delegateEmail: string | null;
  lastCheckedAt: string;
  url?: string;
  redirectUrl?: string;
  reason?: string;
}

export interface AuthCanaryRedisLike {
  set(key: string, value: string): Promise<unknown>;
}

export interface RunDelegateAuthCanaryOptions {
  userDataDir?: string;
  delegateEmail?: string;
  executablePath?: string;
  meetBaseUrl?: string;
  timeoutMs?: number;
  browserLauncher?: BrowserLauncherFn;
  redis?: AuthCanaryRedisLike;
  onAuthExpired?: (record: DelegateAuthHealthRecord) => void | Promise<void>;
  now?: () => Date;
  logger?: Logger;
}

export interface DelegateAuthCanaryResult {
  ok: boolean;
  record: DelegateAuthHealthRecord;
}

function defaultCanaryBrowserLauncher(
  opts: LaunchPersistentBrowserOptions,
): Promise<BrowserContextLike> {
  return launchDelegateBrowserContext(opts);
}

export function isAccountsGoogleRedirect(url: string): boolean {
  return isGoogleSignInUrl(url);
}

export { isUnauthenticatedMeetMarketingUrl };

export async function runDelegateAuthCanary(
  options: RunDelegateAuthCanaryOptions = {},
): Promise<DelegateAuthCanaryResult> {
  const logger = options.logger ?? createLogger({ name: 'delegate-auth-canary' });
  const now = options.now ?? (() => new Date());
  const userDataDir = options.userDataDir ?? DEFAULT_DELEGATE_USER_DATA_DIR;
  const meetBaseUrl = options.meetBaseUrl ?? 'https://meet.google.com';
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_CANARY_TIMEOUT_MS;
  const browserLauncher = options.browserLauncher ?? defaultCanaryBrowserLauncher;

  let context: BrowserContextLike | null = null;
  let record: DelegateAuthHealthRecord;

  try {
    context = await browserLauncher({
      userDataDir,
      headless: true,
      args: [...AUDIO_ONLY_CHROMIUM_FLAGS],
      env: process.env,
      executablePath: options.executablePath,
    });

    const pages = context.pages();
    const page = pages[0] ?? (await context.newPage());

    await page.goto(meetBaseUrl, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });

    // Give Google Meet a brief moment to complete any client-side redirect on slow hosts
    if (typeof page.waitForTimeout === 'function') {
      await page.waitForTimeout(2_500).catch(() => undefined);
    }

    const finalUrl = page.url();
    const checkedAt = now().toISOString();

    if (isAccountsGoogleRedirect(finalUrl)) {
      record = {
        status: 'expired',
        delegateEmail: options.delegateEmail ?? null,
        lastCheckedAt: checkedAt,
        redirectUrl: finalUrl,
        reason: `Redirected to Google Sign-In (${finalUrl})`,
      };
    } else if (isUnauthenticatedMeetMarketingUrl(finalUrl)) {
      record = {
        status: 'expired',
        delegateEmail: options.delegateEmail ?? null,
        lastCheckedAt: checkedAt,
        redirectUrl: finalUrl,
        reason: `Redirected to unauthenticated Meet landing page (${finalUrl})`,
      };
    } else {
      // Check if Google Meet rendered an explicit unauthenticated "Sign in" button/link
      // (avoid matching signed-in account switcher links like accounts.google.com/SignOutOptions).
      const signInCount = await page
        .locator(UNAUTHENTICATED_MEET_SIGN_IN_SELECTOR)
        .count()
        .catch(() => 0);

      if (signInCount > 0) {
        record = {
          status: 'expired',
          delegateEmail: options.delegateEmail ?? null,
          lastCheckedAt: checkedAt,
          url: finalUrl,
          reason: 'Google Meet home rendered unauthenticated Sign-in prompt',
        };
      } else {
        record = {
          status: 'valid',
          delegateEmail: options.delegateEmail ?? null,
          lastCheckedAt: checkedAt,
          url: finalUrl,
        };
      }
    }
  } catch (err) {
    record = {
      status: 'expired',
      delegateEmail: options.delegateEmail ?? null,
      lastCheckedAt: now().toISOString(),
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (context) {
      await context.close().catch(() => undefined);
    }
  }

  if (options.redis) {
    await options.redis.set(DELEGATE_HEALTH_REDIS_KEY, JSON.stringify(record)).catch((err) => {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to persist delegate health record to Redis',
      );
    });
  }

  if (record.status !== 'valid') {
    logger.warn({ record }, 'Delegate Google auth canary failed');
    if (options.onAuthExpired) {
      await Promise.resolve(options.onAuthExpired(record));
    }
  } else {
    logger.info(
      { delegateEmail: record.delegateEmail, url: record.url },
      'Delegate Google auth canary passed',
    );
  }

  return {
    ok: record.status === 'valid',
    record,
  };
}

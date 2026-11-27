import {
  canTransition,
  decryptSecret,
  encryptSecret,
  type Logger,
} from '@pikapi/core';
import type { MeetingRepository, OAuthTokenRepository } from '@pikapi/db';
import { z } from 'zod';
import { GoogleNeedsAuthError, GoogleOAuthError } from './errors.js';

export const GOOGLE_WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/meetings.space.readonly',
] as const;

export type GoogleWorkspaceScope = (typeof GOOGLE_WORKSPACE_SCOPES)[number];

export const GOOGLE_OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_OAUTH_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

export type FetchLike = typeof fetch;

export interface GoogleOAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes?: readonly string[];
  hostedDomain?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  now?: () => Date;
}

export interface BuildAuthUrlOptions {
  loginHint?: string;
  prompt?: 'consent' | 'select_account' | 'none';
  accessType?: 'offline' | 'online';
  includeGrantedScopes?: boolean;
  scopes?: readonly string[];
}

export interface GoogleTokenSet {
  accessToken: string;
  refreshToken: string | undefined;
  expiresIn: number;
  expiresAt: Date;
  scopes: string[];
  tokenType: string;
  idToken: string | undefined;
}

const RawTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().positive(),
  scope: z.string().optional(),
  token_type: z.string().default('Bearer'),
  id_token: z.string().optional(),
});

const RawOAuthErrorSchema = z.object({
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const NEEDS_AUTH_OAUTH_ERRORS = new Set([
  'invalid_grant',
  'unauthorized_client',
  'invalid_token',
  'access_denied',
  'invalid_rapt',
]);

const DEFAULT_OAUTH_TIMEOUT_MS = 15_000;
const DEFAULT_OAUTH_MAX_RETRIES = 2;
const DEFAULT_OAUTH_RETRY_BASE_MS = 200;
const MAX_OAUTH_RETRY_DELAY_MS = 5_000;

function isTransientOAuthStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function safeParseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { raw: text };
  }
}

export function buildAuthorizationUrl(
  config: Pick<GoogleOAuthClientConfig, 'clientId' | 'redirectUri' | 'scopes' | 'hostedDomain'>,
  state: string,
  options: BuildAuthUrlOptions = {},
): string {
  const scopes = options.scopes ?? config.scopes ?? GOOGLE_WORKSPACE_SCOPES;
  const url = new URL(GOOGLE_OAUTH_AUTH_ENDPOINT);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('access_type', options.accessType ?? 'offline');
  url.searchParams.set('prompt', options.prompt ?? 'consent');
  url.searchParams.set('include_granted_scopes', String(options.includeGrantedScopes ?? true));
  url.searchParams.set('state', state);

  if (options.loginHint) {
    url.searchParams.set('login_hint', options.loginHint);
  }
  if (config.hostedDomain) {
    url.searchParams.set('hd', config.hostedDomain);
  }

  return url.toString();
}

export class GoogleOAuthClient {
  private readonly config: GoogleOAuthClientConfig;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly now: () => Date;

  constructor(config: GoogleOAuthClientConfig) {
    this.config = config;
    this.fetchFn = config.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = Math.max(100, config.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS);
    this.maxRetries = Math.max(0, config.maxRetries ?? DEFAULT_OAUTH_MAX_RETRIES);
    this.retryBaseDelayMs = Math.max(0, config.retryBaseDelayMs ?? DEFAULT_OAUTH_RETRY_BASE_MS);
    this.now = config.now ?? (() => new Date());
  }

  isConfigured(): boolean {
    return (
      this.config.clientId.trim().length > 0 &&
      this.config.clientSecret.trim().length > 0 &&
      this.config.redirectUri.trim().length > 0
    );
  }

  buildAuthorizationUrl(state: string, options: BuildAuthUrlOptions = {}): string {
    return buildAuthorizationUrl(this.config, state, options);
  }

  async exchangeCodeForTokens(code: string): Promise<GoogleTokenSet> {
    if (!code.trim()) {
      throw new GoogleOAuthError('Authorization code is required');
    }

    const body = new URLSearchParams({
      code,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      redirect_uri: this.config.redirectUri,
      grant_type: 'authorization_code',
    });

    const { response, payload } = await this.postFormWithRetry(
      GOOGLE_OAUTH_TOKEN_ENDPOINT,
      body.toString(),
    );

    if (!response.ok) {
      const parsedError = RawOAuthErrorSchema.safeParse(payload);
      const oauthError = parsedError.success ? parsedError.data.error : undefined;
      const description = parsedError.success ? parsedError.data.error_description : undefined;
      throw new GoogleOAuthError(
        `Failed to exchange Google OAuth code (${response.status}): ${description ?? oauthError ?? 'unknown_error'}`,
        { status: response.status, oauthError },
      );
    }

    return this.parseTokenPayload(payload);
  }

  async refreshAccessToken(refreshToken: string): Promise<GoogleTokenSet> {
    if (!refreshToken.trim()) {
      throw new GoogleNeedsAuthError('Missing Google refresh token', {
        reason: 'missing_refresh_token',
      });
    }

    const body = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      grant_type: 'refresh_token',
    });

    const { response, payload } = await this.postFormWithRetry(
      GOOGLE_OAUTH_TOKEN_ENDPOINT,
      body.toString(),
    );

    if (!response.ok) {
      const parsedError = RawOAuthErrorSchema.safeParse(payload);
      const oauthError = parsedError.success ? parsedError.data.error : undefined;
      const description = parsedError.success ? parsedError.data.error_description : undefined;

      if (
        response.status === 401 ||
        (oauthError && NEEDS_AUTH_OAUTH_ERRORS.has(oauthError))
      ) {
        throw new GoogleNeedsAuthError(
          `Google OAuth token refresh rejected (${oauthError ?? `http_${response.status}`}): ${description ?? 're-authentication required'}`,
          {
            reason: description ?? oauthError ?? `http_${response.status}`,
            oauthError,
          },
        );
      }

      throw new GoogleOAuthError(
        `Failed to refresh Google OAuth access token (${response.status}): ${description ?? oauthError ?? 'unknown_error'}`,
        { status: response.status, oauthError },
      );
    }

    return this.parseTokenPayload(payload);
  }

  async revokeToken(token: string): Promise<void> {
    if (!token.trim()) {
      return;
    }

    const body = new URLSearchParams({ token });
    const { response, payload } = await this.postFormWithRetry(
      GOOGLE_OAUTH_REVOKE_ENDPOINT,
      body.toString(),
    );

    if (response.ok) {
      return;
    }

    const parsedError = RawOAuthErrorSchema.safeParse(payload);
    const oauthError = parsedError.success ? parsedError.data.error : undefined;

    // Google returns 400 invalid_token when token is already revoked or expired.
    if (response.status === 400 && oauthError === 'invalid_token') {
      return;
    }

    throw new GoogleOAuthError(
      `Failed to revoke Google OAuth token (${response.status}): ${oauthError ?? 'unknown_error'}`,
      { status: response.status, oauthError },
    );
  }

  private async postFormWithRetry(
    url: string,
    body: string,
  ): Promise<{ response: Response; payload: unknown }> {
    let attempt = 0;

    while (true) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
      timer.unref?.();

      try {
        const response = await this.fetchFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
          },
          body,
          signal: controller.signal,
        });
        const payload = await safeParseJson(response);
        clearTimeout(timer);

        if (response.ok || !isTransientOAuthStatus(response.status) || attempt >= this.maxRetries) {
          return { response, payload };
        }

        const backoffMs = Math.min(
          MAX_OAUTH_RETRY_DELAY_MS,
          this.retryBaseDelayMs * Math.pow(2, attempt),
        );
        attempt++;
        await sleep(backoffMs);
      } catch (err) {
        clearTimeout(timer);
        if (attempt >= this.maxRetries) {
          throw new GoogleOAuthError(
            timedOut
              ? `Google OAuth request to ${url} timed out after ${this.timeoutMs}ms`
              : `Google OAuth request to ${url} failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
            { cause: err },
          );
        }
        const backoffMs = Math.min(
          MAX_OAUTH_RETRY_DELAY_MS,
          this.retryBaseDelayMs * Math.pow(2, attempt),
        );
        attempt++;
        await sleep(backoffMs);
      }
    }
  }

  private parseTokenPayload(payload: unknown): GoogleTokenSet {
    const parsed = RawTokenResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new GoogleOAuthError(`Invalid token payload returned by Google OAuth: ${parsed.error.message}`);
    }

    const scopes = parsed.data.scope
      ? parsed.data.scope
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [...(this.config.scopes ?? GOOGLE_WORKSPACE_SCOPES)];

    const expiresAt = new Date(this.now().getTime() + parsed.data.expires_in * 1000);
    return {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token,
      expiresIn: parsed.data.expires_in,
      expiresAt,
      scopes,
      tokenType: parsed.data.token_type,
      idToken: parsed.data.id_token,
    };
  }
}

export interface GoogleTokenStatus {
  connected: boolean;
  provider: string;
  scopes: string[];
  expiresAt: Date | null;
  needsAuth: boolean;
}

export interface GoogleTokenServiceDeps {
  oauthClient: Pick<
    GoogleOAuthClient,
    'buildAuthorizationUrl' | 'exchangeCodeForTokens' | 'refreshAccessToken' | 'revokeToken'
  >;
  tokenRepo: Pick<
    OAuthTokenRepository,
    'findByUserAndProvider' | 'upsert' | 'deleteByUserAndProvider'
  >;
  masterEncryptionKey: string | Buffer;
  meetingRepo?: Pick<MeetingRepository, 'listUpcoming' | 'transitionState'>;
  logger?: Logger;
  refreshBufferMs?: number;
  provider?: string;
  now?: () => Date;
}

const DEFAULT_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export class GoogleTokenService {
  private readonly oauthClient: GoogleTokenServiceDeps['oauthClient'];
  private readonly tokenRepo: GoogleTokenServiceDeps['tokenRepo'];
  private readonly masterEncryptionKey: string | Buffer;
  private readonly meetingRepo: GoogleTokenServiceDeps['meetingRepo'];
  private readonly logger: Logger | undefined;
  private readonly refreshBufferMs: number;
  private readonly provider: string;
  private readonly now: () => Date;
  private readonly inflightRefresh = new Map<string, Promise<string>>();
  private readonly needsAuthUsers = new Set<string>();
  private readonly userGeneration = new Map<string, number>();
  private readonly disconnectingUsers = new Set<string>();

  constructor(deps: GoogleTokenServiceDeps) {
    this.oauthClient = deps.oauthClient;
    this.tokenRepo = deps.tokenRepo;
    this.masterEncryptionKey = deps.masterEncryptionKey;
    this.meetingRepo = deps.meetingRepo;
    this.logger = deps.logger;
    this.refreshBufferMs = Math.max(0, deps.refreshBufferMs ?? DEFAULT_REFRESH_BUFFER_MS);
    this.provider = deps.provider ?? 'google';
    this.now = deps.now ?? (() => new Date());
  }

  private bumpGeneration(userId: string): number {
    const next = (this.userGeneration.get(userId) ?? 0) + 1;
    this.userGeneration.set(userId, next);
    return next;
  }

  async getStatus(userId: string): Promise<GoogleTokenStatus> {
    const row = await this.tokenRepo.findByUserAndProvider(userId, this.provider);
    if (!row) {
      return {
        connected: false,
        provider: this.provider,
        scopes: [],
        expiresAt: null,
        needsAuth: this.needsAuthUsers.has(userId),
      };
    }

    return {
      connected: true,
      provider: this.provider,
      scopes: row.scopes,
      expiresAt: row.expiresAt,
      needsAuth: this.needsAuthUsers.has(userId),
    };
  }

  async storeCodeExchange(userId: string, code: string): Promise<GoogleTokenStatus> {
    const tokens = await this.oauthClient.exchangeCodeForTokens(code);
    const existing = await this.tokenRepo.findByUserAndProvider(userId, this.provider);

    let encryptedRefreshToken: string;
    if (tokens.refreshToken) {
      encryptedRefreshToken = encryptSecret(tokens.refreshToken, this.masterEncryptionKey);
    } else if (existing?.encryptedRefreshToken) {
      encryptedRefreshToken = existing.encryptedRefreshToken;
    } else {
      throw new GoogleOAuthError(
        'Google OAuth did not return a refresh_token and no existing refresh token is stored',
      );
    }

    const encryptedAccessToken = encryptSecret(tokens.accessToken, this.masterEncryptionKey);

    const saved = await this.tokenRepo.upsert({
      userId,
      provider: this.provider,
      encryptedAccessToken,
      encryptedRefreshToken,
      scopes: tokens.scopes,
      expiresAt: tokens.expiresAt,
    });

    this.bumpGeneration(userId);
    this.inflightRefresh.delete(userId);
    this.needsAuthUsers.delete(userId);
    this.logger?.info(
      { userId, provider: this.provider, scopes: saved.scopes, expiresAt: saved.expiresAt.toISOString() },
      'Stored encrypted Google OAuth tokens',
    );

    return {
      connected: true,
      provider: this.provider,
      scopes: saved.scopes,
      expiresAt: saved.expiresAt,
      needsAuth: false,
    };
  }

  async getValidAccessToken(userId: string, options: { forceRefresh?: boolean } = {}): Promise<string> {
    if (this.disconnectingUsers.has(userId)) {
      throw new GoogleNeedsAuthError('Google Workspace account is disconnecting', {
        userId,
        reason: 'disconnected_during_refresh',
      });
    }

    // Join an already-running refresh immediately to prevent concurrent refresh storms
    const inflight = this.inflightRefresh.get(userId);
    if (inflight) {
      return inflight;
    }

    // Capture generation BEFORE awaiting DB so a concurrent disconnect() cannot race past us
    const startGeneration = this.userGeneration.get(userId) ?? 0;

    const row = await this.tokenRepo.findByUserAndProvider(userId, this.provider);
    if (this.disconnectingUsers.has(userId)) {
      throw new GoogleNeedsAuthError('Google Workspace account was disconnected', {
        userId,
        reason: 'disconnected_during_refresh',
      });
    }
    if (!row) {
      this.needsAuthUsers.add(userId);
      throw new GoogleNeedsAuthError('Google Workspace account is not connected', {
        userId,
        reason: 'not_connected',
      });
    }

    const msRemaining = row.expiresAt.getTime() - this.now().getTime();
    const shouldRefresh = options.forceRefresh === true || msRemaining <= this.refreshBufferMs;

    if (!shouldRefresh) {
      try {
        return decryptSecret(row.encryptedAccessToken, this.masterEncryptionKey);
      } catch (err) {
        this.needsAuthUsers.add(userId);
        await this.markUpcomingMeetingsNeedsAuth(userId, 'Stored Google access token could not be decrypted');
        throw new GoogleNeedsAuthError('Stored Google OAuth token could not be decrypted; re-authentication required', {
          userId,
          reason: 'token_decrypt_failed',
          cause: err,
        });
      }
    }

    // Re-check after async DB read in case a concurrent caller started refreshing or disconnect ran
    const existingPromise = this.inflightRefresh.get(userId);
    if (existingPromise) {
      return existingPromise;
    }

    if ((this.userGeneration.get(userId) ?? 0) !== startGeneration) {
      const freshRow = await this.tokenRepo.findByUserAndProvider(userId, this.provider);
      if (!freshRow || this.disconnectingUsers.has(userId)) {
        throw new GoogleNeedsAuthError('Google Workspace account was disconnected during token refresh', {
          userId,
          reason: 'disconnected_during_refresh',
        });
      }
      return decryptSecret(freshRow.encryptedAccessToken, this.masterEncryptionKey);
    }

    const refreshPromise = this.performRefresh(userId, row, startGeneration).finally(() => {
      if (this.inflightRefresh.get(userId) === refreshPromise) {
        this.inflightRefresh.delete(userId);
      }
    });
    this.inflightRefresh.set(userId, refreshPromise);
    return refreshPromise;
  }

  async disconnect(userId: string): Promise<void> {
    this.disconnectingUsers.add(userId);
    this.bumpGeneration(userId);
    this.inflightRefresh.delete(userId);
    try {
      const row = await this.tokenRepo.findByUserAndProvider(userId, this.provider);
      if (row) {
        try {
          const refreshToken = decryptSecret(row.encryptedRefreshToken, this.masterEncryptionKey);
          await this.oauthClient.revokeToken(refreshToken);
        } catch (err) {
          this.logger?.warn(
            { userId, err: err instanceof Error ? err.message : 'Unknown error' },
            'Best-effort Google token revocation failed during disconnect; deleting local credentials anyway',
          );
        }
      }

      await this.tokenRepo.deleteByUserAndProvider(userId, this.provider);
      this.needsAuthUsers.delete(userId);
      this.logger?.info({ userId, provider: this.provider }, 'Disconnected Google Workspace OAuth');
    } finally {
      this.bumpGeneration(userId);
      this.disconnectingUsers.delete(userId);
    }
  }

  private async performRefresh(
    userId: string,
    row: {
      encryptedRefreshToken: string;
      scopes: string[];
    },
    startGeneration: number,
  ): Promise<string> {
    let refreshToken: string;
    try {
      refreshToken = decryptSecret(row.encryptedRefreshToken, this.masterEncryptionKey);
    } catch (err) {
      this.needsAuthUsers.add(userId);
      await this.markUpcomingMeetingsNeedsAuth(userId, 'Stored Google refresh token could not be decrypted');
      throw new GoogleNeedsAuthError('Stored Google refresh token could not be decrypted; re-authentication required', {
        userId,
        reason: 'token_decrypt_failed',
        cause: err,
      });
    }

    try {
      const refreshed = await this.oauthClient.refreshAccessToken(refreshToken);

      // Guard against disconnect() or fresh code exchange occurring while refresh was in flight
      if (this.disconnectingUsers.has(userId)) {
        throw new GoogleNeedsAuthError('Google Workspace account was disconnected during token refresh', {
          userId,
          reason: 'disconnected_during_refresh',
        });
      }
      if ((this.userGeneration.get(userId) ?? 0) !== startGeneration) {
        const currentRow = await this.tokenRepo.findByUserAndProvider(userId, this.provider);
        if (!currentRow) {
          throw new GoogleNeedsAuthError('Google Workspace account was disconnected during token refresh', {
            userId,
            reason: 'disconnected_during_refresh',
          });
        }
        return decryptSecret(currentRow.encryptedAccessToken, this.masterEncryptionKey);
      }

      const encryptedAccessToken = encryptSecret(refreshed.accessToken, this.masterEncryptionKey);
      const encryptedRefreshToken = refreshed.refreshToken
        ? encryptSecret(refreshed.refreshToken, this.masterEncryptionKey)
        : row.encryptedRefreshToken;

      const scopes = refreshed.scopes.length > 0 ? refreshed.scopes : row.scopes;

      await this.tokenRepo.upsert({
        userId,
        provider: this.provider,
        encryptedAccessToken,
        encryptedRefreshToken,
        scopes,
        expiresAt: refreshed.expiresAt,
      });

      this.needsAuthUsers.delete(userId);
      this.logger?.debug(
        { userId, provider: this.provider, expiresAt: refreshed.expiresAt.toISOString() },
        'Refreshed and persisted encrypted Google OAuth access token',
      );
      return refreshed.accessToken;
    } catch (err) {
      if (err instanceof GoogleNeedsAuthError) {
        if (err.reason !== 'disconnected_during_refresh') {
          this.needsAuthUsers.add(userId);
          await this.markUpcomingMeetingsNeedsAuth(userId, err.message);
        }
        throw new GoogleNeedsAuthError(err.message, {
          userId,
          reason: err.reason,
          oauthError: err.oauthError,
          cause: err,
        });
      }
      throw err;
    }
  }

  private async markUpcomingMeetingsNeedsAuth(userId: string, errorMessage: string): Promise<void> {
    if (!this.meetingRepo) {
      return;
    }

    try {
      const upcoming = await this.meetingRepo.listUpcoming(userId, this.now());
      for (const meeting of upcoming) {
        if (!meeting.autoJoin || meeting.skipToday) {
          continue;
        }
        if (!canTransition(meeting.state, 'NEEDS_AUTH')) {
          continue;
        }
        try {
          await this.meetingRepo.transitionState({
            id: meeting.id,
            expectedVersion: meeting.version,
            fromState: meeting.state,
            toState: 'NEEDS_AUTH',
            lastError: errorMessage,
          });
        } catch (transitionErr) {
          this.logger?.warn(
            {
              userId,
              meetingId: meeting.id,
              err: transitionErr instanceof Error ? transitionErr.message : 'Unknown error',
            },
            'Failed to transition meeting to NEEDS_AUTH',
          );
        }
      }
    } catch (listErr) {
      this.logger?.warn(
        {
          userId,
          err: listErr instanceof Error ? listErr.message : 'Unknown error',
        },
        'Failed to list upcoming meetings when marking NEEDS_AUTH',
      );
    }
  }
}

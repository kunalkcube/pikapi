import { randomUUID } from 'node:crypto';
import { createLogger, decryptSecret } from '@pikapi/core';
import type { MeetingRow, OAuthTokenRow } from '@pikapi/db';
import { describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_WORKSPACE_SCOPES,
  GoogleNeedsAuthError,
  GoogleOAuthClient,
  GoogleOAuthError,
  GoogleTokenService,
} from '../src/index.js';

const MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function createInMemoryTokenRepo() {
  const rows = new Map<string, OAuthTokenRow>();
  const key = (userId: string, provider: string) => `${userId}:${provider}`;

  return {
    rows,
    findByUserAndProvider: async (userId: string, provider: string) =>
      rows.get(key(userId, provider)) ?? null,
    upsert: async (input: {
      userId: string;
      provider: string;
      encryptedAccessToken: string;
      encryptedRefreshToken: string;
      scopes: string[];
      expiresAt: Date;
    }): Promise<OAuthTokenRow> => {
      const existing = rows.get(key(input.userId, input.provider));
      const now = new Date();
      const row: OAuthTokenRow = {
        id: existing?.id ?? randomUUID(),
        userId: input.userId,
        provider: input.provider,
        encryptedAccessToken: input.encryptedAccessToken,
        encryptedRefreshToken: input.encryptedRefreshToken,
        scopes: input.scopes,
        expiresAt: input.expiresAt,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      rows.set(key(input.userId, input.provider), row);
      return row;
    },
    deleteByUserAndProvider: async (userId: string, provider: string) => {
      rows.delete(key(userId, provider));
    },
  };
}

describe('GoogleOAuthClient & GoogleTokenService', () => {
  it('builds authorization URL with exact minimal Google Workspace scopes and parameters', () => {
    const client = new GoogleOAuthClient({
      clientId: 'client-123',
      clientSecret: 'secret-456',
      redirectUri: 'http://localhost:4000/api/oauth/google/callback',
      hostedDomain: 'company.com',
    });

    const authUrl = client.buildAuthorizationUrl('state-nonce-xyz', {
      loginHint: 'kunal@company.com',
    });
    const parsed = new URL(authUrl);

    expect(parsed.origin + parsed.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(parsed.searchParams.get('client_id')).toBe('client-123');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'http://localhost:4000/api/oauth/google/callback',
    );
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('access_type')).toBe('offline');
    expect(parsed.searchParams.get('prompt')).toBe('consent');
    expect(parsed.searchParams.get('state')).toBe('state-nonce-xyz');
    expect(parsed.searchParams.get('login_hint')).toBe('kunal@company.com');
    expect(parsed.searchParams.get('hd')).toBe('company.com');

    const scopes = (parsed.searchParams.get('scope') ?? '').split(' ');
    expect(scopes).toEqual([...GOOGLE_WORKSPACE_SCOPES]);
    expect(GOOGLE_WORKSPACE_SCOPES).toEqual([
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/meetings.space.readonly',
    ]);
  });

  it('encrypts tokens with AES-256-GCM, round-trips cleanly, never logs plaintext, and auto-refreshes within 5 minutes', async () => {
    let currentTime = new Date('2026-11-26T10:00:00.000Z');
    const logChunks: string[] = [];
    const logger = createLogger({
      level: 'debug',
      destination: {
        write: (msg: string) => {
          logChunks.push(msg);
        },
      },
    });

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const params = new URLSearchParams(bodyStr);

      if (url.includes('/token') && params.get('grant_type') === 'authorization_code') {
        return new Response(
          JSON.stringify({
            access_token: 'ya29.initial-plaintext-access',
            refresh_token: '1//initial-plaintext-refresh',
            expires_in: 3600,
            scope: GOOGLE_WORKSPACE_SCOPES.join(' '),
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/token') && params.get('grant_type') === 'refresh_token') {
        expect(params.get('refresh_token')).toBe('1//initial-plaintext-refresh');
        return new Response(
          JSON.stringify({
            access_token: 'ya29.refreshed-plaintext-access',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/revoke')) {
        return new Response('', { status: 200 });
      }

      return new Response('unexpected', { status: 500 });
    });

    const oauthClient = new GoogleOAuthClient({
      clientId: 'client-123',
      clientSecret: 'secret-456',
      redirectUri: 'http://localhost:4000/api/oauth/google/callback',
      fetchFn: fetchMock,
      now: () => currentTime,
    });

    const tokenRepo = createInMemoryTokenRepo();
    const tokenService = new GoogleTokenService({
      oauthClient,
      tokenRepo,
      masterEncryptionKey: MASTER_KEY,
      logger,
      now: () => currentTime,
    });

    const userId = randomUUID();
    const status = await tokenService.storeCodeExchange(userId, 'auth-code-1');
    expect(status.connected).toBe(true);
    expect(status.needsAuth).toBe(false);
    expect(status.scopes).toEqual([...GOOGLE_WORKSPACE_SCOPES]);

    // Verify stored row is encrypted (never plaintext)
    const stored = await tokenRepo.findByUserAndProvider(userId, 'google');
    expect(stored).not.toBeNull();
    expect(stored!.encryptedAccessToken).toMatch(/^v1:/);
    expect(stored!.encryptedRefreshToken).toMatch(/^v1:/);
    expect(stored!.encryptedAccessToken).not.toContain('ya29.initial-plaintext-access');
    expect(stored!.encryptedRefreshToken).not.toContain('1//initial-plaintext-refresh');
    expect(decryptSecret(stored!.encryptedAccessToken, MASTER_KEY)).toBe(
      'ya29.initial-plaintext-access',
    );

    // At 10:30 (30m remaining > 5m buffer), returns existing token without refreshing
    currentTime = new Date('2026-11-26T10:30:00.000Z');
    const tokenBeforeExpiry = await tokenService.getValidAccessToken(userId);
    expect(tokenBeforeExpiry).toBe('ya29.initial-plaintext-access');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // At 10:56 (4m remaining <= 5m buffer), auto-refreshes and persists encrypted token
    currentTime = new Date('2026-11-26T10:56:00.000Z');
    const [refreshed1, refreshed2] = await Promise.all([
      tokenService.getValidAccessToken(userId),
      tokenService.getValidAccessToken(userId),
    ]);
    expect(refreshed1).toBe('ya29.refreshed-plaintext-access');
    expect(refreshed2).toBe('ya29.refreshed-plaintext-access');
    // Concurrent refreshes deduplicated to 1 HTTP call
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const updatedStored = await tokenRepo.findByUserAndProvider(userId, 'google');
    expect(decryptSecret(updatedStored!.encryptedAccessToken, MASTER_KEY)).toBe(
      'ya29.refreshed-plaintext-access',
    );
    // Preserved original refresh token since Google didn't rotate it
    expect(decryptSecret(updatedStored!.encryptedRefreshToken, MASTER_KEY)).toBe(
      '1//initial-plaintext-refresh',
    );

    // Disconnect revokes and removes token
    await tokenService.disconnect(userId);
    expect(await tokenRepo.findByUserAndProvider(userId, 'google')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Ensure zero plaintext tokens leaked into logs
    const combinedLogs = logChunks.join('\n');
    expect(combinedLogs).not.toContain('ya29.initial-plaintext-access');
    expect(combinedLogs).not.toContain('ya29.refreshed-plaintext-access');
    expect(combinedLogs).not.toContain('1//initial-plaintext-refresh');
  });

  it('throws GoogleNeedsAuthError and transitions affected upcoming meetings to NEEDS_AUTH on invalid_grant', async () => {
    const currentTime = new Date('2026-11-26T10:58:00.000Z');
    const userId = randomUUID();
    const meetingId = randomUUID();

    const oauthClient = new GoogleOAuthClient({
      clientId: 'client-123',
      clientSecret: 'secret-456',
      redirectUri: 'http://localhost:4000/api/oauth/google/callback',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'Token has been expired or revoked.',
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      now: () => currentTime,
    });

    const tokenRepo = createInMemoryTokenRepo();
    const upcomingMeeting: MeetingRow = {
      id: meetingId,
      userId,
      calendarEventId: 'evt-1',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
      title: 'Daily 11 AM Sync',
      description: null,
      attendeesJson: [],
      scheduledStart: new Date('2026-11-26T11:00:00.000Z'),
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
      createdAt: currentTime,
      updatedAt: currentTime,
    };

    const transitions: Array<{ id: string; toState: string; lastError?: string | null }> = [];
    const meetingRepo = {
      listUpcoming: async () => [upcomingMeeting],
      transitionState: async (input: {
        id: string;
        expectedVersion: number;
        toState: MeetingRow['state'];
        lastError?: string | null;
      }) => {
        transitions.push({ id: input.id, toState: input.toState, lastError: input.lastError });
        upcomingMeeting.state = input.toState;
        upcomingMeeting.version += 1;
        return upcomingMeeting;
      },
    };

    const tokenService = new GoogleTokenService({
      oauthClient,
      tokenRepo,
      masterEncryptionKey: MASTER_KEY,
      meetingRepo,
      now: () => currentTime,
    });

    // Seed an expiring token directly via storeCodeExchange mock or upsert
    const seedClient = new GoogleOAuthClient({
      clientId: 'c',
      clientSecret: 's',
      redirectUri: 'http://localhost/cb',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            access_token: 'expired-access',
            refresh_token: 'revoked-refresh',
            expires_in: 60, // 1m <= 5m buffer -> triggers refresh
          }),
          { status: 200 },
        ),
      now: () => currentTime,
    });
    const seedService = new GoogleTokenService({
      oauthClient: seedClient,
      tokenRepo,
      masterEncryptionKey: MASTER_KEY,
      now: () => currentTime,
    });
    await seedService.storeCodeExchange(userId, 'code');

    await expect(tokenService.getValidAccessToken(userId)).rejects.toBeInstanceOf(
      GoogleNeedsAuthError,
    );

    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      id: meetingId,
      toState: 'NEEDS_AUTH',
    });

    const status = await tokenService.getStatus(userId);
    expect(status.needsAuth).toBe(true);
  });

  it('retries transient OAuth 503 errors, does not retry 400, guards disconnect-during-refresh race, and classifies undecryptable tokens as NEEDS_AUTH', async () => {
    const currentTime = new Date('2026-11-26T10:58:00.000Z');
    let attempts = 0;

    const retryClient = new GoogleOAuthClient({
      clientId: 'c',
      clientSecret: 's',
      redirectUri: 'http://localhost/cb',
      retryBaseDelayMs: 1,
      maxRetries: 2,
      fetchFn: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 });
        }
        return new Response(
          JSON.stringify({
            access_token: 'recovered-access',
            expires_in: 3600,
          }),
          { status: 200 },
        );
      },
      now: () => currentTime,
    });
    const refreshed = await retryClient.refreshAccessToken('valid-refresh');
    expect(attempts).toBe(2);
    expect(refreshed.accessToken).toBe('recovered-access');

    // 400 non-needs-auth error fails immediately without retry
    let badReqAttempts = 0;
    const badReqClient = new GoogleOAuthClient({
      clientId: 'c',
      clientSecret: 's',
      redirectUri: 'http://localhost/cb',
      retryBaseDelayMs: 1,
      maxRetries: 2,
      fetchFn: async () => {
        badReqAttempts++;
        return new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 });
      },
    });
    await expect(badReqClient.refreshAccessToken('r')).rejects.toBeInstanceOf(GoogleOAuthError);
    expect(badReqAttempts).toBe(1);

    // Disconnect while refresh is in-flight must NOT resurrect deleted token row
    const userId = randomUUID();
    const tokenRepo = createInMemoryTokenRepo();
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const raceOAuthClient = {
      buildAuthorizationUrl: () => 'https://example.com',
      exchangeCodeForTokens: async () => ({
        accessToken: 'initial',
        refreshToken: 'refresh-1',
        expiresIn: 60,
        expiresAt: new Date(currentTime.getTime() + 60_000),
        scopes: [...GOOGLE_WORKSPACE_SCOPES],
        tokenType: 'Bearer',
        idToken: undefined,
      }),
      refreshAccessToken: async () => {
        await refreshGate;
        return {
          accessToken: 'stale-refreshed',
          refreshToken: undefined,
          expiresIn: 3600,
          expiresAt: new Date(currentTime.getTime() + 3_600_000),
          scopes: [...GOOGLE_WORKSPACE_SCOPES],
          tokenType: 'Bearer',
          idToken: undefined,
        };
      },
      revokeToken: async () => {},
    };

    const raceService = new GoogleTokenService({
      oauthClient: raceOAuthClient,
      tokenRepo,
      masterEncryptionKey: MASTER_KEY,
      now: () => currentTime,
    });
    await raceService.storeCodeExchange(userId, 'code');

    const inflightPromise = raceService.getValidAccessToken(userId, { forceRefresh: true });
    await raceService.disconnect(userId);
    releaseRefresh();

    await expect(inflightPromise).rejects.toBeInstanceOf(GoogleNeedsAuthError);
    expect(await tokenRepo.findByUserAndProvider(userId, 'google')).toBeNull();

    // Corrupted ciphertext in DB fails cleanly with GoogleNeedsAuthError
    await tokenRepo.upsert({
      userId,
      provider: 'google',
      encryptedAccessToken: 'v1:corrupted:ciphertext',
      encryptedRefreshToken: 'v1:corrupted:refresh',
      scopes: [...GOOGLE_WORKSPACE_SCOPES],
      expiresAt: new Date(currentTime.getTime() + 3_600_000),
    });
    await expect(raceService.getValidAccessToken(userId)).rejects.toBeInstanceOf(
      GoogleNeedsAuthError,
    );
  });
});

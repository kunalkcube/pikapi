import { EntityNotFoundError, OptimisticLockError } from '@pikapi/core';
import { describe, expect, it } from 'vitest';
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  SESSION_COOKIE_NAME,
  buildApp,
} from '../src/index.js';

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
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      cookies[name] = value;
    }
  }
  return cookies;
}

describe('Pikapi API Health, Auth, Rate Limiting, Headers & Error Handling', () => {
  it('GET /health, /api/health, and /healthz return 200 without authentication and include security headers', async () => {
    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      probes: {
        checkDb: async () => ({ ok: true, latencyMs: 2 }),
        checkRedis: async () => ({ ok: true, latencyMs: 1 }),
      },
    });

    for (const url of ['/health', '/api/health']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
      expect(res.headers['permissions-policy']).toContain('camera=()');
      const body = res.json<{
        status: string;
        service: string;
        checks: { db: { ok: boolean; error?: string }; redis: { ok: boolean; error?: string } };
      }>();
      expect(body.status).toBe('ok');
      expect(body.service).toBe('pikapi-api');
      expect(body.checks.db.ok).toBe(true);
      expect(body.checks.redis.ok).toBe(true);
    }

    const resZ = await app.inject({ method: 'GET', url: '/healthz' });
    expect(resZ.statusCode).toBe(200);
    const bodyZ = resZ.json<{ status: string; service: string }>();
    expect(bodyZ.status).toBe('ok');
    expect(bodyZ.service).toBe('pikapi-api');
    await app.close();
  });

  it('GET /metrics enforces loopback restriction or Bearer METRICS_TOKEN and exposes Prometheus format', async () => {
    // 1. Without METRICS_TOKEN: loopback allowed, external IP forbidden
    const loopbackApp = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      probes: {
        checkDb: async () => ({ ok: true, latencyMs: 2 }),
        checkRedis: async () => ({ ok: true, latencyMs: 1 }),
        collectMetrics: async (reg) => {
          reg.setGauge('pikapi_custom_test_gauge', 42);
        },
      },
    });

    // Hit /health once so probe & HTTP counters populate
    await loopbackApp.inject({ method: 'GET', url: '/health' });

    const externalRes = await loopbackApp.inject({
      method: 'GET',
      url: '/metrics',
      remoteAddress: '203.0.113.55',
    });
    expect(externalRes.statusCode).toBe(403);

    const localRes = await loopbackApp.inject({
      method: 'GET',
      url: '/metrics',
      remoteAddress: '127.0.0.1',
    });
    expect(localRes.statusCode).toBe(200);
    expect(localRes.headers['content-type']).toContain('text/plain; version=0.0.4');
    expect(localRes.body).toContain('pikapi_http_requests_total');
    expect(localRes.body).toContain('pikapi_process_uptime_seconds');
    expect(localRes.body).toContain('pikapi_probe_ok{dependency="postgres"} 1');
    expect(localRes.body).toContain('pikapi_custom_test_gauge 42');
    await loopbackApp.close();

    // 2. With METRICS_TOKEN: requires valid Bearer token even from loopback
    const tokenApp = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      probes: {
        metricsToken: 'super-secret-metrics-token-1234',
      },
    });

    const missingTok = await tokenApp.inject({
      method: 'GET',
      url: '/metrics',
      remoteAddress: '127.0.0.1',
    });
    expect(missingTok.statusCode).toBe(401);

    const wrongTok = await tokenApp.inject({
      method: 'GET',
      url: '/metrics',
      remoteAddress: '203.0.113.55',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrongTok.statusCode).toBe(401);

    const validTok = await tokenApp.inject({
      method: 'GET',
      url: '/metrics',
      remoteAddress: '203.0.113.55',
      headers: { authorization: 'Bearer super-secret-metrics-token-1234' },
    });
    expect(validTok.statusCode).toBe(200);
    expect(validTok.body).toContain('pikapi_process_resident_memory_bytes');
    await tokenApp.close();
  });

  it('GET /health and /api/health return 503 degraded without leaking internal error details', async () => {
    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      probes: {
        checkDb: async () => ({
          ok: false,
          latencyMs: 10,
          error: 'password authentication failed for user "pikapi" at 10.0.0.5:5432',
        }),
        checkRedis: async () => ({ ok: true, latencyMs: 1 }),
      },
    });

    for (const url of ['/health', '/api/health']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(503);
      const rawBody = res.body;
      expect(rawBody).not.toContain('password authentication failed');
      expect(rawBody).not.toContain('10.0.0.5');
      const body = res.json<{
        status: string;
        checks: { db: { ok: boolean; error?: string }; redis: { ok: boolean } };
      }>();
      expect(body.status).toBe('degraded');
      expect(body.checks.db.ok).toBe(false);
      expect(body.checks.db.error).toBeUndefined();
      expect(body.checks.redis.ok).toBe(true);
    }

    await app.close();
  });

  it('GET /readyz returns 200 when DB and Redis probes succeed', async () => {
    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      probes: {
        checkDb: async () => ({ ok: true, latencyMs: 2 }),
        checkRedis: async () => ({ ok: true, latencyMs: 1 }),
      },
    });

    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string; checks: { db: { ok: boolean }; redis: { ok: boolean } } }>();
    expect(body.status).toBe('ready');
    expect(body.checks.db.ok).toBe(true);
    expect(body.checks.redis.ok).toBe(true);
    await app.close();
  });

  it('GET /readyz returns 503 with breakdown when any probe fails', async () => {
    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      probes: {
        checkDb: async () => ({ ok: true, latencyMs: 3 }),
        checkRedis: async () => ({ ok: false, latencyMs: 5, error: 'ECONNREFUSED' }),
      },
    });

    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    const body = res.json<{
      status: string;
      checks: { db: { ok: boolean }; redis: { ok: boolean; error?: string } };
    }>();
    expect(body.status).toBe('not_ready');
    expect(body.checks.db.ok).toBe(true);
    expect(body.checks.redis.ok).toBe(false);
    expect(body.checks.redis.error).toBe('ECONNREFUSED');
    await app.close();
  });

  it('rate-limits brute-force login attempts with 429 and Retry-After, and resets on valid login', async () => {
    const app = await buildApp({
      auth: {
        ...TEST_AUTH,
        loginRateLimit: { maxAttempts: 3, windowMs: 60_000 },
      },
      logger: false,
    });

    // 3 failed logins exhaust the allowance
    for (let i = 0; i < 3; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '203.0.113.10',
        payload: { email: TEST_AUTH.ownerEmail, password: 'wrong-password' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
    }

    // 4th attempt is blocked with 429 + Retry-After
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.10',
      payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(blocked.json<{ error: string }>().error).toBe('too_many_requests');

    // A different IP can still log in cleanly, and successful login resets its failed counter
    const failOnce = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.20',
      payload: { email: TEST_AUTH.ownerEmail, password: 'typo' },
    });
    expect(failOnce.statusCode).toBe(401);

    const okLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.20',
      payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
    });
    expect(okLogin.statusCode).toBe(200);

    await app.close();
  });

  it('maps domain errors cleanly and never leaks raw SQL or stack traces on 500s', async () => {
    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      registerPlugins: async (instance) => {
        instance.get('/api/test/sql-boom', async () => {
          throw new Error('ERROR: relation "oauth_tokens" syntax error at position 42');
        });
        instance.get('/api/test/not-found', async () => {
          throw new EntityNotFoundError('Meeting', 'abc');
        });
        instance.get('/api/test/conflict', async () => {
          throw new OptimisticLockError('Meeting', 'abc', 3);
        });
      },
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
    });
    const cookies = parseCookies(loginRes.headers['set-cookie']);
    const authCookies = {
      [SESSION_COOKIE_NAME]: cookies[SESSION_COOKIE_NAME]!,
      [CSRF_COOKIE_NAME]: cookies[CSRF_COOKIE_NAME]!,
    };

    const sqlBoom = await app.inject({
      method: 'GET',
      url: '/api/test/sql-boom',
      cookies: authCookies,
    });
    expect(sqlBoom.statusCode).toBe(500);
    expect(sqlBoom.body).not.toContain('oauth_tokens');
    expect(sqlBoom.body).not.toContain('syntax error');
    expect(sqlBoom.json<{ error: string }>().error).toBe('internal_server_error');

    const notFound = await app.inject({
      method: 'GET',
      url: '/api/test/not-found',
      cookies: authCookies,
    });
    expect(notFound.statusCode).toBe(404);

    const conflict = await app.inject({
      method: 'GET',
      url: '/api/test/conflict',
      cookies: authCookies,
    });
    expect(conflict.statusCode).toBe(409);

    await app.close();
  });

  it('enforces single-owner session auth, blocks path-traversal bypass, and enforces double-submit CSRF protection', async () => {
    const app = await buildApp({
      auth: TEST_AUTH,
      logger: false,
      registerPlugins: async (instance) => {
        instance.get('/api/meetings', async () => ({ items: [] }));
        instance.post('/api/meetings/trigger', async () => ({ triggered: true }));
        instance.post('/api/webhooks/google-calendar', async () => ({ received: true }));
      },
    });

    // Unauthenticated access to protected routes is rejected
    const unauthSession = await app.inject({ method: 'GET', url: '/api/auth/session' });
    expect(unauthSession.statusCode).toBe(401);

    const unauthMeetings = await app.inject({ method: 'GET', url: '/api/meetings' });
    expect(unauthMeetings.statusCode).toBe(401);

    // Path traversal attempting to abuse exempt /api/webhooks/ prefix is rejected
    const traversalAttempt = await app.inject({
      method: 'GET',
      url: '/api/webhooks/../meetings',
    });
    expect(traversalAttempt.statusCode).toBe(401);

    // Webhook callbacks are exempt from session & CSRF
    const webhookRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/google-calendar',
      payload: {},
    });
    expect(webhookRes.statusCode).toBe(200);

    // Invalid password fails login
    const badLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: TEST_AUTH.ownerEmail, password: 'wrong-password' },
    });
    expect(badLogin.statusCode).toBe(401);

    // Valid login sets HTTP-only session cookie + CSRF cookie
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: TEST_AUTH.ownerEmail, password: TEST_AUTH.ownerPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginBody = loginRes.json<{ authenticated: boolean; csrfToken: string }>();
    expect(loginBody.authenticated).toBe(true);
    expect(loginBody.csrfToken).toBeTruthy();

    const cookies = parseCookies(loginRes.headers['set-cookie']);
    const sessionCookie = cookies[SESSION_COOKIE_NAME];
    const csrfCookie = cookies[CSRF_COOKIE_NAME];
    expect(sessionCookie).toBeTruthy();
    expect(csrfCookie).toBe(loginBody.csrfToken);

    // Authenticated GET succeeds without CSRF header
    const sessionRes = await app.inject({
      method: 'GET',
      url: '/api/auth/session',
      cookies: {
        [SESSION_COOKIE_NAME]: sessionCookie!,
        [CSRF_COOKIE_NAME]: csrfCookie!,
      },
    });
    expect(sessionRes.statusCode).toBe(200);
    expect(sessionRes.json<{ user: { email: string } }>().user.email).toBe(TEST_AUTH.ownerEmail);

    // Mutating request without CSRF header is rejected with 403
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/meetings/trigger',
      cookies: {
        [SESSION_COOKIE_NAME]: sessionCookie!,
        [CSRF_COOKIE_NAME]: csrfCookie!,
      },
      payload: {},
    });
    expect(missingCsrf.statusCode).toBe(403);

    // Mutating request with mismatched CSRF header is rejected with 403
    const wrongCsrf = await app.inject({
      method: 'POST',
      url: '/api/meetings/trigger',
      cookies: {
        [SESSION_COOKIE_NAME]: sessionCookie!,
        [CSRF_COOKIE_NAME]: csrfCookie!,
      },
      headers: {
        [CSRF_HEADER_NAME]: 'wrong-csrf-token',
      },
      payload: {},
    });
    expect(wrongCsrf.statusCode).toBe(403);

    // Mutating request with matching CSRF cookie + header succeeds
    const validCsrf = await app.inject({
      method: 'POST',
      url: '/api/meetings/trigger',
      cookies: {
        [SESSION_COOKIE_NAME]: sessionCookie!,
        [CSRF_COOKIE_NAME]: csrfCookie!,
      },
      headers: {
        [CSRF_HEADER_NAME]: csrfCookie!,
      },
      payload: {},
    });
    expect(validCsrf.statusCode).toBe(200);
    expect(validCsrf.json<{ triggered: boolean }>().triggered).toBe(true);

    // Logout requires valid CSRF and clears session
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: {
        [SESSION_COOKIE_NAME]: sessionCookie!,
        [CSRF_COOKIE_NAME]: csrfCookie!,
      },
      headers: {
        [CSRF_HEADER_NAME]: csrfCookie!,
      },
    });
    expect(logoutRes.statusCode).toBe(200);

    await app.close();
  });
});

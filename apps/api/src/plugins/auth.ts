import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { timingSafeStringEqual } from '@pikapi/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

export const SESSION_COOKIE_NAME = 'pikapi_session';
export const CSRF_COOKIE_NAME = 'pikapi_csrf';
export const CSRF_HEADER_NAME = 'x-csrf-token';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const DEFAULT_EXEMPT_EXACT_PATHS = [
  '/health',
  '/api/health',
  '/healthz',
  '/readyz',
  '/metrics',
  '/api/auth/login',
  '/api/oauth/google/callback',
];

const DEFAULT_EXEMPT_PREFIXES = ['/api/webhooks/'];

const MAX_SESSION_TOKEN_LENGTH = 4096;
const HEX_RE = /^[0-9a-fA-F]+$/;

export interface SessionPayload {
  email: string;
  iat: number;
  exp: number;
}

export interface LoginRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface LoginRateLimiter {
  check(key: string): Promise<LoginRateLimitResult> | LoginRateLimitResult;
  recordFailure(key: string): Promise<LoginRateLimitResult> | LoginRateLimitResult;
  reset(key: string): Promise<void> | void;
}

export interface LoginRateLimitOptions {
  maxAttempts?: number;
  windowMs?: number;
}

export class InMemoryLoginRateLimiter implements LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxTrackedKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, { count: number; resetAtMs: number }>();

  constructor(
    options: LoginRateLimitOptions & { maxTrackedKeys?: number; now?: () => number } = {},
  ) {
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 10);
    this.windowMs = Math.max(1_000, options.windowMs ?? 15 * 60_000);
    this.maxTrackedKeys = Math.max(100, options.maxTrackedKeys ?? 10_000);
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(currentMs: number): void {
    for (const [k, entry] of this.buckets.entries()) {
      if (entry.resetAtMs <= currentMs) {
        this.buckets.delete(k);
      }
    }
    if (this.buckets.size > this.maxTrackedKeys) {
      const overflow = this.buckets.size - this.maxTrackedKeys;
      let removed = 0;
      for (const key of this.buckets.keys()) {
        this.buckets.delete(key);
        removed++;
        if (removed >= overflow) break;
      }
    }
  }

  check(key: string): LoginRateLimitResult {
    const currentMs = this.now();
    const entry = this.buckets.get(key);
    if (!entry || entry.resetAtMs <= currentMs) {
      if (entry) {
        this.buckets.delete(key);
      }
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (entry.count >= this.maxAttempts) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAtMs - currentMs) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(key: string): LoginRateLimitResult {
    const currentMs = this.now();
    if (this.buckets.size >= this.maxTrackedKeys) {
      this.pruneExpired(currentMs);
    }
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAtMs <= currentMs) {
      const resetAtMs = currentMs + this.windowMs;
      const next = { count: 1, resetAtMs };
      this.buckets.set(key, next);
      const allowed = next.count < this.maxAttempts;
      return {
        allowed,
        retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(this.windowMs / 1000)),
      };
    }
    existing.count += 1;
    const allowed = existing.count < this.maxAttempts;
    return {
      allowed,
      retryAfterSeconds: allowed
        ? 0
        : Math.max(1, Math.ceil((existing.resetAtMs - currentMs) / 1000)),
    };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }
}

export interface AuthConfig {
  ownerEmail: string;
  ownerPassword?: string;
  ownerPasswordHash?: string;
  sessionSecret: string;
  sessionTtlSeconds?: number;
  cookieSecure?: boolean;
  exemptExactPaths?: string[];
  exemptPrefixes?: string[];
  loginRateLimit?: LoginRateLimitOptions;
  loginRateLimiter?: LoginRateLimiter;
}

declare module 'fastify' {
  interface FastifyRequest {
    sessionUser: { email: string } | null;
  }
}

function verifyPassword(password: string, config: AuthConfig): boolean {
  if (config.ownerPasswordHash) {
    // Supported hash formats:
    // 1. scrypt:<saltHex>:<derivedHex>
    // 2. sha256:<hex>
    const parts = config.ownerPasswordHash.split(':');
    if (parts[0] === 'scrypt' && parts.length === 3 && parts[1] && parts[2]) {
      if (
        !HEX_RE.test(parts[1]) ||
        !HEX_RE.test(parts[2]) ||
        parts[1].length % 2 !== 0 ||
        parts[2].length % 2 !== 0
      ) {
        return false;
      }
      const salt = Buffer.from(parts[1], 'hex');
      const expected = Buffer.from(parts[2], 'hex');
      if (salt.length === 0 || expected.length === 0 || expected.length > 128) {
        return false;
      }
      try {
        const actual = scryptSync(password, salt, expected.length);
        return expected.length === actual.length && timingSafeEqual(expected, actual);
      } catch {
        return false;
      }
    }
    if (parts[0] === 'sha256' && parts.length === 2 && parts[1]) {
      const digest = createHash('sha256').update(password, 'utf8').digest('hex');
      return timingSafeStringEqual(digest, parts[1]);
    }
    return false;
  }

  if (config.ownerPassword && config.ownerPassword.length > 0) {
    return timingSafeStringEqual(password, config.ownerPassword);
  }

  return false;
}

export function signSessionToken(payload: SessionPayload, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(
  token: string | undefined,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): SessionPayload | null {
  if (!token || typeof token !== 'string' || token.length > MAX_SESSION_TOKEN_LENGTH) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }

  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) {
    return null;
  }

  const expectedSig = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  if (!timingSafeStringEqual(providedSig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as unknown;
    const schema = z.object({
      email: z.string().email(),
      iat: z.number().int(),
      exp: z.number().int(),
    });
    const result = schema.safeParse(parsed);
    if (!result.success) {
      return null;
    }
    if (result.data.exp <= nowSeconds || result.data.exp <= result.data.iat) {
      return null;
    }
    if (result.data.iat > nowSeconds + 60) {
      return null;
    }
    return result.data;
  } catch {
    return null;
  }
}

const LoginBodySchema = z.object({
  email: z.string().trim().email().max(320).optional(),
  password: z.string().min(1).max(1024),
});

function isExemptPath(
  url: string,
  exactPaths: Set<string>,
  prefixes: readonly string[],
): boolean {
  const pathOnly = url.split('?')[0] ?? url;
  // Never allow path traversal segments to match an exempt prefix
  if (pathOnly.includes('..')) {
    return false;
  }
  if (exactPaths.has(pathOnly)) {
    return true;
  }
  return prefixes.some((prefix) => pathOnly.startsWith(prefix));
}

export async function registerAuthAndCsrf(
  app: FastifyInstance,
  config: AuthConfig,
): Promise<void> {
  const ttlSeconds = config.sessionTtlSeconds ?? 60 * 60 * 24 * 7;
  const cookieSecure = config.cookieSecure ?? false;
  const exactExemptPaths = new Set([
    ...DEFAULT_EXEMPT_EXACT_PATHS,
    ...(config.exemptExactPaths ?? []),
  ]);
  const exemptPrefixes = [...DEFAULT_EXEMPT_PREFIXES, ...(config.exemptPrefixes ?? [])];
  const rateLimiter: LoginRateLimiter =
    config.loginRateLimiter ?? new InMemoryLoginRateLimiter(config.loginRateLimit);

  app.decorateRequest('sessionUser', null);

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (isExemptPath(request.url, exactExemptPaths, exemptPrefixes)) {
      return;
    }

    const sessionCookie = request.cookies[SESSION_COOKIE_NAME];
    const session = verifySessionToken(sessionCookie, config.sessionSecret);
    if (!session || session.email.toLowerCase() !== config.ownerEmail.toLowerCase()) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'Valid owner session required',
      });
    }

    request.sessionUser = { email: session.email };

    if (MUTATING_METHODS.has(request.method.toUpperCase())) {
      const csrfCookie = request.cookies[CSRF_COOKIE_NAME];
      const rawHeader = request.headers[CSRF_HEADER_NAME];
      const csrfHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

      if (!csrfCookie || !csrfHeader || !timingSafeStringEqual(csrfCookie, csrfHeader)) {
        return reply.code(403).send({
          error: 'invalid_csrf_token',
          message: 'Missing or invalid CSRF token',
        });
      }
    }
  });

  app.post('/api/auth/login', async (request, reply) => {
    const rateLimitKey = `login:${request.ip || 'unknown'}`;
    const rateCheck = await rateLimiter.check(rateLimitKey);
    if (!rateCheck.allowed) {
      reply.header('Retry-After', String(rateCheck.retryAfterSeconds));
      return reply.code(429).send({
        error: 'too_many_requests',
        message: 'Too many login attempts. Please try again later.',
        retryAfterSeconds: rateCheck.retryAfterSeconds,
      });
    }

    const parsed = LoginBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Password is required',
      });
    }

    const { email, password } = parsed.data;
    const emailMatches =
      email === undefined || email.toLowerCase() === config.ownerEmail.toLowerCase();
    const passwordMatches = verifyPassword(password, config);

    if (!emailMatches || !passwordMatches) {
      const failedState = await rateLimiter.recordFailure(rateLimitKey);
      if (!failedState.allowed) {
        reply.header('Retry-After', String(failedState.retryAfterSeconds));
      }
      return reply.code(401).send({
        error: 'invalid_credentials',
        message: 'Invalid owner credentials',
      });
    }

    await rateLimiter.reset(rateLimitKey);

    const nowSeconds = Math.floor(Date.now() / 1000);
    const sessionToken = signSessionToken(
      {
        email: config.ownerEmail,
        iat: nowSeconds,
        exp: nowSeconds + ttlSeconds,
      },
      config.sessionSecret,
    );
    const csrfToken = randomBytes(32).toString('hex');

    reply.setCookie(SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: cookieSecure,
      maxAge: ttlSeconds,
    });

    reply.setCookie(CSRF_COOKIE_NAME, csrfToken, {
      httpOnly: false,
      sameSite: 'lax',
      path: '/',
      secure: cookieSecure,
      maxAge: ttlSeconds,
    });

    return reply.code(200).send({
      authenticated: true,
      user: { email: config.ownerEmail },
      csrfToken,
    });
  });

  app.post('/api/auth/logout', async (_request, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure,
    });
    reply.clearCookie(CSRF_COOKIE_NAME, {
      path: '/',
      httpOnly: false,
      sameSite: 'lax',
      secure: cookieSecure,
    });
    return reply.code(200).send({ ok: true });
  });

  app.get('/api/auth/session', async (request, reply) => {
    return reply.code(200).send({
      authenticated: true,
      user: request.sessionUser,
      csrfToken: request.cookies[CSRF_COOKIE_NAME] ?? null,
    });
  });
}

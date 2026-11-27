import cookie from '@fastify/cookie';
import {
  EntityNotFoundError,
  InvalidStateTransitionError,
  MetricsRegistry,
  OptimisticLockError,
  createLogger,
  type AppConfig,
  type Logger,
} from '@pikapi/core';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import {
  registerAuthAndCsrf,
  type AuthConfig,
  type LoginRateLimiter,
} from './plugins/auth.js';
import { registerGoogleRoutes, type GoogleRouteDependencies } from './routes/google.js';
import { registerHealthRoutes, type HealthProbes } from './routes/health.js';
import {
  registerIntelligenceRoutes,
  type IntelligenceRouteDependencies,
} from './routes/intelligence.js';
import { registerLiveRoutes, type LiveRouteDependencies } from './routes/live.js';
import { registerVaultRoutes, type VaultRouteDependencies } from './routes/vault.js';

export const SECURITY_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'X-XSS-Protection': '0',
};

const DEFAULT_BODY_LIMIT_BYTES = 1_048_576; // 1 MiB

export interface BuildAppOptions {
  config?: Pick<
    AppConfig,
    | 'NODE_ENV'
    | 'COOKIE_SECURE'
    | 'OWNER_EMAIL'
    | 'OWNER_PASSWORD'
    | 'OWNER_PASSWORD_HASH'
    | 'SESSION_SECRET'
    | 'METRICS_TOKEN'
  >;
  auth?: AuthConfig;
  loginRateLimiter?: LoginRateLimiter;
  bodyLimit?: number;
  trustProxy?: FastifyServerOptions['trustProxy'];
  logger?: Logger | false;
  metricsRegistry?: MetricsRegistry;
  probes?: HealthProbes;
  vault?: VaultRouteDependencies;
  google?: GoogleRouteDependencies;
  intelligence?: IntelligenceRouteDependencies;
  live?: LiveRouteDependencies;
  registerPlugins?: (app: FastifyInstance) => Promise<void> | void;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const loggerOption =
    options.logger === false ? undefined : (options.logger ?? createLogger({ name: 'pikapi-api' }));

  const commonOptions: FastifyServerOptions = {
    bodyLimit: options.bodyLimit ?? DEFAULT_BODY_LIMIT_BYTES,
    keepAliveTimeout: 65_000,
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
  };

  const fastifyOptions: FastifyServerOptions = loggerOption
    ? {
        ...commonOptions,
        loggerInstance: loggerOption,
        disableRequestLogging: false,
      }
    : {
        ...commonOptions,
        logger: false,
      };

  const app = Fastify(fastifyOptions);
  const metricsRegistry = options.metricsRegistry ?? options.probes?.metricsRegistry ?? new MetricsRegistry();
  metricsRegistry.registerCounter('pikapi_http_requests_total', 'Total HTTP requests served by Pikapi API');
  metricsRegistry.registerHistogram('pikapi_http_request_duration_seconds', 'HTTP request latency in seconds');
  metricsRegistry.registerGauge('pikapi_active_sse_streams', 'Currently open live meeting SSE streams');
  metricsRegistry.setGauge('pikapi_active_sse_streams', 0);

  const reqStartTimes = new WeakMap<object, number>();
  app.addHook('onRequest', async (request) => {
    reqStartTimes.set(request, performance.now());
  });
  app.addHook('onResponse', async (request, reply) => {
    const routePath = request.routeOptions?.url ?? request.url.split('?')[0] ?? 'unknown';
    const method = request.method.toUpperCase();
    const status = reply.statusCode;
    metricsRegistry.incCounter('pikapi_http_requests_total', { method, route: routePath, status });
    const started = reqStartTimes.get(request);
    if (started !== undefined) {
      metricsRegistry.observeHistogram(
        'pikapi_http_request_duration_seconds',
        Math.max(0, (performance.now() - started) / 1000),
        { method, route: routePath },
      );
    }
  });

  // Set production security headers on every response
  app.addHook('onSend', async (request, reply, payload) => {
    for (const [headerName, headerValue] of Object.entries(SECURITY_RESPONSE_HEADERS)) {
      if (!reply.hasHeader(headerName)) {
        reply.header(headerName, headerValue);
      }
    }
    const pathOnly = request.url.split('?')[0] ?? request.url;
    if (
      (pathOnly.startsWith('/api/auth/') || pathOnly.startsWith('/api/oauth/')) &&
      !reply.hasHeader('Cache-Control')
    ) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  // Safe error handler: map domain errors cleanly and never leak raw SQL/stack traces
  app.setErrorHandler((err: FastifyError | Error, request, reply) => {
    if (err instanceof EntityNotFoundError) {
      return reply.code(404).send({
        error: 'not_found',
        message: 'Resource not found',
      });
    }

    if (err instanceof OptimisticLockError) {
      return reply.code(409).send({
        error: 'conflict',
        message: 'Resource was modified concurrently; please retry',
      });
    }

    if (err instanceof InvalidStateTransitionError) {
      return reply.code(409).send({
        error: 'invalid_state_transition',
        message: err.message,
      });
    }

    const fastifyErr = err as FastifyError;
    const statusCode =
      typeof fastifyErr.statusCode === 'number' && fastifyErr.statusCode >= 400
        ? fastifyErr.statusCode
        : 500;

    if (statusCode === 413 || fastifyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({
        error: 'payload_too_large',
        message: 'Request payload exceeds the allowed size limit',
      });
    }

    if (statusCode >= 400 && statusCode < 500) {
      const safeMessage =
        fastifyErr.code === 'FST_ERR_CTP_INVALID_JSON_BODY'
          ? 'Malformed JSON request body'
          : fastifyErr.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
            ? 'Unsupported content type'
            : 'Invalid request';
      return reply.code(statusCode).send({
        error: 'invalid_request',
        message: safeMessage,
      });
    }

    request.log.error({ err }, 'Unhandled API server error');
    return reply.code(500).send({
      error: 'internal_server_error',
      message: 'An internal server error occurred',
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({
      error: 'not_found',
      message: 'Route not found',
    });
  });

  await app.register(cookie);

  await registerHealthRoutes(app, {
    ...options.probes,
    metricsRegistry,
    metricsToken: options.probes?.metricsToken ?? options.config?.METRICS_TOKEN,
  });

  const authConfig: AuthConfig | undefined =
    options.auth ??
    (options.config
      ? {
          ownerEmail: options.config.OWNER_EMAIL,
          ownerPassword: options.config.OWNER_PASSWORD,
          ownerPasswordHash: options.config.OWNER_PASSWORD_HASH,
          sessionSecret: options.config.SESSION_SECRET,
          cookieSecure: options.config.COOKIE_SECURE ?? options.config.NODE_ENV === 'production',
          ...(options.loginRateLimiter ? { loginRateLimiter: options.loginRateLimiter } : {}),
        }
      : undefined);

  if (!authConfig) {
    throw new Error('buildApp requires either options.auth or options.config');
  }

  await registerAuthAndCsrf(app, authConfig);

  if (options.vault) {
    await registerVaultRoutes(app, options.vault);
  }

  if (options.google) {
    await registerGoogleRoutes(app, options.google);
  }

  if (options.intelligence) {
    await registerIntelligenceRoutes(app, options.intelligence);
  }

  if (options.live) {
    const existingSseHook = options.live.onSseConnectionChange;
    await registerLiveRoutes(app, {
      ...options.live,
      onSseConnectionChange: (delta) => {
        metricsRegistry.incGauge('pikapi_active_sse_streams', delta);
        existingSseHook?.(delta);
      },
    });
  }

  if (options.registerPlugins) {
    await options.registerPlugins(app);
  }

  return app;
}

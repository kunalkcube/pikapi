import { MetricsRegistry, timingSafeStringEqual } from '@pikapi/core';
import type { FastifyInstance } from 'fastify';

export interface ProbeResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface HealthProbes {
  checkDb?: () => Promise<ProbeResult>;
  checkRedis?: () => Promise<ProbeResult>;
  probeTimeoutMs?: number;
  metricsRegistry?: MetricsRegistry;
  metricsToken?: string;
  collectMetrics?: (registry: MetricsRegistry) => Promise<void>;
}

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  return LOOPBACK_IPS.has(ip.trim());
}

async function runProbe(
  fn?: () => Promise<ProbeResult>,
  timeoutMs = 3_000,
): Promise<ProbeResult> {
  if (!fn) {
    return { ok: true, latencyMs: 0 };
  }
  const started = performance.now();
  let timer: NodeJS.Timeout | null = null;
  try {
    const timeoutPromise = new Promise<ProbeResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          ok: false,
          latencyMs: Math.round(performance.now() - started),
          error: 'Probe timed out',
        });
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([fn(), timeoutPromise]);
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : 'Probe failed',
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function sanitizeProbeResult(result: ProbeResult): { ok: boolean; latencyMs?: number } {
  return {
    ok: result.ok,
    ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
  };
}

export async function registerHealthRoutes(
  app: FastifyInstance,
  probes: HealthProbes = {},
): Promise<void> {
  const probeTimeoutMs = probes.probeTimeoutMs ?? 3_000;
  const registry = probes.metricsRegistry ?? new MetricsRegistry();
  registry.registerGauge('pikapi_process_uptime_seconds', 'Process uptime in seconds');
  registry.registerGauge('pikapi_process_resident_memory_bytes', 'Process resident set size in bytes');
  registry.registerGauge('pikapi_probe_ok', 'Dependency health probe status (1=ok, 0=fail)');
  registry.registerGauge('pikapi_probe_latency_ms', 'Dependency health probe latency in milliseconds');

  const handlePublicHealth = async () => {
    const [db, redis] = await Promise.all([
      runProbe(probes.checkDb, probeTimeoutMs),
      runProbe(probes.checkRedis, probeTimeoutMs),
    ]);
    registry.setGauge('pikapi_probe_ok', db.ok ? 1 : 0, { dependency: 'postgres' });
    registry.setGauge('pikapi_probe_ok', redis.ok ? 1 : 0, { dependency: 'redis' });
    if (db.latencyMs !== undefined) {
      registry.setGauge('pikapi_probe_latency_ms', db.latencyMs, { dependency: 'postgres' });
    }
    if (redis.latencyMs !== undefined) {
      registry.setGauge('pikapi_probe_latency_ms', redis.latencyMs, { dependency: 'redis' });
    }
    const ok = db.ok && redis.ok;
    return {
      statusCode: ok ? 200 : 503,
      body: {
        status: ok ? 'ok' : 'degraded',
        service: 'pikapi-api',
        checks: {
          db: sanitizeProbeResult(db),
          redis: sanitizeProbeResult(redis),
        },
        timestamp: new Date().toISOString(),
      },
    };
  };

  // Clean, unauthenticated health/readiness endpoints aligned with Docker healthchecks
  // (never leak internal error details or stack traces).
  app.get('/health', async (_request, reply) => {
    const result = await handlePublicHealth();
    return reply.code(result.statusCode).send(result.body);
  });

  app.get('/api/health', async (_request, reply) => {
    const result = await handlePublicHealth();
    return reply.code(result.statusCode).send(result.body);
  });

  app.get('/healthz', async () => {
    return {
      status: 'ok',
      service: 'pikapi-api',
      timestamp: new Date().toISOString(),
    };
  });

  app.get('/readyz', async (_request, reply) => {
    const [db, redis] = await Promise.all([
      runProbe(probes.checkDb, probeTimeoutMs),
      runProbe(probes.checkRedis, probeTimeoutMs),
    ]);

    const ready = db.ok && redis.ok;
    const statusCode = ready ? 200 : 503;

    return reply.code(statusCode).send({
      status: ready ? 'ready' : 'not_ready',
      checks: {
        db,
        redis,
      },
      timestamp: new Date().toISOString(),
    });
  });

  // Prometheus text-exposition metrics endpoint.
  // Protected by Bearer METRICS_TOKEN when configured, or restricted to loopback IPs otherwise.
  app.get('/metrics', async (request, reply) => {
    if (probes.metricsToken) {
      const authHeader = request.headers.authorization;
      const provided =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : '';
      if (!provided || !timingSafeStringEqual(provided, probes.metricsToken)) {
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Valid metrics Bearer token required',
        });
      }
    } else if (!isLoopbackIp(request.ip)) {
      return reply.code(403).send({
        error: 'forbidden',
        message: 'Metrics endpoint is restricted to loopback when METRICS_TOKEN is unset',
      });
    }

    registry.setGauge('pikapi_process_uptime_seconds', Math.round(process.uptime()));
    registry.setGauge('pikapi_process_resident_memory_bytes', process.memoryUsage().rss);

    if (probes.collectMetrics) {
      await probes.collectMetrics(registry).catch(() => undefined);
    }

    reply.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send(registry.renderPrometheus());
  });
}

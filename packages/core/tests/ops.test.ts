import { describe, expect, it, vi } from 'vitest';
import { MetricsRegistry, OpsAlertNotifier } from '../src/index.js';

describe('MetricsRegistry', () => {
  it('renders Prometheus counters, gauges, and histograms with escaped labels', () => {
    const reg = new MetricsRegistry();
    reg.registerCounter('pikapi_http_requests_total', 'Total HTTP requests');
    reg.registerGauge('pikapi_active_sse_streams', 'Active SSE connections');
    reg.registerHistogram('pikapi_http_duration_seconds', 'HTTP latency', [0.05, 0.25, 1]);

    reg.incCounter('pikapi_http_requests_total', { method: 'GET', route: '/api/health', status: 200 });
    reg.incCounter('pikapi_http_requests_total', { method: 'GET', route: '/api/health', status: 200 }, 2);
    reg.setGauge('pikapi_active_sse_streams', 3);
    reg.incGauge('pikapi_active_sse_streams', -1);
    reg.observeHistogram('pikapi_http_duration_seconds', 0.04, { route: '/api/"quoted"' });
    reg.observeHistogram('pikapi_http_duration_seconds', 0.5, { route: '/api/"quoted"' });

    const text = reg.renderPrometheus();
    expect(text).toContain('# TYPE pikapi_http_requests_total counter');
    expect(text).toContain('pikapi_http_requests_total{method="GET",route="/api/health",status="200"} 3');
    expect(text).toContain('pikapi_active_sse_streams 2');
    expect(text).toContain('pikapi_http_duration_seconds_bucket{route="/api/\\"quoted\\"",le="0.05"} 1');
    expect(text).toContain('pikapi_http_duration_seconds_bucket{route="/api/\\"quoted\\"",le="1"} 2');
    expect(text).toContain('pikapi_http_duration_seconds_bucket{route="/api/\\"quoted\\"",le="+Inf"} 2');
    expect(text).toContain('pikapi_http_duration_seconds_count{route="/api/\\"quoted\\""} 2');
  });
});

describe('OpsAlertNotifier', () => {
  it('is a no-op when unconfigured and deduplicates rapid duplicate alerts when configured', async () => {
    const disabled = new OpsAlertNotifier();
    expect(disabled.isEnabled()).toBe(false);
    expect(
      await disabled.notify({
        severity: 'warn',
        component: 'api',
        event: 'test',
        message: 'noop',
      }),
    ).toBe(false);

    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
    const notifier = new OpsAlertNotifier({
      webhookUrl: 'https://hooks.example.com/alerts',
      serviceName: 'pikapi-api',
      dedupeWindowMs: 60_000,
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(notifier.isEnabled()).toBe(true);

    const first = await notifier.notify({
      severity: 'critical',
      component: 'post-call',
      event: 'job_failed',
      message: 'Synthesis failed',
      details: { meetingId: 'm-1' },
    });
    const duplicate = await notifier.notify({
      severity: 'critical',
      component: 'post-call',
      event: 'job_failed',
      message: 'Synthesis failed again',
    });
    const distinct = await notifier.notify({
      severity: 'warn',
      component: 'meet-bot',
      event: 'dom_drift',
      message: 'Selector fallback triggered',
    });

    expect(first).toBe(true);
    expect(duplicate).toBe(false);
    expect(distinct).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('swallows network errors gracefully and returns false', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const notifier = new OpsAlertNotifier({
      webhookUrl: 'https://hooks.example.com/alerts',
      fetch: fetchMock as unknown as typeof fetch,
    });
    const ok = await notifier.notify({
      severity: 'critical',
      component: 'api',
      event: 'crash',
      message: 'boom',
    });
    expect(ok).toBe(false);
  });
});

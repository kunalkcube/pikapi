import { createLogger, type Logger } from './logger.js';

export type OpsAlertSeverity = 'info' | 'warn' | 'critical';

export interface OpsAlertPayload {
  severity: OpsAlertSeverity;
  component: string;
  event: string;
  message: string;
  dedupeKey?: string;
  details?: Record<string, unknown>;
}

export interface OpsAlertNotifierOptions {
  webhookUrl?: string;
  serviceName?: string;
  dedupeWindowMs?: number;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
}

const DEFAULT_DEDUPE_WINDOW_MS = 60_000;
const DEFAULT_ALERT_TIMEOUT_MS = 5_000;
const MAX_DEDUPE_CACHE_SIZE = 500;

export class OpsAlertNotifier {
  private readonly webhookUrl: string | undefined;
  private readonly serviceName: string;
  private readonly dedupeWindowMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly logger: Logger;
  private readonly lastSentAt = new Map<string, number>();

  constructor(options: OpsAlertNotifierOptions = {}) {
    const trimmed = options.webhookUrl?.trim();
    this.webhookUrl = trimmed && trimmed.length > 0 ? trimmed : undefined;
    this.serviceName = options.serviceName ?? 'pikapi';
    this.dedupeWindowMs = Math.max(0, options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_ALERT_TIMEOUT_MS);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.logger = options.logger ?? createLogger({ name: 'ops-alert' });
  }

  public isEnabled(): boolean {
    return this.webhookUrl !== undefined;
  }

  public async notify(payload: OpsAlertPayload): Promise<boolean> {
    if (!this.webhookUrl) {
      return false;
    }

    const now = Date.now();
    const key = payload.dedupeKey ?? `${payload.component}:${payload.event}`;
    if (this.dedupeWindowMs > 0) {
      const prev = this.lastSentAt.get(key);
      if (prev !== undefined && now - prev < this.dedupeWindowMs) {
        return false;
      }
      this.pruneCache(now);
      this.lastSentAt.set(key, now);
    }

    const prefix =
      payload.severity === 'critical'
        ? '[CRITICAL]'
        : payload.severity === 'warn'
          ? '[WARN]'
          : '[INFO]';
    const text = `${prefix} [${this.serviceName}/${payload.component}] ${payload.event}: ${payload.message}`;

    const body = JSON.stringify({
      text,
      content: text,
      service: this.serviceName,
      severity: payload.severity,
      component: payload.component,
      event: payload.event,
      message: payload.message,
      details: payload.details ?? {},
      timestamp: new Date(now).toISOString(),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    try {
      const res = await this.fetchImpl(this.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'pikapi-ops-notifier/1.0',
        },
        body,
        signal: controller.signal,
      });
      if (!res.ok) {
        this.logger.warn(
          { status: res.status, component: payload.component, event: payload.event },
          'Ops alert webhook returned non-2xx status',
        );
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(
        {
          component: payload.component,
          event: payload.event,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to deliver ops alert webhook',
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private pruneCache(now: number): void {
    if (this.lastSentAt.size < MAX_DEDUPE_CACHE_SIZE) {
      return;
    }
    for (const [k, ts] of this.lastSentAt) {
      if (now - ts >= this.dedupeWindowMs) {
        this.lastSentAt.delete(k);
      }
    }
    while (this.lastSentAt.size >= MAX_DEDUPE_CACHE_SIZE) {
      const oldest = this.lastSentAt.keys().next().value;
      if (oldest === undefined) break;
      this.lastSentAt.delete(oldest);
    }
  }
}

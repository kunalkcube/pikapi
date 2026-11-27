export type MetricLabels = Record<string, string | number | boolean>;

interface MetricMeta {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram';
}

interface HistogramSample {
  buckets: readonly number[];
  counts: number[];
  sum: number;
  count: number;
}

function escapeHelp(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function escapeLabelValue(value: string | number | boolean): string {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

function serializeLabels(labels?: MetricLabels): string {
  if (!labels) return '';
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return keys.map((k) => `${k}="${escapeLabelValue(labels[k]!)}"`).join(',');
}

function formatLabelsBlock(serialized: string, extra?: string): string {
  if (serialized && extra) return `{${serialized},${extra}}`;
  if (serialized) return `{${serialized}}`;
  if (extra) return `{${extra}}`;
  return '';
}

const DEFAULT_HISTOGRAM_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

/**
 * Lightweight, zero-dependency Prometheus text-exposition (0.0.4) registry
 * suitable for Fastify API servers and background workers.
 */
export class MetricsRegistry {
  private readonly meta = new Map<string, MetricMeta>();
  private readonly counters = new Map<string, Map<string, number>>();
  private readonly gauges = new Map<string, Map<string, number>>();
  private readonly histograms = new Map<
    string,
    { buckets: readonly number[]; series: Map<string, HistogramSample> }
  >();

  public registerCounter(name: string, help: string): void {
    this.meta.set(name, { name, help, type: 'counter' });
    if (!this.counters.has(name)) {
      this.counters.set(name, new Map());
    }
  }

  public registerGauge(name: string, help: string): void {
    this.meta.set(name, { name, help, type: 'gauge' });
    if (!this.gauges.has(name)) {
      this.gauges.set(name, new Map());
    }
  }

  public registerHistogram(
    name: string,
    help: string,
    buckets: readonly number[] = DEFAULT_HISTOGRAM_BUCKETS,
  ): void {
    const sorted = [...buckets].filter((b) => Number.isFinite(b)).sort((a, b) => a - b);
    this.meta.set(name, { name, help, type: 'histogram' });
    if (!this.histograms.has(name)) {
      this.histograms.set(name, { buckets: sorted, series: new Map() });
    }
  }

  public incCounter(name: string, labels?: MetricLabels, delta = 1): void {
    if (!Number.isFinite(delta) || delta < 0) return;
    let series = this.counters.get(name);
    if (!series) {
      this.registerCounter(name, name);
      series = this.counters.get(name)!;
    }
    const key = serializeLabels(labels);
    series.set(key, (series.get(key) ?? 0) + delta);
  }

  public setGauge(name: string, value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value)) return;
    let series = this.gauges.get(name);
    if (!series) {
      this.registerGauge(name, name);
      series = this.gauges.get(name)!;
    }
    const key = serializeLabels(labels);
    series.set(key, value);
  }

  public incGauge(name: string, delta = 1, labels?: MetricLabels): void {
    if (!Number.isFinite(delta)) return;
    let series = this.gauges.get(name);
    if (!series) {
      this.registerGauge(name, name);
      series = this.gauges.get(name)!;
    }
    const key = serializeLabels(labels);
    series.set(key, (series.get(key) ?? 0) + delta);
  }

  public observeHistogram(name: string, value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value)) return;
    let hist = this.histograms.get(name);
    if (!hist) {
      this.registerHistogram(name, name);
      hist = this.histograms.get(name)!;
    }
    const key = serializeLabels(labels);
    let sample = hist.series.get(key);
    if (!sample) {
      sample = {
        buckets: hist.buckets,
        counts: new Array<number>(hist.buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      hist.series.set(key, sample);
    }
    sample.count += 1;
    sample.sum += value;
    for (let i = 0; i < sample.buckets.length; i++) {
      if (value <= sample.buckets[i]!) {
        sample.counts[i] = (sample.counts[i] ?? 0) + 1;
      }
    }
  }

  public renderPrometheus(): string {
    const lines: string[] = [];

    for (const metric of this.meta.values()) {
      lines.push(`# HELP ${metric.name} ${escapeHelp(metric.help)}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);

      if (metric.type === 'counter') {
        const series = this.counters.get(metric.name);
        if (series && series.size > 0) {
          for (const [labelKey, val] of series) {
            lines.push(`${metric.name}${formatLabelsBlock(labelKey)} ${val}`);
          }
        }
      } else if (metric.type === 'gauge') {
        const series = this.gauges.get(metric.name);
        if (series && series.size > 0) {
          for (const [labelKey, val] of series) {
            lines.push(`${metric.name}${formatLabelsBlock(labelKey)} ${val}`);
          }
        }
      } else if (metric.type === 'histogram') {
        const hist = this.histograms.get(metric.name);
        if (hist && hist.series.size > 0) {
          for (const [labelKey, sample] of hist.series) {
            for (let i = 0; i < sample.buckets.length; i++) {
              const le = sample.buckets[i]!;
              lines.push(
                `${metric.name}_bucket${formatLabelsBlock(labelKey, `le="${le}"`)} ${sample.counts[i] ?? 0}`,
              );
            }
            lines.push(
              `${metric.name}_bucket${formatLabelsBlock(labelKey, 'le="+Inf"')} ${sample.count}`,
            );
            lines.push(`${metric.name}_sum${formatLabelsBlock(labelKey)} ${sample.sum}`);
            lines.push(`${metric.name}_count${formatLabelsBlock(labelKey)} ${sample.count}`);
          }
        }
      }
    }

    return `${lines.join('\n')}\n`;
  }
}

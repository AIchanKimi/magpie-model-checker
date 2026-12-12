import { describe, expect, test } from 'bun:test';
import { HealthMonitor } from '../src/health';
import type { UsageRow } from '../src/usage-tail';

const now = 1_800_000_000_000;
const at = (ms: number) => new Date(ms).toISOString();
const row = (patch: Partial<UsageRow>): UsageRow => ({
  t: at(now),
  provider: 'acme',
  model: 'm1',
  served: 'm1',
  ms: 1000,
  out: 100,
  ttft_ms: 100,
  status: 200,
  ...patch,
});

const fillBaseline = (health: HealthMonitor, over: Partial<UsageRow> = {}) => {
  for (let i = 0; i < 6; i++) health.ingest(row({ t: at(now - 30 * 60_000), ...over }), now);
};

describe('health metrics', () => {
  test('reports current medians and the latest status', () => {
    const health = new HealthMonitor();
    health.ingest(
      row({ t: at(now - 60_000), ttft_ms: 200, ms: 1000, out: 100, in: 100, cache_read: 300 }),
      now,
    );
    health.ingest(
      row({ t: at(now - 30_000), ttft_ms: 400, ms: 2000, out: 100, status: 500, in: 100 }),
      now,
    );
    const [line] = health.snapshot(now);
    expect(line.line).toBe('acme/m1');
    expect(line.ttftMs).toBe(300);
    expect(line.speed).toBe(75);
    expect(line.cacheHitRate).toBe(0.6);
    expect(line.failureRate).toBe(0.5);
    expect(line.lastStatus).toBe(500);
    expect(line.samples).toBe(2);
  });

  test('marks a line active only inside the window', () => {
    const health = new HealthMonitor();
    health.ingest(row({ t: at(now - 60_000) }), now);
    expect(health.active('acme/m1', now)).toBe(true);
    expect(health.activeLines(now)).toEqual(['acme/m1']);
    expect(health.active('acme/m1', now + 11 * 60_000)).toBe(false);
    expect(health.activeLines(now + 11 * 60_000)).toEqual([]);
  });

  test('ignores lines with no baseline instead of calling them anomalies', () => {
    const health = new HealthMonitor();
    health.ingest(row({ t: at(now - 60_000), ttft_ms: 9000 }), now);
    health.ingest(row({ t: at(now - 30_000), ttft_ms: 9000 }), now);
    expect(health.anomalies('acme/m1', now)).toEqual([]);
  });

  test('flags latency, speed and failure shifts', () => {
    const health = new HealthMonitor();
    fillBaseline(health);
    health.ingest(row({ t: at(now - 60_000), ttft_ms: 5000, out: 10 }), now);
    health.ingest(row({ t: at(now - 30_000), ttft_ms: 5000, out: 10, status: 500 }), now);
    health.ingest(row({ t: at(now - 20_000), status: 502, out: 10, ttft_ms: 5000 }), now);
    const kinds = health.anomalies('acme/m1', now).map((item) => item.kind);
    expect(kinds).toContain('ttft');
    expect(kinds).toContain('speed');
    expect(kinds).toContain('failures');
  });

  test('a recovered line stops being anomalous', () => {
    const health = new HealthMonitor();
    fillBaseline(health);
    health.ingest(row({ t: at(now - 60_000), ttft_ms: 5000, out: 10 }), now);
    health.ingest(row({ t: at(now - 30_000), ttft_ms: 5000, out: 10 }), now);
    expect(health.anomalies('acme/m1', now).length).toBeGreaterThan(0);
    const later = now + 40 * 60_000;
    health.ingest(row({ t: at(later - 60_000), ttft_ms: 100, out: 100 }), later);
    health.ingest(row({ t: at(later - 30_000), ttft_ms: 100, out: 100 }), later);
    expect(health.anomalies('acme/m1', later)).toEqual([]);
  });
});

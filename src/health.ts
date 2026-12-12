import type { UsageRow } from './usage-tail';
import { lineKey } from './lines';

const BUCKET_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 10 * 60 * 1000;
const MAX_VALUES = 200;

interface Bucket {
  start: number;
  ttft: number[];
  speed: number[];
  input: number;
  cacheRead: number;
  ok: number;
  failed: number;
  last: number;
  lastStatus: number | null;
}

export interface LineHealth {
  line: string;
  provider: string;
  model: string;
  lastSeen: number;
  lastStatus: number | null;
  lastTtftMs: number | null;
  lastSpeed: number | null;
  samples: number;
  ttftMs: number | null;
  speed: number | null;
  cacheHitRate: number | null;
  failureRate: number;
}

export type AnomalyKind = 'ttft' | 'speed' | 'failures';
export interface Anomaly {
  kind: AnomalyKind;
  message: string;
}

const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const MIN_DECODE_MS = 100;
const MAX_DECODE_SPEED = 10000;
const HELD_SHARE = 4;
const THINK_PACE = 20;
const HELD_WINDOW_MS = 1000;

const num = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

function decodeWindow(out: number, ms: number, ttft: number) {
  const window = ms - ttft;
  if (out <= 0 || ttft <= 0 || window < MIN_DECODE_MS || out * 1000 > MAX_DECODE_SPEED * window)
    return 0;
  return window;
}

/**
 * Output tokens a second the way Magpie's usage page counts them
 * (internal/usage DecodeOf): output over the decode window, from the first
 * output of any kind to the end, so the prompt-reading wait is TTFT's and not
 * the speed's. A reply that came in one held-back burst tells no speed.
 */
export function decodeSpeed(row: UsageRow): number | null {
  const ttft = num(row.ttft_ms);
  const ms = num(row.ms);
  const reasoning = num(row.reasoning);
  const firstText = num(row.first_text_ms);
  const flow = num(row.flow_ms);
  const think = num(row.first_reasoning_ms);
  let out = num(row.out);
  if (ttft <= 0) return null;
  let start = ttft;
  let from = ttft;
  const answer = out - reasoning;
  if (reasoning > 0 && firstText > 0) from = firstText;
  if (reasoning > 0 && think <= 0) {
    if (firstText <= 0) return null;
    out = answer;
    start = firstText;
  } else if (reasoning > out) return null;
  else if (think > 0 && think < start) start = think;
  const window = decodeWindow(out, ms, start);
  if (!window) return null;
  const tail = ms - from;
  if (flow > 0 && flow * HELD_SHARE < tail) return null;
  if (window < HELD_WINDOW_MS && start > HELD_SHARE * window) return null;
  if (reasoning > 0 && firstText > 0 && answer * (firstText - ttft) > THINK_PACE * reasoning * tail)
    return null;
  return out / (window / 1000);
}

const rc = (ms: number, now: number) => Math.floor((now - ms) / BUCKET_MS);

/**
 * Rolling per-line metrics from the gateway's usage log. The current window is
 * the last ten minutes; the baseline is up to a day of five-minute buckets
 * before that. The metrics only decide *when* to fingerprint, never the verdict.
 */
export class HealthMonitor {
  private lines = new Map<
    string,
    { provider: string; model: string; buckets: Map<number, Bucket> }
  >();

  ingest(row: UsageRow, now = Date.now()) {
    if (typeof row.provider !== 'string' || typeof row.model !== 'string') return;
    // Calls a client reported, web searches and Magpie's own probes are not traffic on the line.
    if (row.source) return;
    const provider = row.provider.trim();
    const model = row.model.trim();
    if (!provider || !model) return;
    const at = row.t ? Date.parse(row.t) : now;
    const time = Number.isFinite(at) ? at : now;
    if (time < now - DAY_MS) return;
    const key = lineKey(provider, model);
    let line = this.lines.get(key);
    if (!line) {
      line = { provider, model, buckets: new Map() };
      this.lines.set(key, line);
    }
    const index = Math.floor(time / BUCKET_MS);
    let bucket = line.buckets.get(index);
    if (!bucket) {
      bucket = {
        start: index * BUCKET_MS,
        ttft: [],
        speed: [],
        input: 0,
        cacheRead: 0,
        ok: 0,
        failed: 0,
        last: 0,
        lastStatus: null,
      };
      line.buckets.set(index, bucket);
    }
    const status = Number(row.status ?? 0);
    if (status === 200) bucket.ok++;
    else bucket.failed++;
    if (time >= bucket.last) bucket.lastStatus = status || null;
    bucket.last = Math.max(bucket.last, time);
    if (Number(row.ttft_ms) > 0 && bucket.ttft.length < MAX_VALUES)
      bucket.ttft.push(Number(row.ttft_ms));
    const speed = decodeSpeed(row);
    if (speed !== null && bucket.speed.length < MAX_VALUES) bucket.speed.push(speed);
    if (Number(row.in) > 0 || Number(row.cache_read) > 0) {
      bucket.input += Math.max(0, Number(row.in) || 0);
      bucket.cacheRead += Math.max(0, Number(row.cache_read) || 0);
    }
  }

  private prune(line: { buckets: Map<number, Bucket> }, now: number) {
    const oldest = Math.floor((now - DAY_MS) / BUCKET_MS) - 1;
    for (const index of line.buckets.keys()) if (index < oldest) line.buckets.delete(index);
  }

  snapshot(now = Date.now()): LineHealth[] {
    const out: LineHealth[] = [];
    for (const [line, entry] of this.lines) {
      this.prune(entry, now);
      const current = this.window(entry, now, RECENT_MS, 0);
      const last = this.latest(entry);
      out.push({
        line,
        provider: entry.provider,
        model: entry.model,
        lastSeen: last.time,
        lastStatus: last.status,
        lastTtftMs: last.ttft,
        lastSpeed: last.speed,
        samples: current.n,
        ttftMs: median(current.ttft),
        speed: median(current.speed),
        cacheHitRate: current.cache ? current.cacheRead / current.cache : null,
        failureRate: current.n ? current.failed / current.n : 0,
      });
    }
    return out.sort((a, b) => b.lastSeen - a.lastSeen);
  }

  active(line: string, now = Date.now(), windowMs = RECENT_MS): boolean {
    const entry = this.lines.get(line);
    if (!entry) return false;
    return this.latest(entry).time >= now - windowMs;
  }

  activeLines(now = Date.now(), windowMs = RECENT_MS): string[] {
    return [...this.lines.entries()]
      .filter(([, entry]) => this.latest(entry).time >= now - windowMs)
      .map(([line]) => line);
  }

  anomalies(line: string, now = Date.now()): Anomaly[] {
    const entry = this.lines.get(line);
    if (!entry) return [];
    const current = this.window(entry, now, RECENT_MS, 0);
    // The baseline skips the recent window so an incident is not its own norm.
    const baseline = this.window(entry, now - RECENT_MS, DAY_MS - RECENT_MS, 0);
    if (current.n < 2 || baseline.n < 5) return [];
    const out: Anomaly[] = [];
    const ttft = median(current.ttft);
    const baseTtft = median(baseline.ttft);
    if (ttft !== null && baseTtft !== null && ttft > Math.max(1200, baseTtft * 3))
      out.push({
        kind: 'ttft',
        message: `首字延迟 ${Math.round(ttft)}ms，基线 ${Math.round(baseTtft)}ms`,
      });
    const speed = median(current.speed);
    const baseSpeed = median(baseline.speed);
    if (speed !== null && baseSpeed !== null && baseSpeed > 0 && speed < baseSpeed * 0.65)
      out.push({
        kind: 'speed',
        message: `输出速度 ${speed.toFixed(1)} tok/s，基线 ${baseSpeed.toFixed(1)} tok/s`,
      });
    const rate = current.failed / current.n;
    if (current.n >= 3 && rate > 0.5)
      out.push({
        kind: 'failures',
        message: `最近 ${current.n} 次请求失败率 ${Math.round(rate * 100)}%`,
      });
    return out;
  }

  private window(
    entry: { buckets: Map<number, Bucket> },
    end: number,
    span: number,
    skipStart = 0,
  ) {
    const from = rc(span + skipStart, end);
    const to = rc(skipStart, end);
    const ttft: number[] = [];
    const speed: number[] = [];
    let ok = 0;
    let failed = 0;
    let n = 0;
    let input = 0;
    let cacheRead = 0;
    for (const [index, bucket] of entry.buckets) {
      if (index < from || index > to) continue;
      n += bucket.ok + bucket.failed;
      ok += bucket.ok;
      failed += bucket.failed;
      ttft.push(...bucket.ttft);
      speed.push(...bucket.speed);
      input += bucket.input;
      cacheRead += bucket.cacheRead;
    }
    return { ttft, speed, ok, failed, n, input, cacheRead, cache: input + cacheRead };
  }

  private latest(entry: { buckets: Map<number, Bucket> }) {
    let time = 0;
    let status: number | null = null;
    let ttft: number | null = null;
    let speed: number | null = null;
    for (const bucket of entry.buckets.values()) {
      if (bucket.last < time) continue;
      time = bucket.last;
      status = bucket.lastStatus;
      ttft = bucket.ttft.length ? bucket.ttft[bucket.ttft.length - 1] : ttft;
      speed = bucket.speed.length ? bucket.speed[bucket.speed.length - 1] : speed;
    }
    return { time, status, ttft, speed };
  }
}

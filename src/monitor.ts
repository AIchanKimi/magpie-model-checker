import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Api, Detector } from '../vendor/lmfpd-sdk/index.js';
import { CheckLog } from './check-log';
import { Gateway } from './gateway';
import { IncidentStore, type CheckAttempt, type Incident } from './incidents';
import { LineSettings, type LineSetting } from './line-settings';
import { LineStats, SLOT_MS, slotStart, type WindowStats } from './line-stats';
import {
  groupIndex,
  groupIsDead,
  groupsUsing,
  lineKey,
  claimedModel,
  normalizeModel,
  planQuarantine,
  planRestore,
  sameModel,
  splitLine,
  type AllowSnapshot,
} from './lines';
import { decideOnly, MagpieAdmin, type AdminGroup, type AdminProvider } from './magpie-admin';
import {
  checkOutcome,
  mergeSlots,
  slotPercent,
  slotState,
  type CheckPage,
  type CheckTrigger,
  type HiddenReason,
  type LineCheck,
  type LineMetrics,
  type LineView,
  type ModelView,
  type MonitorSnapshot,
  type Overview,
  type ProviderView,
  type ReferenceModel,
  type UptimeSlot,
} from './monitor-types';
import { notify as desktopNotify } from './notify';
import { fingerprint, ProbeTransport, type ProbeResult } from './probe';
import { readBankManifest } from './reference-bank';
import { SlotStore, type AnomalyKind } from './slot-store';
import { bareModel, median, squash } from './usage-metrics';
import { UsageTail, type UsageRow } from './usage-tail';

export type { LineCheck, LineView, MonitorSnapshot } from './monitor-types';

const APIS: Api[] = ['responses', 'chat_completions', 'messages'];
const HOUR = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR;
const SLOT_COUNT = WEEK_MS / SLOT_MS;
/**
 * Anomalies are judged once a quarter hour, on the quarter just past, against
 * the week before. A quarter short of samples for a figure reads the half hour
 * instead; one still short raises nothing for that figure.
 */
export const QUARTER_MS = 15 * 60_000;
/** A quarter is judged this long after it ends, so the requests that ended in it are logged. */
export const QUARTER_GRACE_MS = 30_000;
/** Quarters start on the clock's :00, :15, :30 and :45. */
export const quarterStart = (at: number) => Math.floor(at / QUARTER_MS) * QUARTER_MS;
/** How far back a line's last request may be for its quarters to be judged. */
const JUDGED_SPAN_MS = 4 * QUARTER_MS;
const PROVIDER_CACHE_MS = 15_000;
const SWAP_CACHE_MS = 10 * 60_000;
/** Probes a slot gets for one need: a probe that fails, is misrouted or unsure is retried at once, twice. */
export const ATTEMPTS_PER_SLOT = 3;
/** Under this top probability a verdict is retried; the last attempt stands whatever it is. */
export const MIN_PROBABILITY = 0.6;

/**
 * What an anomaly takes: enough samples in the quarter and in the baseline,
 * and how far off. The first token and the speed must be off two quarters in
 * a row (the speed the same way), the cache collapse once.
 */
export const ANOMALY = {
  minCurrent: 10,
  minBaseline: 30,
  ttftRatio: 3,
  speedLow: 0.6,
  speedHigh: 1.6,
  cacheMinCurrent: 3,
  cacheMinBaseline: 10,
  /** A baseline hit rate on big prompts this high is a cache the line keeps. */
  cacheKept: 0.3,
  /** …and one that falls under a quarter of it (or 5%) has collapsed. */
  cacheShare: 0.25,
  cacheFloor: 0.05,
};

export interface MonitorOptions {
  gateway: string;
  apiKey: string;
  adminKey: string;
  dataDir: string;
  usagePath: string;
  activeWindowMs?: number;
  tailMs?: number;
  tickMs?: number;
  notify?: (title: string, message: string) => Promise<boolean>;
  now?: () => number;
}

interface MonitorDeps {
  detector: () => Promise<Detector | undefined>;
}

function chooseApi(endpoints: string[]): Api {
  const values = (endpoints || []).map((value) => value.toLowerCase());
  for (const api of APIS)
    if (
      values.some(
        (endpoint) =>
          endpoint === api ||
          endpoint.includes(`/${api === 'chat_completions' ? 'chat/completions' : api}`) ||
          endpoint.includes(api),
      )
    )
      return api;
  return 'chat_completions';
}

const pad = (value: number) => String(value).padStart(2, '0');
/** The day Magpie's ledger files a time under: this computer's zone. */
const localDay = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const metrics = (window: WindowStats): LineMetrics => ({
  tries: window.tries,
  failed: window.failed,
  canceled: window.canceled,
  ttft: window.ttft,
  ttftN: window.ttftN,
  speed: window.speed,
  speedN: window.speedN,
  hitRate: window.hitRate,
});

const ms = (value: number) => `${Math.round(value)} ms`;
const tps = (value: number) => `${value.toFixed(1)} tok/s`;
const pct = (value: number) => `${Math.round(value * 100)}%`;

/**
 * Reads the gateway's usage log into per-line, per-slot records (Magpie's own
 * reading of each try), watches the lines in use for anomalies, and
 * fingerprints a line once per two-hour slot that needs it: when an anomaly
 * shows, while it is quarantined, and on its slot while it is in use. The
 * fingerprint is the only verdict; a line whose replies match none of its
 * expected models is taken out of its provider through the management API.
 */
export class LineMonitor {
  private stats = new LineStats();
  private incidents: IncidentStore;
  private slots: SlotStore;
  private log: CheckLog;
  private settings: LineSettings;
  private admin: MagpieAdmin;
  private gateway: Gateway;
  private transport: ProbeTransport;
  private tail: UsageTail;
  private notify: (title: string, message: string) => Promise<boolean>;
  private now: () => number;
  private detector: () => Promise<Detector | undefined>;
  private startedAt = new Date().toISOString();
  private lastTailAt: string | null = null;
  private lastTailError = '';
  /** The reference bank by normalized id. */
  private bankRefs = new Map<string, ReferenceModel>();
  private bankReady = false;
  private providerCache: { at: number; value: AdminProvider[] } | null = null;
  private catalogAt = 0;
  private catalog = new Map<string, Api>();
  private queue: string[] = [];
  private triggers = new Map<string, CheckTrigger>();
  private running = false;
  private checking = new Set<string>();
  /** When the plugin's own probes ran, by line: their usage rows are told apart by it. */
  private probeWindows = new Map<string, { from: number; to: number }[]>();
  /** The gateway key ids the probes' usage rows carry, learned from those rows. */
  private ownKeys = new Set<string>();
  private swapCache = new Map<string, { at: number; count: number }>();
  private notifiedGroups = new Map<string, number>();
  /** The last quarter judged, by line. */
  private judgedQuarter = new Map<string, number>();
  /** Lines with a reply that named another model since the last tick. */
  private pendingSwaps = new Set<string>();
  private lastPrune = 0;
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = false;
  readonly enabled: boolean;
  readonly reason: string;

  constructor(
    private readonly options: MonitorOptions,
    deps: MonitorDeps,
  ) {
    this.detector = deps.detector;
    this.enabled = Boolean(options.adminKey);
    this.reason = options.adminKey
      ? ''
      : '未设置 Admin Key（带 Admin 权限的网关密钥），监控未启动。';
    this.notify = options.notify || desktopNotify;
    this.now = options.now || Date.now;
    const dir = join(options.dataDir, 'monitor');
    this.incidents = new IncidentStore(dir);
    this.settings = new LineSettings(dir);
    this.slots = new SlotStore(join(dir, 'slots'));
    this.log = new CheckLog(dir);
    this.admin = new MagpieAdmin(options.gateway, options.adminKey);
    this.gateway = new Gateway(options.gateway, options.apiKey);
    this.transport = new ProbeTransport({ url: options.gateway, key: options.apiKey });
    this.tail = new UsageTail(
      options.usagePath,
      (rows) => this.ingest(rows),
      (error) => {
        this.lastTailError = this.admin.redact(error);
      },
    );
  }

  get activeWindowMs() {
    return this.options.activeWindowMs ?? 10 * 60 * 1000;
  }

  async init() {
    if (!this.enabled) return;
    await mkdir(join(this.options.dataDir, 'monitor'), { recursive: true, mode: 0o700 });
    await this.incidents.load();
    await this.settings.load();
    await this.log.load();
    await this.slots.load();
    for (const line of this.log.lines())
      for (const check of this.log.between(line, 0)) this.markProbe(check);
    await this.loadBank();
  }

  start() {
    if (!this.enabled || this.stopped || this.timers.length) return;
    const tailTimer = setInterval(() => void this.poll(), this.options.tailMs ?? 2000);
    const tickTimer = setInterval(() => void this.tick(), this.options.tickMs ?? 15000);
    tailTimer.unref?.();
    tickTimer.unref?.();
    this.timers.push(tailTimer, tickTimer);
    // The whole log is read first, so the first tick judges on all of it.
    void this.poll().then(() => this.tick());
  }

  async stop() {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.transport.stop();
    this.persistSlots();
    await this.slots.flush();
    await this.incidents.flush();
    await this.log.flush();
  }

  private async poll() {
    if (!this.enabled || this.stopped) return;
    await this.tail.poll();
    this.lastTailAt = new Date().toISOString();
  }

  private ingest(rows: UsageRow[]) {
    const now = this.now();
    for (const row of rows) {
      const taken = this.stats.ingest(row, this.isOwn(row, now), now);
      if (taken?.sample.swap && taken.sample.end >= now - QUARTER_MS)
        this.pendingSwaps.add(taken.line);
    }
  }

  /**
   * A probe's usage row: Magpie logs it as agent "magpie" under the gateway
   * key the probe used, with no session of ours, so it is known by its line
   * and the time a probe of that line ran, and then by that key.
   */
  private isOwn(row: UsageRow, now: number) {
    if (row.callerKeyId && this.ownKeys.has(row.callerKeyId)) return true;
    if (row.session?.startsWith('mc-')) return true;
    if (row.agent !== 'magpie' || typeof row.provider !== 'string' || typeof row.model !== 'string')
      return false;
    const at = row.t ? Date.parse(row.t) : now;
    if (!Number.isFinite(at)) return false;
    const windows = this.probeWindows.get(lineKey(row.provider, row.model)) || [];
    if (!windows.some((window) => at >= window.from && at <= window.to)) return false;
    if (row.callerKeyId) this.ownKeys.add(row.callerKeyId);
    return true;
  }

  private probeWindow(line: string, from: number, to: number) {
    const window = { from, to };
    const list = this.probeWindows.get(line) || [];
    list.push(window);
    this.probeWindows.set(line, list);
    return window;
  }

  private markProbe(check: LineCheck) {
    const at = Date.parse(check.at);
    if (Number.isFinite(at))
      this.probeWindow(check.line, at - (check.durationMs || 0) - 5000, at + 15000);
  }

  /** A new reference snapshot was installed: match lines against it from now on. */
  async reloadBank() {
    if (this.enabled) await this.loadBank();
  }

  private async loadBank() {
    try {
      const manifest = await readBankManifest(join(this.options.dataDir, 'reference.bin'));
      this.bankRefs = new Map(
        manifest.references.map((reference) => [normalizeModel(reference.id), reference]),
      );
      this.bankReady = this.bankRefs.size > 0;
    } catch {
      /* Downloaded later; the tick tries again. */
    }
  }

  private async apiFor(provider: string, model: string): Promise<Api> {
    if (Date.now() - this.catalogAt > 5 * 60 * 1000) {
      this.catalogAt = Date.now();
      try {
        const data = await this.gateway.catalog();
        this.catalog = new Map(
          data.models.map((item) => [item.id.toLowerCase(), chooseApi(item.nativeEndpoints)]),
        );
      } catch {
        /* Fall back to chat completions; the probe reports what fails. */
      }
    }
    return this.catalog.get(`${provider}/${model}`.toLowerCase()) || 'chat_completions';
  }

  /** The reference model the line's own name points to, tier and date tags taken off. */
  private autoClaims(line: string): string | null {
    const auto = claimedModel(splitLine(line)?.model || '', this.bankRefs);
    return auto ? this.bankRefs.get(auto)?.id || auto : null;
  }

  /** The reference models a line may match: the user's list, else the one its name points to. */
  private expected(line: string): string[] {
    const set = this.settings.get(line).expected;
    if (set) return set;
    const auto = this.autoClaims(line);
    return auto ? [auto] : [];
  }

  /**
   * The model a line's name points to is written into its settings the first
   * time the line is looked at, as if the user had picked it: from then on it
   * is the user's to change, and a later bank does not move it.
   */
  private async adopt(lines: string[]) {
    const patch: [string, Partial<LineSetting>][] = [];
    for (const line of lines) {
      if (this.settings.get(line).expected) continue;
      const auto = this.autoClaims(line);
      if (auto) patch.push([line, { expected: [auto] }]);
    }
    if (patch.length) await this.settings.setMany(patch).catch(() => {});
  }

  private judgeable(line: string) {
    return this.expected(line).length > 0;
  }

  private async tick() {
    if (!this.enabled || this.stopped) return;
    if (!this.bankReady) await this.loadBank();
    const now = this.now();
    this.persistSlots();
    await this.watch(now).catch(() => {});
    await this.schedule(now);
    if (now - this.lastPrune > HOUR) {
      this.lastPrune = now;
      this.stats.prune(now);
    }
    void this.slots.flush();
    void this.drain();
  }

  /** The usage numbers of every slot the log changed, into the kept records. */
  private persistSlots() {
    for (const { line, start } of this.stats.drainTouched()) {
      const slot = this.stats.slot(line, start);
      if (!slot) continue;
      this.slots.put(line, start, {
        tries: slot.tries,
        failed: slot.failed,
        canceled: slot.canceled,
        ownTries: slot.ownTries,
        ownFailed: slot.ownFailed,
        ttft: median(slot.ttft),
        ttftN: slot.ttft.length,
        speed: median(slot.speed),
        speedN: slot.speed.length,
        prompt: slot.prompt,
        cacheRead: slot.cacheRead,
        swaps: slot.swaps,
      });
    }
  }

  /** A slot the baseline leaves out: one with an anomaly, a mismatch or a quarantine. */
  private troubled(line: string, start: number, spans: [number, number][]) {
    if (Object.keys(this.slots.get(line, start)?.anomalies || {}).length) return true;
    if (spans.some(([from, to]) => from < start + SLOT_MS && to > start)) return true;
    return this.log
      .between(line, start, start + SLOT_MS)
      .some((check) => checkOutcome(check) === 'mismatch');
  }

  /** The baseline of the quarter ending at `end`: the week before it, less its troubled slots. */
  private baselineOf(line: string, end: number, now: number) {
    const spans = this.quarantineSpans(line, now);
    const troubled = new Map<number, boolean>();
    const skip = (at: number) => {
      const start = slotStart(at);
      let value = troubled.get(start);
      if (value === undefined) troubled.set(start, (value = this.troubled(line, start, spans)));
      return value;
    };
    // The quarter, and the quarter before it read as a half hour, stay out.
    return this.stats.window(line, end - WEEK_MS, end - 3 * QUARTER_MS, { skip });
  }

  /** The figures of the quarter ending at `to`, each from the half hour when the quarter is short. */
  private quarterOf(line: string, to: number) {
    const narrow = this.stats.window(line, to - QUARTER_MS, to);
    const wide = this.stats.window(line, to - 2 * QUARTER_MS, to);
    const pick = (enough: (window: WindowStats) => boolean) =>
      enough(narrow) ? narrow : enough(wide) ? wide : null;
    return {
      ttft: pick((window) => window.ttftN >= ANOMALY.minCurrent),
      speed: pick((window) => window.speedN >= ANOMALY.minCurrent),
      cache: pick((window) => window.bigN >= ANOMALY.cacheMinCurrent),
    };
  }

  /** The cache, first-token and speed anomalies of the quarter ending at `end`. */
  quarterAnomalies(line: string, end: number, now = end): [AnomalyKind, string][] {
    const base = this.baselineOf(line, end, now);
    const current = this.quarterOf(line, end);
    const before = this.quarterOf(line, end - QUARTER_MS);
    const found: [AnomalyKind, string][] = [];
    const cache = current.cache;
    if (
      cache?.bigHitRate != null &&
      base.bigN >= ANOMALY.cacheMinBaseline &&
      base.bigHitRate !== null &&
      base.bigHitRate >= ANOMALY.cacheKept &&
      cache.bigHitRate < Math.max(ANOMALY.cacheFloor, base.bigHitRate * ANOMALY.cacheShare)
    )
      found.push([
        'cache',
        `长提示缓存命中 ${pct(cache.bigHitRate)}，基线 ${pct(base.bigHitRate)}`,
      ]);
    const slow = (window: WindowStats | null) =>
      window?.ttft != null &&
      base.ttft !== null &&
      base.ttftN >= ANOMALY.minBaseline &&
      window.ttft > base.ttft * ANOMALY.ttftRatio;
    if (slow(current.ttft) && slow(before.ttft))
      found.push([
        'ttft',
        `首字延迟中位数 ${ms(current.ttft!.ttft!)}，基线 ${ms(base.ttft!)}，连续两刻钟超过 ${ANOMALY.ttftRatio} 倍`,
      ]);
    const way = (window: WindowStats | null) => {
      if (window?.speed == null || base.speed === null || base.speed <= 0) return 0;
      if (base.speedN < ANOMALY.minBaseline) return 0;
      if (window.speed < base.speed * ANOMALY.speedLow) return -1;
      if (window.speed > base.speed * ANOMALY.speedHigh) return 1;
      return 0;
    };
    const speedWay = way(current.speed);
    if (speedWay && speedWay === way(before.speed))
      found.push([
        'speed',
        `输出速度中位数 ${tps(current.speed!.speed!)}，基线 ${tps(base.speed!)}，连续两刻钟${
          speedWay < 0 ? `低于 ${ANOMALY.speedLow}` : `高于 ${ANOMALY.speedHigh}`
        } 倍`,
      ]);
    return found;
  }

  /** A confirmed swap among the replies that ended in the last quarter hour before `now`. */
  async swapOf(line: string, now: number): Promise<[AnomalyKind, string] | null> {
    const swaps = this.stats.window(line, now - QUARTER_MS, now + 1).swaps;
    if (!swaps.length) return null;
    const last = swaps[swaps.length - 1];
    if (!(await this.swapConfirmed(line, last.at, now))) return null;
    return [
      'swap',
      `回复自称 ${last.served}，请求的是 ${splitLine(line)?.model}（${swaps.length} 次）`,
    ];
  }

  /** A swap in the last quarter hour, and the anomalies of the last quarter that ended. */
  async anomaliesOf(line: string, now: number): Promise<[AnomalyKind, string][]> {
    const swap = await this.swapOf(line, now);
    return [...(swap ? [swap] : []), ...this.quarterAnomalies(line, quarterStart(now), now)];
  }

  /** Whether Magpie's ledger, which forgives aliases and relay renames, counts the swap too. */
  private async swapConfirmed(line: string, at: number, now: number) {
    const parts = splitLine(line);
    if (!parts) return false;
    const day = localDay(at);
    const key = `${line}\n${day}`;
    const cached = this.swapCache.get(key);
    if (cached && now - cached.at < SWAP_CACHE_MS) return cached.count > 0;
    let count: number;
    try {
      count = await this.admin.swapped(parts.provider, parts.model, day);
    } catch {
      // Without the ledger the name itself is the evidence; a check settles it.
      count = 1;
    }
    this.swapCache.set(key, { at: now, count });
    return count > 0;
  }

  /**
   * Notes anomalies into the current slot: a swap as soon as its reply is
   * logged, the other figures once a quarter, on the quarter just past.
   */
  private async watch(now: number) {
    const start = slotStart(now);
    const quarter = quarterStart(now - QUARTER_GRACE_MS);
    const swaps = [...this.pendingSwaps];
    this.pendingSwaps.clear();
    for (const line of swaps) {
      if (this.incidents.isQuarantined(line)) continue;
      const swap = await this.swapOf(line, now);
      if (swap) this.slots.addAnomaly(line, start, swap[0], swap[1], now);
    }
    for (const line of this.stats.activeLines(now, JUDGED_SPAN_MS)) {
      if (this.judgedQuarter.get(line) === quarter) continue;
      this.judgedQuarter.set(line, quarter);
      if (this.incidents.isQuarantined(line)) continue;
      for (const [kind, message] of this.quarterAnomalies(line, quarter, now))
        this.slots.addAnomaly(line, start, kind, message, now);
    }
  }

  /**
   * Whether a line still needs a probe in this slot for a need that arose at
   * `after`: none has reached a verdict since, and fewer than three ran.
   */
  private due(line: string, after: number) {
    const checks = this.log.between(line, after);
    if (checks.some((check) => checkOutcome(check) !== 'inconclusive')) return false;
    return checks.length < ATTEMPTS_PER_SLOT;
  }

  /** What a line needs in the current slot, if anything. */
  needs(line: string, now = this.now()): CheckTrigger | null {
    const start = slotStart(now);
    if (this.incidents.isQuarantined(line)) return this.due(line, start) ? 'retest' : null;
    const record = this.slots.get(line, start);
    const anomalyAt = record?.anomalyAt ? Date.parse(record.anomalyAt) : NaN;
    if (Number.isFinite(anomalyAt) && this.due(line, Math.max(start, anomalyAt))) return 'anomaly';
    const active = this.stats.lastSeen(line) >= now - this.activeWindowMs;
    if ((active || this.settings.get(line).always) && this.due(line, start)) return 'periodic';
    return null;
  }

  private async schedule(now: number) {
    const lines = new Set([
      ...this.stats.activeLines(now, this.activeWindowMs),
      ...this.settings
        .entries()
        .filter(([, setting]) => setting.always)
        .map(([line]) => line),
      ...this.incidents.listActive().map((incident) => incident.line),
      ...this.stats.activeLines(now, JUDGED_SPAN_MS),
    ]);
    await this.adopt([...lines]);
    for (const line of lines) {
      if (this.checking.has(line) || this.triggers.has(line)) continue;
      if (!this.judgeable(line)) continue;
      const trigger = this.needs(line, now);
      if (trigger) this.enqueue(line, trigger);
    }
  }

  private enqueue(line: string, trigger: CheckTrigger) {
    if (this.checking.has(line) || this.triggers.has(line)) return;
    this.triggers.set(line, trigger);
    this.queue.push(line);
  }

  private async drain() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped) {
        const line = this.queue.shift()!;
        const trigger = this.triggers.get(line) || 'periodic';
        this.triggers.delete(line);
        await this.check(line, trigger);
      }
    } finally {
      this.running = false;
    }
  }

  private plain(line: string, decision: string, error: string): LineCheck {
    return {
      at: new Date(this.now()).toISOString(),
      line,
      ok: false,
      decision,
      prediction: '',
      family: '',
      samples: 0,
      durationMs: 0,
      error,
    };
  }

  /** How many probes in a row have failed to reach a verdict in this slot. */
  private misses(line: string, now: number) {
    let count = 0;
    for (const check of this.log.between(line, slotStart(now)).reverse()) {
      if (checkOutcome(check) !== 'inconclusive') break;
      count++;
    }
    return count;
  }

  /** One check, shared by the scheduler and the page. */
  async check(line: string, trigger: CheckTrigger = 'manual'): Promise<LineCheck> {
    const parts = splitLine(line);
    if (!this.enabled) return this.plain(line, 'error', this.reason || 'Monitoring is off.');
    if (!parts) return this.plain(line, 'error', '线路格式无效');
    await this.adopt([line]);
    const expected = this.expected(line);
    if (!expected.length)
      return this.plain(line, 'unknown_model', '没有设置要匹配的指纹，无法判定');
    if (this.checking.has(line))
      return this.log.latest(line) || this.plain(line, 'busy', '这条线路正在检测');
    this.checking.add(line);
    const attempt = this.misses(line, this.now()) + 1;
    const incident = this.incidents.get(line);
    let lifted = false;
    let probeSpan: { to: number } | undefined;
    let result: ProbeResult;
    try {
      const detector = await this.detector();
      if (!detector) throw new Error('参考数据未加载，无法检测');
      if (incident?.owned) {
        await this.lift(incident);
        lifted = true;
      }
      const api = await this.apiFor(parts.provider, parts.model);
      probeSpan = this.probeWindow(line, this.now() - 1000, Number.POSITIVE_INFINITY);
      result = await fingerprint(
        detector,
        this.transport,
        { provider: parts.provider, model: parts.model, api, expected },
        AbortSignal.timeout(180_000),
      );
    } catch (error) {
      result = {
        ok: false,
        decision: 'error',
        prediction: '',
        predictionName: '',
        family: '',
        routeMismatch: false,
        samples: 0,
        durationMs: 0,
        error: this.admin.redact(error),
      };
    }
    let decision = result.decision;
    let ok = result.ok;
    let error = result.error;
    if (decision === 'route_mismatch')
      error ||= 'Magpie 把探针路由到了别的 provider/模型，本次不作判定';
    // An unsure verdict is retried at once; the last attempt of the slot stands.
    if (
      decision === 'scored' &&
      typeof result.probability === 'number' &&
      result.probability < MIN_PROBABILITY &&
      attempt < ATTEMPTS_PER_SLOT
    ) {
      decision = 'uncertain';
      ok = false;
    }
    const check: LineCheck = {
      at: new Date(this.now()).toISOString(),
      line,
      ok,
      decision,
      prediction: result.prediction,
      family: result.family,
      samples: result.samples,
      durationMs: result.durationMs,
      expected,
      trigger,
      ...(result.probability !== undefined ? { probability: result.probability } : {}),
      ...(result.candidates?.length ? { candidates: result.candidates } : {}),
      ...(error ? { error } : {}),
    };
    const outcome = checkOutcome(check);
    try {
      if (outcome === 'pass') {
        if (incident) {
          await this.incidents.release(line);
          void this.notify('线路已恢复', `${line} 复测通过，已恢复原来的模型范围。`);
        }
      } else if (outcome === 'mismatch') {
        if (!incident && this.settings.get(line).enforce === false)
          void this.notify('模型指纹不符（未隔离）', `${line}：${this.reasonText(check)}`);
        else await this.quarantine(line, check, incident);
      } else if (incident) {
        // A probe that reached no verdict says nothing: keep the line as it was.
        await this.requarantine(incident, check);
      }
    } catch (failure) {
      check.error = this.admin.redact(failure);
      // A quarantine write failed after the line was lifted: put the guard back.
      if (incident && lifted)
        await this.requarantine(incident, check).catch((retry) => {
          check.error = `${check.error}; 恢复隔离失败：${this.admin.redact(retry)}`;
        });
    } finally {
      if (probeSpan) probeSpan.to = this.now() + 15000;
      this.providerCache = null;
      this.checking.delete(line);
      await this.log.add(check);
    }
    // Retried at once, up to the slot's attempts.
    if (outcome === 'inconclusive' && !this.stopped && attempt < ATTEMPTS_PER_SLOT)
      this.enqueue(line, trigger);
    void this.drain();
    return check;
  }

  private findProvider(providers: AdminProvider[], id: string) {
    return providers.find((provider) => provider.id === id);
  }

  private offered(provider: AdminProvider, model?: string) {
    return [
      ...new Set([
        ...(provider.models || []).map((item) => item.id),
        ...Object.values(provider.accountModels || {}).flat(),
        ...(model ? [model] : []),
      ]),
    ];
  }

  /** The next slot's start: when a quarantined line is probed again. */
  private nextSlot() {
    return slotStart(this.now()) + SLOT_MS;
  }

  /** Turn the line off, by narrowing its accounts or, as a last resort, the provider. */
  private async quarantine(line: string, check: LineCheck, existing: Incident | undefined) {
    const parts = splitLine(line)!;
    const providers = await this.admin.providers();
    const provider = this.findProvider(providers, parts.provider);
    if (!provider) throw new Error(`Magpie 里找不到 provider ${parts.provider}`);
    const plan = planQuarantine(provider, parts.model);
    const owned = existing?.owned ?? !plan.alreadyOff;
    if (plan.kind === 'model' && !plan.alreadyOff) {
      const done: AllowSnapshot[] = [];
      try {
        for (const update of plan.updates) {
          await this.admin.setAccountModels(
            provider.id,
            update.ref,
            update.allow,
            this.offered(provider, parts.model),
          );
          done.push({
            ref: update.ref,
            allow: plan.snapshots.find((item) => item.ref === update.ref)?.allow ?? null,
          });
        }
      } catch (error) {
        // Never leave half a provider narrowed because one key refused.
        for (const snapshot of done.reverse())
          await this.admin
            .setAccountModels(
              provider.id,
              snapshot.ref,
              snapshot.allow || [],
              this.offered(provider, parts.model),
            )
            .catch(() => {});
        throw error;
      }
    } else if (plan.kind === 'provider' && !plan.alreadyOff && !provider.off) {
      await this.admin.providerOff(provider.id, this.offHours());
    }
    const reason = this.reasonText(check);
    const groups = await this.admin.groups().catch(() => [] as AdminGroup[]);
    const attempts: CheckAttempt[] = [
      ...(existing?.attempts || []),
      {
        at: check.at,
        ok: false,
        decision: check.decision,
        prediction: check.prediction,
        ...(check.error ? { error: check.error } : {}),
      },
    ];
    const retryAt = this.nextSlot();
    const incident: Incident = {
      id: existing?.id || crypto.randomUUID(),
      line,
      provider: parts.provider,
      model: parts.model,
      kind: plan.kind,
      reason,
      detail: check.error,
      decision: check.decision,
      prediction: check.prediction,
      createdAt: existing?.createdAt || new Date(this.now()).toISOString(),
      updatedAt: new Date(this.now()).toISOString(),
      retryAt: new Date(retryAt).toISOString(),
      cooldownMs: retryAt - this.now(),
      snapshots: plan.snapshots,
      offered: this.offered(provider, parts.model),
      owned,
      active: true,
      groupRefs: groupsUsing(groups, line).map((item) => item.group.ref || item.group.id),
      attempts,
    };
    await this.incidents.upsert(incident);
    if (!existing) void this.notify('模型指纹警告', `${line}：${reason}`);
    await this.warnDeadGroups(providers, groups, line);
  }

  private reasonText(check: LineCheck) {
    const against = (check.expected || []).join(' / ');
    if (check.decision === 'scored')
      return `指纹指向 ${check.prediction || '未知模型'}，不是 ${against || '期望的模型'}`;
    if (check.decision === 'partial') return '样本不完整，无法确认是期望的模型';
    if (check.decision === 'unscorable') return '回复不含可评分的数字序列';
    if (check.decision === 'not_model') return '回复序列不像任何参考模型';
    return `指纹检测未通过：${check.decision}`;
  }

  /** A provider stays off a little past its retest, so Magpie never turns it
   * back on by itself before the plugin has checked it again. */
  private offHours() {
    return (this.nextSlot() - this.now() + 15 * 60_000) / HOUR;
  }

  /** Put a quarantined line back to the exact allow list it had before. */
  private async lift(incident: Incident) {
    const providers = await this.admin.providers();
    const provider = this.findProvider(providers, incident.provider);
    if (!provider) throw new Error(`Magpie 里找不到 provider ${incident.provider}`);
    if (incident.kind === 'provider') {
      if (incident.owned && provider.off) await this.admin.providerOn(provider.id);
      return;
    }
    if (!incident.owned || incident.snapshots.length === 0) return;
    for (const update of planRestore(incident.snapshots))
      await this.admin.setAccountModels(
        provider.id,
        update.ref,
        update.allow,
        this.offered(provider, incident.model),
      );
  }

  /** After a retest that reached no verdict: the guard goes back on, the retest moves to the next slot. */
  private async requarantine(incident: Incident, check: LineCheck) {
    if (incident.owned) {
      const providers = await this.admin.providers();
      const provider = this.findProvider(providers, incident.provider);
      if (!provider) throw new Error(`Magpie 里找不到 provider ${incident.provider}`);
      if (incident.kind === 'provider' || !incident.snapshots.length) {
        if (!provider.off) await this.admin.providerOff(provider.id, this.offHours());
      } else if (!provider.off) {
        for (const snapshot of incident.snapshots) {
          const current = provider.accountModels?.[snapshot.ref.toLowerCase()];
          const base =
            current === undefined || !current.length
              ? this.offered(provider, incident.model)
              : current;
          const allow = base.filter((id) => !sameModel(id, incident.model));
          if (!allow.length) {
            await this.admin.providerOff(provider.id, this.offHours());
            break;
          }
          await this.admin.setAccountModels(
            provider.id,
            snapshot.ref,
            allow,
            this.offered(provider, incident.model),
          );
        }
      }
    }
    incident.attempts = [
      ...incident.attempts,
      {
        at: check.at,
        ok: false,
        decision: check.decision,
        ...(check.prediction ? { prediction: check.prediction } : {}),
        ...(check.error ? { error: check.error } : {}),
      },
    ];
    const retryAt = this.nextSlot();
    incident.retryAt = new Date(retryAt).toISOString();
    incident.cooldownMs = retryAt - this.now();
    incident.detail = check.error;
    await this.incidents.upsert(incident);
  }

  private async warnDeadGroups(providers: AdminProvider[], groups: AdminGroup[], line: string) {
    const off = new Set(
      providers.filter((provider) => provider.off).map((provider) => provider.id),
    );
    const index = groupIndex(groups);
    for (const { group } of groupsUsing(groups, line)) {
      const result = groupIsDead(
        group,
        index,
        (member) =>
          this.incidents.isQuarantined(member) || off.has(splitLine(member)?.provider || ''),
      );
      if (!result.dead) continue;
      const key = group.ref || group.id;
      const last = this.notifiedGroups.get(key) || 0;
      if (this.now() - last < 30 * 60 * 1000) continue;
      this.notifiedGroups.set(key, this.now());
      void this.notify(
        '路由组已无可用线路',
        `${key} 的 ${result.members.length} 个成员全部被隔离，请手动处理。`,
      );
    }
  }

  async release(line: string) {
    const incident = this.incidents.get(line);
    if (!incident) return { ok: false, error: '这条线路没有被隔离。' };
    if (incident.owned) {
      try {
        await this.lift(incident);
      } catch (error) {
        return { ok: false, error: this.admin.redact(error) };
      }
    }
    const released = await this.incidents.release(line);
    this.providerCache = null;
    if (released) void this.notify('线路已手动恢复', `${line} 已解除隔离。`);
    return { ok: true, incident: released };
  }

  private quarantineSpans(line: string, now: number): [number, number][] {
    const spans: [number, number][] = [];
    const active = this.incidents.get(line);
    if (active) spans.push([Date.parse(active.createdAt), now]);
    for (const incident of this.incidents.listRecent())
      if (incident.line === line && incident.restoredAt)
        spans.push([Date.parse(incident.createdAt), Date.parse(incident.restoredAt)]);
    return spans;
  }

  /** The last seven days in two-hour slots, oldest first, ending with the current one. */
  private strip(line: string, now: number): UptimeSlot[] {
    const end = slotStart(now) + SLOT_MS;
    const first = end - SLOT_COUNT * SLOT_MS;
    const spans = this.quarantineSpans(line, now);
    const checks = this.log.between(line, first);
    return Array.from({ length: SLOT_COUNT }, (_, index) => {
      const from = first + index * SLOT_MS;
      const to = from + SLOT_MS;
      const record = this.slots.get(line, from) || this.liveRecord(line, from);
      const inside = checks.filter((check) => {
        const at = Date.parse(check.at);
        return at >= from && at < to;
      });
      const slot = {
        tries: record?.tries || 0,
        failed: record?.failed || 0,
        canceled: record?.canceled || 0,
        ownTries: record?.ownTries || 0,
        ownFailed: record?.ownFailed || 0,
        ttft: record?.ttft ?? null,
        speed: record?.speed ?? null,
        hitRate: record && record.prompt > 0 ? record.cacheRead / record.prompt : null,
        checks: inside.length,
        passed: inside.filter((check) => checkOutcome(check) === 'pass').length,
        mismatched: inside.filter((check) => checkOutcome(check) === 'mismatch').length,
        quarantined: spans.some(([start, stop]) => start < to && stop > from),
        anomalies: Object.values(record?.anomalies || {}).filter(
          (item): item is string => typeof item === 'string',
        ),
      };
      return {
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        state: slotState(slot),
        ...slot,
      };
    });
  }

  /** The current slot before the tick has kept it. */
  private liveRecord(line: string, start: number) {
    const slot = this.stats.slot(line, start);
    if (!slot) return undefined;
    return {
      ...slot,
      ttft: median(slot.ttft),
      speed: median(slot.speed),
      anomalies: undefined as Partial<Record<AnomalyKind, string>> | undefined,
    };
  }

  private incidentView(line: string) {
    const incident = this.incidents.get(line);
    return incident
      ? {
          kind: incident.kind,
          reason: incident.reason,
          detail: incident.detail,
          createdAt: incident.createdAt,
          retryAt: incident.retryAt,
          attempts: incident.attempts.length,
          decision: incident.decision,
          prediction: incident.prediction,
          owned: incident.owned,
        }
      : null;
  }

  private lineView(line: string, now: number): LineView {
    const parts = splitLine(line)!;
    const lastSeen = this.stats.lastSeen(line);
    const current = this.slots.get(line, slotStart(now));
    const judged = quarterStart(now - QUARTER_GRACE_MS);
    return {
      line,
      provider: parts.provider,
      model: parts.model,
      active: lastSeen >= now - this.activeWindowMs,
      lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
      lastStatus: this.stats.lastStatus(line),
      recent: metrics(this.stats.window(line, judged - 2 * QUARTER_MS, judged)),
      recentFrom: new Date(judged - 2 * QUARTER_MS).toISOString(),
      recentTo: new Date(judged).toISOString(),
      week: metrics(this.stats.window(line, now - WEEK_MS, now, { own: true })),
      anomalies: Object.values(current?.anomalies || {}).filter(
        (item): item is string => typeof item === 'string',
      ),
      incident: this.incidentView(line),
      check: this.log.latest(line) || null,
    };
  }

  snapshot(): MonitorSnapshot {
    const now = this.now();
    const lines = new Set([
      ...this.stats.activeLines(now, WEEK_MS),
      ...this.incidents.listActive().map((incident) => incident.line),
    ]);
    return {
      enabled: this.enabled,
      ...(this.reason ? { reason: this.reason } : {}),
      usagePath: this.options.usagePath,
      adminReady: this.admin.enabled,
      bankReady: this.bankReady,
      startedAt: this.startedAt,
      lastTailAt: this.lastTailAt,
      ...(this.lastTailError ? { lastTailError: this.lastTailError } : {}),
      lines: [...lines].filter((line) => splitLine(line)).map((line) => this.lineView(line, now)),
      incidents: this.incidents.listActive(),
      checks: this.log.page({ limit: 50 }).checks,
    };
  }

  /**
   * A version of an expected model the last verdict pointed to instead, that
   * the bank has: the same name once dates and release numbers are off.
   */
  private suggestion(line: string, expected: string[]): string | null {
    const last = this.log
      .between(line, 0)
      .reverse()
      .find((check) => checkOutcome(check) !== 'inconclusive');
    if (!last || checkOutcome(last) !== 'mismatch' || !last.prediction) return null;
    const prediction = last.prediction;
    if (expected.some((model) => sameModel(model, prediction))) return null;
    const reference = this.bankRefs.get(normalizeModel(prediction));
    if (!reference) return null;
    const base = squash(bareModel(prediction));
    return expected.some((model) => squash(bareModel(model)) === base) ? reference.id : null;
  }

  private hiddenReason(
    line: string,
    provider: AdminProvider | undefined,
    providerMissing: boolean,
    now: number,
    setting: LineSetting = this.settings.get(line),
    providerHidden = this.settings.provider(splitLine(line)!.provider).hidden,
  ): HiddenReason | null {
    const incident = this.incidents.get(line);
    if (setting.hidden) return 'manual';
    if (providerHidden) return 'provider';
    if (setting.shown) return null;
    if (provider && decideOnly(provider)) return 'undetectable';
    if (incident) return null;
    if (providerMissing) return 'missing';
    if (provider?.off) return 'off';
    const recent = Math.max(
      this.stats.lastSeen(line),
      Date.parse(this.log.latest(line)?.at || '') || 0,
    );
    if (!setting.always && recent < now - WEEK_MS) return 'inactive';
    return null;
  }

  private async cachedProviders() {
    const now = this.now();
    if (this.providerCache && now - this.providerCache.at < PROVIDER_CACHE_MS)
      return this.providerCache.value;
    const value = await this.admin.providers();
    this.providerCache = { at: now, value };
    return value;
  }

  /** Every provider with its models, each model's state, settings and strip; hidden ones say why. */
  async overview(): Promise<Overview> {
    const now = this.now();
    let admin: AdminProvider[] = [];
    let providersError: string | undefined;
    if (this.enabled)
      try {
        admin = await this.cachedProviders();
      } catch (error) {
        providersError = this.admin.redact(error);
      }
    const found = new Map<string, { info?: AdminProvider; lines: Map<string, boolean> }>();
    const entry = (id: string) => {
      let item = found.get(id);
      if (!item) found.set(id, (item = { lines: new Map() }));
      return item;
    };
    for (const provider of admin) {
      const item = entry(provider.id);
      item.info = provider;
      for (const model of provider.models || [])
        if (model.on) item.lines.set(lineKey(provider.id, model.id), true);
    }
    const known = [
      ...this.stats.keys(),
      ...this.log.lines(),
      ...this.incidents.listActive().map((incident) => incident.line),
      ...this.settings.entries().map(([line]) => line),
    ];
    for (const line of known) {
      const parts = splitLine(line);
      if (!parts) continue;
      const item = entry(parts.provider);
      if (!item.lines.has(line)) item.lines.set(line, false);
    }
    const listed = this.enabled && !providersError;
    const visible: string[] = [];
    const reasons = new Map<string, HiddenReason | null>();
    for (const item of found.values())
      for (const line of item.lines.keys()) {
        const reason = this.hiddenReason(line, item.info, listed && !item.info, now);
        reasons.set(line, reason);
        if (!reason) visible.push(line);
      }
    await this.adopt(visible);
    const rank = (model: ModelView) =>
      model.incident ? 0 : model.active ? 1 : model.picked ? 2 : 3;
    const providers: ProviderView[] = [...found.entries()]
      .map(([id, item]) => {
        const models = [...item.lines.entries()]
          .map(([line, picked]) => this.modelView(line, picked, reasons.get(line) ?? null, now))
          .sort((a, b) => rank(a) - rank(b) || a.model.localeCompare(b.model));
        const shown = models.filter((model) => !model.hidden);
        const percents = shown
          .map((model) => model.uptime)
          .filter((value): value is number => value !== null);
        return {
          id,
          name: item.info?.name || id,
          off: Boolean(item.info?.off),
          missing: Boolean(listed && !item.info),
          hidden: Boolean(this.settings.provider(id).hidden),
          uptime: percents.length
            ? percents.reduce((sum, value) => sum + value, 0) / percents.length
            : null,
          slots: mergeSlots(shown.map((model) => model.slots)),
          models,
        };
      })
      .filter((provider) => provider.models.length);
    return {
      enabled: this.enabled,
      ...(this.reason ? { reason: this.reason } : {}),
      adminReady: this.admin.enabled,
      bankReady: this.bankReady,
      lastTailAt: this.lastTailAt,
      ...(this.lastTailError ? { lastTailError: this.lastTailError } : {}),
      ...(providersError ? { providersError } : {}),
      references: [...this.bankRefs.values()].sort((a, b) => a.id.localeCompare(b.id)),
      providers,
    };
  }

  private modelView(
    line: string,
    picked: boolean,
    hidden: HiddenReason | null,
    now: number,
  ): ModelView {
    const setting = this.settings.get(line);
    const expected = this.expected(line);
    const view = this.lineView(line, now);
    const slots = this.strip(line, now);
    const trigger = this.triggers.get(line);
    return {
      ...view,
      picked,
      expected,
      autoClaims: this.autoClaims(line),
      judgeable: expected.length > 0,
      suggestion: this.suggestion(line, expected),
      settings: {
        always: Boolean(setting.always),
        enforce: setting.enforce !== false,
        hidden: Boolean(setting.hidden),
      },
      hidden,
      uptime: slotPercent(slots),
      slots,
      queued: Boolean(trigger),
      checking: this.checking.has(line),
    };
  }

  /** Saves the user's choices for a line; every expected model must be in the bank. */
  async configure(
    line: string,
    patch: {
      expected?: string[] | string | null;
      always?: boolean;
      enforce?: boolean;
      hidden?: boolean;
    },
  ) {
    if (!splitLine(line)) throw new Error('线路格式无效');
    const next: Partial<LineSetting> = {};
    if (patch.expected !== undefined) {
      const list =
        patch.expected === null
          ? null
          : (Array.isArray(patch.expected) ? patch.expected : [patch.expected])
              .map((item) => String(item).trim())
              .filter(Boolean);
      if (list)
        for (const item of list)
          if (!this.bankRefs.has(normalizeModel(item))) throw new Error(`参考库没有 ${item}`);
      next.expected = list
        ? [...new Set(list.map((item) => this.bankRefs.get(normalizeModel(item))!.id))]
        : undefined;
    }
    if (patch.always !== undefined) next.always = Boolean(patch.always);
    if (patch.enforce !== undefined) next.enforce = Boolean(patch.enforce);
    if (patch.hidden === true) Object.assign(next, { hidden: true, shown: false });
    else if (patch.hidden === false)
      Object.assign(next, { hidden: false, shown: await this.hiddenByItself(line) });
    const before = this.expected(line).join('\n');
    const saved = await this.settings.set(line, next);
    if (patch.expected === null) await this.adopt([line]);
    // The verdict on screen was judged against the old list; judge again against the new one.
    if (patch.expected !== undefined && this.enabled && this.expected(line).join('\n') !== before)
      this.request([line], 'config');
    return { ...saved, expected: this.expected(line) };
  }

  /**
   * Hides or shows a provider. `all` with `hidden: false` shows every line of
   * it too: the ones hidden by hand and the ones hidden by themselves.
   */
  async configureProvider(id: string, patch: { hidden?: boolean; all?: boolean }) {
    if (!id || id.includes('/')) throw new Error('provider 无效');
    const saved = await this.settings.setProvider(id, { hidden: Boolean(patch.hidden) });
    if (!patch.hidden && patch.all) {
      const lines = new Set<string>();
      const admin = await this.cachedProviders().catch(() => [] as AdminProvider[]);
      for (const model of admin.find((item) => item.id === id)?.models || [])
        if (model.on) lines.add(lineKey(id, model.id));
      for (const line of [
        ...this.stats.keys(),
        ...this.log.lines(),
        ...this.settings.entries().map(([line]) => line),
      ])
        if (splitLine(line)?.provider === id) lines.add(line);
      const patches: [string, Partial<LineSetting>][] = [];
      for (const line of lines)
        if (this.settings.get(line).hidden || (await this.hiddenByItself(line)))
          patches.push([line, { hidden: false, shown: await this.hiddenByItself(line) }]);
      if (patches.length) await this.settings.setMany(patches);
    }
    return saved;
  }

  /** Whether a line would be hidden by itself, not by hand: off, gone, unused or not a chat model. */
  private async hiddenByItself(line: string) {
    const parts = splitLine(line);
    if (!parts) return false;
    let admin: AdminProvider[] | null = null;
    try {
      admin = await this.cachedProviders();
    } catch {
      admin = null;
    }
    const info = admin?.find((item) => item.id === parts.provider);
    const setting = this.settings.get(line);
    const reason = this.hiddenReason(
      line,
      info,
      Boolean(admin && !info),
      this.now(),
      { ...setting, hidden: false, shown: false },
      false,
    );
    return reason !== null;
  }

  /** A line's stored settings, as kept on disk. */
  settingsOf(line: string): LineSetting {
    return this.settings.get(line);
  }

  /** Queues a check and returns at once; the page follows it through the overview. */
  request(lines: string[], trigger: CheckTrigger = 'manual') {
    let queued = 0;
    for (const line of lines)
      if (splitLine(line) && this.judgeable(line) && !this.checking.has(line)) {
        this.enqueue(line, trigger);
        queued++;
      }
    void this.drain();
    return { queued };
  }

  checks(options: {
    line?: string;
    before?: string;
    until?: string;
    page?: number;
    limit?: number;
  }): CheckPage {
    return this.log.page(options);
  }
}

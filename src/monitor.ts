import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Api, Detector } from 'lmfpd-sdk';
import { CheckLog } from './check-log';
import { Connectivity } from './connectivity';
import { Gateway } from './gateway';
import { IncidentStore, type CheckAttempt, type Incident } from './incidents';
import { PassiveArchive } from './passive';
import { LineSettings, type LineSetting, type Policy, type MonitoringMode } from './line-settings';
import { LineStats, SLOT_MS, slotStart, type Sample, type WindowStats } from './line-stats';
import {
  allowOf,
  groupIndex,
  groupIsDead,
  groupsUsing,
  lineKey,
  claimedModel,
  normalizeModel,
  offeredOf,
  planQuarantine,
  refOf,
  routeOf,
  sameModel,
  splitLine,
  type LineParts,
} from './lines';
import {
  decideOnly,
  entryRef,
  MagpieAdmin,
  type AccountEntry,
  type AdminGroup,
  type AdminProvider,
} from './magpie-admin';
import {
  checkOutcome,
  restForCredit,
  mergeSlots,
  slotPercent,
  slotState,
  type CheckPage,
  type CheckTrigger,
  type ArchiveReason,
  type KeyView,
  type LineCheck,
  type LineMetrics,
  type LineView,
  type ModelView,
  type MonitorSnapshot,
  type Overview,
  type OverviewScope,
  type ProviderView,
  type ReferenceModel,
  type ReferenceView,
  type KeyRestView,
  type UptimeSlot,
} from './monitor-types';
import { notify as desktopNotify } from './notify';
import { fingerprint, ProbeTransport, type ProbeResult } from './probe';
import { readBankManifest } from './reference-bank';
import { listedAs } from './served';
import { SlotStore, type AnomalyKind } from './slot-store';
import { bareModel, median, squash } from './usage-metrics';
import { UsageTail, type UsageRow } from './usage-tail';

export type { LineCheck, LineView, MonitorSnapshot } from './monitor-types';

const APIS: Api[] = ['responses', 'chat_completions', 'messages'];
const HOUR = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR;
const SLOT_COUNT = WEEK_MS / SLOT_MS;

/**
 * Four cycles watch a line. The micro cycle reads every request as it is
 * logged. Model-name changes and cold misses can trigger an eligible check. The short cycle judges
 * each five minutes of the clock against the line's verified stretch, and
 * an anomaly checks it. The mid cycle checks a line in use once its last
 * verdict is twenty minutes old, so any check renews it. The slot (two
 * hours) checks a line set to be watched while no agent uses it, and
 * retests a quarantined one.
 */
export const SHORT_MS = 5 * 60_000;
/** A window is judged this long after it ends, so the requests that ended in it are logged. */
export const SHORT_GRACE_MS = 30_000;
/** Windows start on the clock's :00, :05, :10 … */
export const shortStart = (at: number) => Math.floor(at / SHORT_MS) * SHORT_MS;
export const MID_MS = 20 * 60_000;
/** How far back a line's last request may be for its windows to be judged. */
const JUDGED_SPAN_MS = 3 * SHORT_MS;
/** Cold misses (line-stats COLD) this many within this span check the line. */
export const COLD_RUN = { count: 2, spanMs: 10 * 60_000 };
/** A swap or a cold miss read this long after it ended (a restart reading the log) raises nothing. */
const MICRO_FRESH_MS = 10 * 60_000;
const PROVIDER_CACHE_MS = 15_000;
/** Probes for one need: a probe that fails, is misrouted or unsure is retried at once, twice. */
export const ATTEMPTS_PER_SLOT = 3;
/** Low-confidence rounds stay inconclusive even at the retry limit. */
export const MIN_PROBABILITY = 0.6;

/**
 * The verified stretch a window is judged against: the requests before the
 * line's last passing check, back through 40 minutes that had requests,
 * not past a mismatch, a quarantine or a day. Each service tier has its
 * own. A stretch short of samples takes in the stretches of the lines
 * that match the same fingerprint at the same tier, unless their week's
 * speed is more than a quarter off this line's.
 */
export const REFERENCE = {
  minutes: 40,
  lookbackMs: 24 * HOUR,
  minSamples: 10,
  poolSpread: 0.25,
};

/**
 * A window's anomaly: its median speed under the stretch's 5th percentile
 * or over its 95th, or its median first token over the 95th. A figure
 * needs three samples in the window and ten in the stretch.
 */
export const ANOMALY = {
  minWindow: 3,
  speedLow: 0.05,
  speedHigh: 0.95,
  ttftHigh: 0.95,
};

/** The key or account a line names, among Magpie's accounts list. */
export function findEntry(keys: AccountEntry[], parts: Pick<LineParts, 'provider' | 'ref'>) {
  const ref = parts.ref.toLowerCase();
  return keys.find(
    (entry) => entry.provider === parts.provider && entryRef(entry).toLowerCase() === ref,
  );
}

/**
 * Why a quarantined line is off for good under the policy, or null. Each
 * two-hour slot of `checks` (seven days) counts by its last verdict: bad
 * when it ended on a mismatch, judged when it had any verdict. The streak
 * is the bad slots in a row up to the latest; a pass breaks it, and the
 * share takes the lines that alternate. `now` is the slot of the verdict
 * being written, a mismatch.
 */
export function permanentReason(checks: LineCheck[], policy: Policy, now?: number) {
  const last = new Map<number, { at: number; bad: boolean }>();
  for (const check of checks) {
    const outcome = checkOutcome(check);
    if (outcome === 'inconclusive') continue;
    const at = Date.parse(check.at);
    const start = slotStart(at);
    const seen = last.get(start);
    if (!seen || at >= seen.at) last.set(start, { at, bad: outcome === 'mismatch' });
  }
  if (now !== undefined) last.set(now, { at: Number.POSITIVE_INFINITY, bad: true });
  const slots = [...last].sort((a, b) => a[0] - b[0]).map(([, slot]) => slot.bad);
  let streak = 0;
  for (let index = slots.length - 1; index >= 0 && slots[index]; index--) streak++;
  const bad = slots.filter(Boolean).length;
  if (policy.streak.on && streak >= policy.streak.count)
    return `连续 ${streak} 个检测过的时段指纹不符（上限 ${policy.streak.count}）`;
  if (
    policy.share.on &&
    slots.length >= Math.ceil(policy.share.coverage * SLOT_COUNT - 1e-9) &&
    bad / slots.length >= policy.share.share
  )
    return `7 天内 ${slots.length} 个检测过的时段里 ${bad} 个不符（${Math.round((bad / slots.length) * 100)}%，上限 ${Math.round(policy.share.share * 100)}%）`;
  return null;
}

/**
 * Magpie's rest on a line's key now, from the admin API's providers: the
 * key's own rest when it covers the whole key or this model. Accounts have
 * none in the admin API.
 */
export function restOf(
  providers: AdminProvider[] | null | undefined,
  line: { provider: string; ref: string; model: string },
  now: number,
): KeyRestView | null {
  const provider = providers?.find((item) => item.id.toLowerCase() === line.provider.toLowerCase());
  const key = provider?.keyList?.find((item) => item.id.toLowerCase() === line.ref.toLowerCase());
  const rest = key?.rest;
  if (!rest?.why) return null;
  if (rest.model && rest.model.toLowerCase() !== line.model.toLowerCase()) return null;
  const until = Date.parse(rest.until);
  if (Number.isFinite(until) && until <= now) return null;
  return {
    why: rest.why,
    status: rest.status,
    until: rest.until,
    ...(rest.by ? { by: rest.by } : {}),
    ...(rest.model ? { model: rest.model } : {}),
    ...(rest.error ? { error: rest.error } : {}),
  };
}

/** Inconclusive results that wait for the next scheduled cycle instead of retrying immediately. */
const ENDS_NEED = new Set([
  'no_credit',
  'resting',
  'partial',
  'unscorable',
  'not_model',
  'unreachable',
]);

/**
 * Failed probe requests as a person reads them: the same status and
 * error once, with a count. A detector retrying a refusal sends many.
 */
export function failureSummary(failures: { status: number | null; err?: string }[]) {
  const counts = new Map<string, number>();
  for (const item of failures) {
    const err = (item.err || '').replace(/\s*\(request id:[^)]*\)/gi, '').trim();
    const text = `${item.status ?? '—'}${err ? ` ${err}` : ''}`;
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  return [...counts].map(([text, count]) => (count > 1 ? `${text} ×${count}` : text)).join('；');
}

/** The value at a share of the sorted values (the nearest rank below). */
export function quantile(values: number[], share: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
}

interface Segment {
  ttft: number[];
  speed: number[];
  from: number;
  to: number;
}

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
  /** Whether the internet is reachable; tests pass their own. */
  online?: () => Promise<boolean>;
  /** How often the network is read, ms. */
  onlineMs?: number;
  /** How long after a probe its usage rows are read, so Magpie has written them. */
  probeSettleMs?: number;
}

interface MonitorDeps {
  detector: () => Promise<Detector | undefined>;
}

/** What Magpie says of providers and their keys, either null when it could not be read. */
interface Catalog {
  providers: AdminProvider[] | null;
  keys: AccountEntry[] | null;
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

const metrics = (window: WindowStats): LineMetrics => ({
  tries: window.tries,
  failed: window.failed,
  canceled: window.canceled,
  ttft: window.ttft,
  ttftN: window.ttftN,
  speed: window.speed,
  speedN: window.speedN,
  hitRate: window.hitRate,
  reasoning: window.reasoning,
});

const ms = (value: number) => `${Math.round(value)} ms`;
const tps = (value: number) => `${value.toFixed(1)} tok/s`;
const pct = (value: number) => `${Math.round(value * 100)}%`;

/**
 * Reads the gateway's usage log into per-line, per-slot records (Magpie's own
 * reading of each try) and fingerprints a line on the four cycles above.
 * Archive observations never issue requests or change provider settings.
 * Only a conclusive fingerprint mismatch can open a quarantine.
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
  private archive: PassiveArchive;
  private retries = new Set<string>();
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
  private keyCache: { at: number; value: AccountEntry[] } | null = null;
  private network: Connectivity;
  private reading: Promise<void> | null = null;
  private catalogAt = 0;
  private catalog = new Map<string, Api>();
  private queue: string[] = [];
  private triggers = new Map<string, CheckTrigger>();
  private running = false;
  private checking = new Set<string>();
  /** When the plugin's own probes ran, by provider/model: their usage rows are told apart by it. */
  private probeWindows = new Map<string, { from: number; to: number }[]>();
  /** The gateway key ids the probes' usage rows carry, learned from those rows. */
  private ownKeys = new Set<string>();
  private notifiedGroups = new Map<string, number>();
  /** The last short window judged, by line: its end. */
  private judgedWindow = new Map<string, number>();
  /** Lines with a reply that named another model since the micro cycle last ran: the latest. */
  private pendingSwaps = new Map<string, Sample>();
  /** Recent cold misses' ends, by line, and the lines with a run of them. */
  private coldMisses = new Map<string, number[]>();
  private pendingCold = new Set<string>();
  private microRunning = false;
  /** When an anomaly last showed, by line: it needs a check made after it. */
  private anomalyAt = new Map<string, number>();
  /** Unconfirmed names, remembered as aliases only after a passing check. */
  private swapNames = new Map<string, Set<string>>();
  /** Verified stretches already read, by line, tier and the check they end at. */
  private segments = new Map<string, Segment>();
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
    this.network = new Connectivity(dir, options.online);
    this.admin = new MagpieAdmin(options.gateway, options.adminKey);
    this.gateway = new Gateway(options.gateway, options.apiKey);
    this.transport = new ProbeTransport({ url: options.gateway, key: options.apiKey });
    this.archive = new PassiveArchive(
      join(dirname(options.usagePath), 'request-archive'),
      this.now,
      this.slots,
    );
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
    await this.network.load();
    for (const line of this.log.lines())
      for (const check of this.log.between(line, 0)) this.markProbe(check);
    await this.loadBank();
    // A retest that was cut off left its model on the key: take it out again.
    for (const incident of this.incidents.listActive())
      if (incident.lifted) await this.narrow(incident).catch(() => {});
  }

  start() {
    if (!this.enabled || this.stopped || this.timers.length) return;
    const tailTimer = setInterval(() => void this.poll(), this.options.tailMs ?? 2000);
    const tickTimer = setInterval(() => void this.tick(), this.options.tickMs ?? 15000);
    const netTimer = setInterval(() => void this.readNetwork(), this.options.onlineMs ?? 20000);
    tailTimer.unref?.();
    tickTimer.unref?.();
    netTimer.unref?.();
    this.timers.push(tailTimer, tickTimer, netTimer);
    // The whole log is read first, so the first tick judges on all of it.
    void this.poll()
      .then(() => {
        for (const span of this.network.list(this.now())) this.stats.forgive(span.from, span.to);
      })
      .then(() => this.readNetwork())
      .then(() => this.tick());
  }

  /** Whether the internet was reachable at the last reading. */
  get online() {
    return this.network.online;
  }

  /**
   * Reads the network. Offline, nothing is probed and failures count
   * nowhere; back online, the span's failures are forgiven and the lines
   * are scheduled again, so a missed check runs now.
   */
  async readNetwork() {
    if (!this.enabled || this.stopped) return;
    const now = this.now();
    const { changed, closed } = await this.network.poll(now);
    if (!this.network.online) this.stats.forgive(this.network.list(now).at(-1)!.from, now);
    if (closed) {
      this.stats.forgive(closed.from, closed.to);
      await this.schedule(this.now());
      void this.drain();
    }
    return changed;
  }

  /** One read of the usage log at a time: a probe's check reads it too. */
  private readLog() {
    if (!this.reading)
      this.reading = this.tail.poll().then(
        () => {
          this.reading = null;
        },
        () => {
          this.reading = null;
        },
      );
    return this.reading;
  }

  async stop() {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.transport.stop();
    await this.archive.stop();
    this.persistSlots();
    await this.slots.flush();
    await this.incidents.flush();
    await this.log.flush();
  }

  private async poll() {
    if (!this.enabled || this.stopped) return;
    await this.readLog();
    this.lastTailAt = new Date().toISOString();
    if (this.pendingSwaps.size || this.pendingCold.size) await this.micro();
  }

  private ingest(rows: UsageRow[]) {
    const now = this.now();
    for (const row of rows) {
      const taken = this.stats.ingest(row, this.isOwn(row, now), now);
      if (!taken) continue;
      if (!taken.sample.own && !row.handed_on) this.archive.track(row, taken.line);
      if (taken.sample.try.failed && this.network.covers(taken.sample.end, now)) {
        this.stats.forgive(taken.sample.end, taken.sample.end);
        continue;
      }
      if (taken.sample.end < now - MICRO_FRESH_MS) continue;
      const { line, sample } = taken;
      if (sample.swap) this.pendingSwaps.set(line, sample);
      if (sample.cold) {
        const run = (this.coldMisses.get(line) || []).filter(
          (end) => end >= sample.end - COLD_RUN.spanMs,
        );
        run.push(sample.end);
        this.coldMisses.set(line, run);
        if (run.length >= COLD_RUN.count) this.pendingCold.add(line);
      }
    }
  }

  /**
   * Model names and cold misses are signals only, never quarantine verdicts.
   */
  private async micro() {
    if (this.microRunning || this.stopped) return;
    this.microRunning = true;
    try {
      const now = this.now();
      const swaps = [...this.pendingSwaps];
      this.pendingSwaps.clear();
      for (const [line, sample] of swaps) await this.onSwap(line, sample, now).catch(() => {});
      const cold = [...this.pendingCold];
      this.pendingCold.clear();
      for (const line of cold) {
        const run = this.coldMisses.get(line) || [];
        this.coldMisses.delete(line);
        if (this.incidents.isQuarantined(line) || this.archived(line, await this.catalogNow(), now))
          continue;
        this.noteAnomaly(
          line,
          'cache',
          `同一会话里缓存连续冷掉 ${run.length} 次（${COLD_RUN.spanMs / 60_000} 分钟内）：上一条大半读自缓存，这一条几乎没有`,
          now,
        );
      }
      await this.schedule(now);
    } finally {
      this.microRunning = false;
    }
    void this.drain();
  }

  private noteAnomaly(line: string, kind: AnomalyKind, message: string, now: number) {
    this.slots.addAnomaly(line, slotStart(now), kind, message, now);
    this.anomalyAt.set(line, now);
  }

  private excluded(line: string) {
    const parts = splitLine(line);
    return (
      !parts ||
      !!this.settings.get(line).archived ||
      !!this.settings.provider(parts.provider).archived
    );
  }

  // Resolve per account, even for a provider mixing logins and API keys.
  // Unknown accounts are never eligible for unattended model traffic.
  private automatic(line: string, entry?: AccountEntry) {
    if (!entry || this.excluded(line) || this.settings.provider(entry.provider).passive)
      return false;
    return this.settings.provider(entry.provider).full === true || this.allowsAutomatic(entry);
  }

  private allowsAutomatic(entry: AccountEntry) {
    return (
      entry.kind === 'key' ||
      (entry.kind === 'account' && this.settings.policy().subscriptionProbes === true)
    );
  }

  /** A reply named another model: Magpie's rules, then the provider's own list of names. */
  private async onSwap(line: string, sample: Sample, now: number) {
    const parts = splitLine(line);
    const served = sample.served || '';
    if (!parts || !served || this.incidents.isQuarantined(line)) return;
    const name = squash(bareModel(served));
    if (this.settings.get(line).served?.includes(name)) return;
    const catalog = await this.catalogNow();
    if (this.archived(line, catalog, now)) return;
    const info = catalog.providers?.find((provider) => provider.id === parts.provider);
    const listed = Object.fromEntries(
      (info?.models || []).filter((model) => model.name).map((model) => [model.id, model.name!]),
    );
    if (listedAs(listed, parts.model, served)) return;
    const message = `回复自称 ${served}，请求的是 ${parts.model}`;
    this.noteAnomaly(line, 'swap', message, now);
    if (!this.automatic(line, catalog.keys ? findEntry(catalog.keys, parts) : undefined)) return;
    if (!this.judgeable(line) || this.settings.get(line).enforce === false)
      void this.notify('回复自称其他模型（未隔离）', `${line}：${message}`);
    if (!this.judgeable(line)) return;
    const names = this.swapNames.get(line) || new Set<string>();
    names.add(name);
    this.swapNames.set(line, names);
    this.enqueue(line, 'anomaly');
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
    const windows = this.probeWindows.get(`${row.provider}/${row.model}`) || [];
    if (!windows.some((window) => at >= window.from && at <= window.to)) return false;
    if (row.callerKeyId) this.ownKeys.add(row.callerKeyId);
    return true;
  }

  /** A probe of a line ran from `from` to `to`: its provider/model's rows then are the probe's. */
  private probeWindow(line: string, from: number, to: number) {
    const parts = splitLine(line);
    const window = { from, to };
    if (!parts) return window;
    const route = routeOf(parts);
    const list = this.probeWindows.get(route) || [];
    list.push(window);
    this.probeWindows.set(route, list);
    return window;
  }

  private markProbe(check: LineCheck) {
    const at = Date.parse(check.at);
    if (Number.isFinite(at) && check.durationMs)
      this.probeWindow(check.line, at - check.durationMs - 5000, at + 15000);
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
    const catalog = await this.catalogNow();
    this.watch(now, catalog);
    void this.archive.poll((line) => !this.archived(line, catalog, now));
    await this.schedule(now, catalog);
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

  /** The latest check of a line, whatever it came to: a check renews the windows after it. */
  private lastCheckAt(line: string) {
    const latest = this.log.latest(line);
    return latest ? Date.parse(latest.at) : 0;
  }

  /**
   * The verified stretch of a line at one tier: the requests that ended
   * before its last passing check, newest first, through REFERENCE.minutes
   * minutes that had requests, stopping at a mismatch, a quarantine or a
   * day before that check.
   */
  private segment(line: string, tier: string, now: number): Segment {
    const checks = this.log.between(line, 0, now + 1);
    let pass = -1;
    for (let index = checks.length - 1; index >= 0; index--)
      if (checkOutcome(checks[index]) === 'pass') {
        pass = index;
        break;
      }
    const empty = { ttft: [], speed: [], from: 0, to: 0 };
    if (pass < 0) return empty;
    const to = Date.parse(checks[pass].at);
    let stop = to - REFERENCE.lookbackMs;
    for (let index = pass - 1; index >= 0; index--)
      if (checkOutcome(checks[index]) === 'mismatch') {
        stop = Math.max(stop, Date.parse(checks[index].at));
        break;
      }
    for (const [from, until] of this.quarantineSpans(line, now))
      if (from < to) stop = Math.max(stop, Math.min(until, to));
    const key = `${line}\n${tier}\n${to}\n${stop}`;
    const cached = this.segments.get(key);
    if (cached) return cached;
    const picked = this.stats
      .samples(line)
      .filter(
        (sample) =>
          !sample.own &&
          sample.tier === tier &&
          sample.end > stop &&
          sample.end <= to &&
          sample.try.counted &&
          !sample.try.failed,
      )
      .sort((a, b) => b.end - a.end);
    const minutes = new Set<number>();
    const out: Segment = { ttft: [], speed: [], from: to, to };
    for (const sample of picked) {
      const minute = Math.floor(sample.end / 60_000);
      if (!minutes.has(minute) && minutes.size >= REFERENCE.minutes) break;
      minutes.add(minute);
      if (sample.try.ttft !== null) out.ttft.push(sample.try.ttft);
      if (sample.try.speed !== null) out.speed.push(sample.try.speed);
      out.from = sample.end;
    }
    if (this.segments.size > 2000) this.segments.clear();
    // The newest request in it may still be read in; keep only what cannot change.
    if (to < now - SHORT_GRACE_MS) this.segments.set(key, out);
    return out;
  }

  /** The week's median speed of a line at a tier, with enough samples to tell. */
  private weekSpeed(line: string, tier: string, now: number) {
    const week = this.stats.window(line, now - WEEK_MS, now, { tier });
    return week.speedN >= REFERENCE.minSamples ? week.speed : null;
  }

  /** The stretch a line's window at a tier is judged against, with the lines that filled it in. */
  reference(line: string, tier: string, now = this.now()) {
    const own = this.segment(line, tier, now);
    const out = { ...own, ttft: [...own.ttft], speed: [...own.speed], pooled: [] as string[] };
    if (own.ttft.length >= REFERENCE.minSamples && own.speed.length >= REFERENCE.minSamples)
      return out;
    const expected = new Set(this.expected(line).map(normalizeModel));
    if (!expected.size) return out;
    const mine = this.weekSpeed(line, tier, now);
    for (const other of this.stats.keys()) {
      if (other === line || this.incidents.isQuarantined(other)) continue;
      if (!this.expected(other).some((model) => expected.has(normalizeModel(model)))) continue;
      const theirs = this.weekSpeed(other, tier, now);
      if (mine !== null && theirs !== null && Math.abs(theirs / mine - 1) > REFERENCE.poolSpread)
        continue;
      const segment = this.segment(other, tier, now);
      if (!segment.ttft.length && !segment.speed.length) continue;
      out.ttft.push(...segment.ttft);
      out.speed.push(...segment.speed);
      if (!out.to || segment.to > out.to) out.to = segment.to;
      if (!out.from || segment.from < out.from) out.from = segment.from;
      out.pooled.push(other);
    }
    return out;
  }

  /** The speed and first-token anomalies of the window that ended at `to`, tier by tier. */
  windowAnomalies(line: string, to: number, now = to): [AnomalyKind, string][] {
    const from = to - SHORT_MS;
    const samples = this.stats
      .samples(line)
      .filter(
        (sample) =>
          !sample.own &&
          sample.end >= from &&
          sample.end < to &&
          sample.try.counted &&
          !sample.try.failed,
      );
    const found = new Map<AnomalyKind, string>();
    for (const tier of new Set(samples.map((sample) => sample.tier))) {
      const inTier = samples.filter((sample) => sample.tier === tier);
      const speed = inTier.flatMap((sample) =>
        sample.try.speed === null ? [] : [sample.try.speed],
      );
      const ttft = inTier.flatMap((sample) => (sample.try.ttft === null ? [] : [sample.try.ttft]));
      if (speed.length < ANOMALY.minWindow && ttft.length < ANOMALY.minWindow) continue;
      const reference = this.reference(line, tier, now);
      const where = `${tier ? `（${tier} 档）` : ''}`;
      const pooled = reference.pooled.length ? `，参考段并入 ${reference.pooled.join('、')}` : '';
      if (
        !found.has('speed') &&
        speed.length >= ANOMALY.minWindow &&
        reference.speed.length >= REFERENCE.minSamples
      ) {
        const value = median(speed)!;
        const low = quantile(reference.speed, ANOMALY.speedLow)!;
        const high = quantile(reference.speed, ANOMALY.speedHigh)!;
        if (value < low || value > high)
          found.set(
            'speed',
            `输出速度中位数 ${tps(value)}${where}，${value < low ? '低于' : '高于'}参考段 p5–p95（${tps(low)}–${tps(high)}，${reference.speed.length} 个样本${pooled}）`,
          );
      }
      if (
        !found.has('ttft') &&
        ttft.length >= ANOMALY.minWindow &&
        reference.ttft.length >= REFERENCE.minSamples
      ) {
        const value = median(ttft)!;
        const high = quantile(reference.ttft, ANOMALY.ttftHigh)!;
        if (value > high)
          found.set(
            'ttft',
            `首字延迟中位数 ${ms(value)}${where}，高于参考段 p95（${ms(high)}，${reference.ttft.length} 个样本${pooled}）`,
          );
      }
    }
    return [...found];
  }

  /**
   * The short cycle: each five-minute window of a line in use, judged once
   * after it ends, unless a check ran since it began.
   */
  private watch(now: number, catalog?: Catalog) {
    const end = shortStart(now - SHORT_GRACE_MS);
    for (const line of this.stats.activeLines(now, JUDGED_SPAN_MS)) {
      if (this.judgedWindow.get(line) === end || (catalog && this.archived(line, catalog, now)))
        continue;
      this.judgedWindow.set(line, end);
      if (this.incidents.isQuarantined(line) || this.checking.has(line)) continue;
      if (this.lastCheckAt(line) > end - SHORT_MS) continue;
      for (const [kind, message] of this.windowAnomalies(line, end, now))
        this.noteAnomaly(line, kind, message, now);
    }
  }

  /**
   * Whether a line still needs a probe for a need that arose at `after`:
   * none has reached a verdict since, and fewer than three ran.
   */
  private due(line: string, after: number) {
    const checks = this.log.between(line, after);
    if (
      checks.some(
        (check) => checkOutcome(check) !== 'inconclusive' || ENDS_NEED.has(check.decision),
      )
    )
      return false;
    return checks.length < ATTEMPTS_PER_SLOT;
  }

  /** When the line's last anomaly showed, from memory or from the current slot's record. */
  private anomalySince(line: string, now: number) {
    const record = this.slots.get(line, slotStart(now));
    const kept = record?.anomalyAt ? Date.parse(record.anomalyAt) : 0;
    return Math.max(this.anomalyAt.get(line) || 0, Number.isFinite(kept) ? kept : 0);
  }

  /** What a line needs now, if anything. */
  needs(line: string, now = this.now()): CheckTrigger | null {
    const start = slotStart(now);
    const incident = this.incidents.get(line);
    if (incident) {
      // Off for good: no retest of its own accord, unless set to always watch.
      if (incident.permanent && !this.settings.get(line).always) return null;
      return this.due(line, start) ? 'retest' : null;
    }
    const anomaly = this.anomalySince(line, now);
    if (anomaly > 0 && this.due(line, anomaly)) return 'anomaly';
    if (this.stats.lastSeen(line) >= now - this.activeWindowMs)
      return this.due(line, now - MID_MS + 1) ? 'periodic' : null;
    if (this.settings.get(line).always && this.due(line, start)) return 'periodic';
    return null;
  }

  private async schedule(now: number, current?: Catalog) {
    const lines = new Set([
      ...this.stats.activeLines(now, this.activeWindowMs),
      ...this.settings
        .entries()
        .filter(([, setting]) => setting.always)
        .map(([line]) => line),
      ...this.incidents.listActive().map((incident) => incident.line),
      ...this.anomalyAt.keys(),
    ]);
    await this.adopt([...lines]);
    // Offline, nothing could be probed: the needs stand until it is back.
    if (!this.network.online) return;
    const catalog = current ?? (await this.catalogNow());
    for (const line of lines) {
      if (this.checking.has(line) || this.triggers.has(line)) continue;
      if (!this.judgeable(line)) continue;
      if (this.archived(line, catalog, now)) continue;
      // Magpie refuses a pinned probe to a key it rests: none goes out until the rest lifts.
      const parts = splitLine(line);
      if (!parts || !catalog.keys || !this.automatic(line, findEntry(catalog.keys, parts)))
        continue;
      if (restOf(catalog.providers, parts, now)) continue;
      const trigger = this.needs(line, now);
      if (trigger) this.enqueue(line, trigger);
    }
  }

  /**
   * An archived line (by hand, with its provider, a provider off or gone, a
   * decision API, or unused for a week) gets nothing of its own accord: no
   * check, no anomaly check, no quarantine for a swap. Its usage is still
   * read, and a check by hand still runs. A quarantined line is archived only
   * by hand, so this plugin's own quarantines go on being retested.
   */
  private archived(line: string, catalog: Catalog, now: number) {
    if (!splitLine(line)) return true;
    return this.archiveReason(line, catalog, now) !== null;
  }

  private enqueue(line: string, trigger: CheckTrigger, retry = false) {
    if (this.checking.has(line)) return;
    if (this.triggers.has(line)) {
      if (trigger === 'manual' && !retry) {
        this.triggers.set(line, 'manual');
        this.retries.delete(line);
      }
      return;
    }
    if (retry) this.retries.add(line);
    this.triggers.set(line, trigger);
    this.queue.push(line);
  }

  private async drain() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped && this.network.online) {
        const line = this.queue.shift()!;
        const trigger = this.triggers.get(line) || 'periodic';
        this.triggers.delete(line);
        await this.check(line, trigger, this.retries.delete(line));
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

  /** Whether a round of this need so far failed upstream on every probe request. */
  private downBefore(line: string, attempt: number) {
    const run: LineCheck[] = [];
    for (const item of this.log.between(line, this.now() - MID_MS).reverse()) {
      if (checkOutcome(item) !== 'inconclusive' || run.length >= attempt - 1) break;
      run.push(item);
    }
    return run.some((item) => item.down);
  }

  /** How many probes in a row have failed to reach a verdict lately: this need's attempts so far. */
  private misses(line: string, now: number) {
    let count = 0;
    for (const check of this.log.between(line, now - MID_MS).reverse()) {
      if (checkOutcome(check) !== 'inconclusive') break;
      count++;
    }
    return count;
  }

  /** One check, shared by the scheduler and the page. */
  async check(line: string, trigger: CheckTrigger = 'manual', retry = false): Promise<LineCheck> {
    const parts = splitLine(line);
    if (!this.enabled) return this.plain(line, 'error', this.reason || 'Monitoring is off.');
    if (!parts) return this.plain(line, 'error', '线路格式无效');
    await this.adopt([line]);
    const expected = this.expected(line);
    if (!expected.length)
      return this.plain(line, 'unknown_model', '没有设置要匹配的指纹，无法判定');
    if (this.checking.has(line))
      return this.log.latest(line) || this.plain(line, 'busy', '这条线路正在检测');
    // Offline the probe could only fail: it waits, and no attempt is spent.
    if (!this.network.online) return this.plain(line, 'offline', '本机离线，联网后再检测');
    const manual = trigger === 'manual' && !retry;
    const entry = await this.entryOf(parts, true).catch(() => undefined);
    if (!manual && !this.automatic(line, entry)) return this.plain(line, 'skipped', '');
    const attempt = this.misses(line, this.now()) + 1;
    // While Magpie rests the key, a probe would only get its own refusal:
    // none is sent. After a round that failed upstream, the rest that
    // followed it makes the line unreachable.
    const providers = await this.admin.providers().catch(() => null);
    const automaticAtStart =
      this.automatic(line, entry) &&
      !this.archived(line, { providers, keys: entry ? [entry] : null }, this.now());
    const canAutomate = () => automaticAtStart && this.automatic(line, entry);
    if (!manual && !canAutomate()) return this.plain(line, 'skipped', '');
    const restNow = restOf(providers, parts, this.now());
    let skipped = '';
    if (restNow) {
      const credit = restForCredit(restNow);
      const until = new Date(restNow.until).toLocaleTimeString('zh-CN', { hour12: false });
      const text = `Magpie 正让这把 Key ${credit ? (restNow.why === 'credit' ? '余额不足' : '额度用尽') : '暂停'}（${restNow.status}，到 ${until}），暂停期间不发探针${restNow.error ? `：${restNow.error}` : ''}`;
      if (credit || !this.downBefore(line, attempt))
        return this.plain(line, credit ? 'no_credit' : 'resting', text);
      skipped = text;
    }
    if (this.checking.has(line)) return this.plain(line, 'busy', '');
    this.checking.add(line);
    const incident = this.incidents.get(line);
    let probeSpan: { from: number; to: number } | undefined;
    let result: ProbeResult;
    try {
      if (skipped) throw new Error(skipped);
      const detector = await this.detector();
      if (!detector) throw new Error('参考数据未加载，无法检测');
      if (!entry) throw new Error(`Magpie 里找不到 ${parts.provider} 的 Key ${parts.ref}`);
      // A pinned request is refused for a model the key's own list leaves
      // out: the model goes back on this key alone for the retest.
      const api = await this.apiFor(parts.provider, parts.model);
      if (this.stopped || (!manual && !canAutomate())) {
        this.checking.delete(line);
        return this.plain(line, 'skipped', '');
      }
      if (incident) await this.lift(incident);
      if (this.stopped || (!manual && !canAutomate())) {
        try {
          if (incident?.lifted) await this.narrow(incident);
        } finally {
          this.checking.delete(line);
        }
        return this.plain(line, 'skipped', '');
      }
      // Not before the previous round of this line ended: a retry must not read its rows.
      const previous = this.log.latest(line);
      const from = Math.max(this.now() - 1000, previous ? Date.parse(previous.at) : 0);
      probeSpan = this.probeWindow(line, from, Number.POSITIVE_INFINITY);
      result = await fingerprint(
        detector,
        this.transport,
        { provider: parts.provider, model: parts.model, api, expected, pin: entry.pin },
        AbortSignal.timeout(180_000),
        () => !this.stopped && (manual || canAutomate()),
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
    const tries = probeSpan ? await this.probeTries(parts, probeSpan.from) : [];
    const strays = tries.filter((item) => item.ref.toLowerCase() !== parts.ref.toLowerCase());
    const failures = tries.filter((item) => item.failed);
    if (decision === 'route_mismatch')
      error ||= 'Magpie 把探针路由到了别的 provider/模型，本次不作判定';
    else if (strays.length) {
      decision = 'route_mismatch';
      ok = false;
      error = `探针走到了别的 Key（${[...new Set(strays.map((item) => item.ref))].join('、')}），本次不作判定`;
    } else if (!ok && failures.length && !ENDS_NEED.has(decision)) {
      // A probe request that failed, at its start or mid-stream, says the
      // upstream broke, not what model it is: no verdict, retried.
      decision = 'error';
      error = `探针请求失败 ${failures.length}/${tries.length}：${failureSummary(failures)}`;
    }
    let down = false;
    if (!ok && decision === 'error') {
      // Magpie's word on the key, read after the probe: a failure while it
      // rests the key for credit or quota is not counted, and one it
      // answered itself for a resting key never went out.
      const rest = restOf(await this.admin.providers().catch(() => null), parts, this.now());
      const local =
        Boolean(skipped) ||
        (!tries.length &&
          Boolean(result.requests?.length) &&
          result.requests!.every((item) => item.status === 429));
      if (rest && restForCredit(rest)) {
        decision = 'no_credit';
        error = `Magpie 标记这把 Key ${rest.why === 'credit' ? '余额不足' : '额度用尽'}（${rest.status}），本次不计：${error || rest.error || ''}`;
      } else if (rest && local) {
        decision = 'resting';
        error = `Magpie 正让这把 Key 暂停（${rest.status}，到 ${new Date(rest.until).toLocaleTimeString('zh-CN', { hour12: false })}），探针没有发出：${rest.error || ''}`;
      } else if (tries.length && failures.length === tries.length) down = true;
      if (decision === 'resting' || down) {
        // Unreachable: every round of this need failed upstream, through the
        // slot's attempts, or failed and then got the key rested by Magpie.
        const run: LineCheck[] = [];
        for (const item of this.log.between(line, this.now() - MID_MS).reverse()) {
          if (checkOutcome(item) !== 'inconclusive' || run.length >= attempt - 1) break;
          run.push(item);
        }
        const rounds = [...run, { decision, down }];
        const allDown = rounds.every((item) => item.down || item.decision === 'resting');
        const anyDown = rounds.some((item) => item.down);
        if (allDown && anyDown && (decision === 'resting' || attempt >= ATTEMPTS_PER_SLOT)) {
          const reason = decision === 'resting' ? error : '';
          decision = 'unreachable';
          error = `${failures.length ? `探针请求全部失败：${failureSummary(failures)}` : reason}（本时段 ${rounds.length} 轮都没有成功）`;
        }
      }
    }
    // An exhausted retry budget does not make weak evidence stronger.
    if (
      decision === 'scored' &&
      !result.settled &&
      (!result.prediction ||
        typeof result.probability !== 'number' ||
        !Number.isFinite(result.probability) ||
        result.probability < MIN_PROBABILITY)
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
      ...(result.requests?.length ? { requests: result.requests } : {}),
      ...(result.sampleStates?.length ? { sampleStates: result.sampleStates } : {}),
      ...(tries.length
        ? {
            tries: tries.map((item) => ({
              status: item.status,
              ok: !item.failed,
              ...(item.err ? { err: item.err } : {}),
              ...(item.out !== null ? { out: item.out } : {}),
            })),
          }
        : {}),
      ...(down ? { down } : {}),
      ...(error ? { error } : {}),
    };
    const outcome = checkOutcome(check);
    try {
      if (!canAutomate()) {
        // A manual exception authorizes this round only, not account changes.
        if (incident?.lifted) await this.narrow(incident);
      } else if (outcome === 'pass') {
        const names = this.swapNames.get(line);
        this.swapNames.delete(line);
        if (names?.size)
          // The fingerprint is the verdict: the name it answered under is this line's own.
          await this.settings.set(line, {
            served: [...new Set([...(this.settings.get(line).served || []), ...names])],
          });
        if (incident) {
          // Lifted for the retest already: it stays as it was before the incident.
          if (!incident.lifted) await this.restore(incident);
          await this.incidents.release(line);
          void this.notify('线路已恢复', `${this.lineName(line)} 复测通过，已恢复。`);
        }
      } else if (outcome === 'mismatch') {
        if (!incident && this.settings.get(line).enforce === false)
          void this.notify(
            '模型指纹不符（未隔离）',
            `${this.lineName(line)}：${this.reasonText(check)}`,
          );
        else await this.quarantine(line, check, incident);
      } else if (incident) {
        // A probe that reached no verdict says nothing: the guard goes back on.
        await this.requarantine(incident, check);
      }
    } catch (failure) {
      check.error = this.admin.redact(failure);
      if (incident?.lifted)
        await this.narrow(incident).catch((retry) => {
          check.error = `${check.error}; 恢复隔离失败：${this.admin.redact(retry)}`;
        });
    } finally {
      if (probeSpan) probeSpan.to = this.now() + 15000;
      this.providerCache = null;
      this.keyCache = null;
      this.checking.delete(line);
      await this.log.add(check);
    }
    // Retried at once, up to the slot's attempts.
    if (
      canAutomate() &&
      outcome === 'inconclusive' &&
      !ENDS_NEED.has(check.decision) &&
      !this.stopped &&
      attempt < ATTEMPTS_PER_SLOT
    )
      this.enqueue(line, trigger, true);
    void this.drain();
    return check;
  }

  /**
   * The probe's own tries of a provider/model since `from`, read from the
   * usage log as Magpie wrote them: which key each went through and whether
   * it failed, at its start or mid-stream.
   */
  private async probeTries(parts: LineParts, from: number) {
    await Bun.sleep(this.options.probeSettleMs ?? 500);
    await this.readLog();
    const out: {
      ref: string;
      status: number | null;
      failed: boolean;
      err?: string;
      out: number | null;
    }[] = [];
    for (const key of this.stats.keys()) {
      const other = splitLine(key);
      if (!other || other.provider !== parts.provider || other.model !== parts.model) continue;
      for (const sample of this.stats.samples(key))
        if (sample.own && sample.at >= from && !sample.try.canceled)
          out.push({
            ref: other.ref,
            status: sample.status,
            failed: sample.try.failed,
            ...(sample.err ? { err: sample.err } : {}),
            out: sample.out,
          });
    }
    return out;
  }

  private findProvider(providers: AdminProvider[], id: string) {
    return providers.find((provider) => provider.id === id);
  }

  /** The key or account a line goes through, from Magpie's accounts list. */
  private async entryOf(parts: LineParts, fresh = false): Promise<AccountEntry | undefined> {
    if (fresh) this.keyCache = null;
    const keys = await this.cachedKeys();
    return findEntry(keys, parts);
  }

  /** A line as a person reads it: provider · key · model. */
  private lineName(line: string) {
    const parts = splitLine(line);
    if (!parts) return line;
    const entry = this.keyCache ? findEntry(this.keyCache.value, parts) : undefined;
    return `${parts.provider} · ${entry?.label || parts.ref} · ${parts.model}`;
  }

  /** The next slot's start: when a quarantined line is probed again. */
  private nextSlot() {
    return slotStart(this.now()) + SLOT_MS;
  }

  /** A key or provider stays off a little past its retest, so Magpie never turns it on first. */
  private offHours(incident: Pick<Incident, 'permanent'>) {
    if (incident.permanent) return 0;
    return (this.nextSlot() - this.now() + 15 * 60_000) / HOUR;
  }

  /** An account's agent, as login/off takes it. */
  private agentOf(provider: AdminProvider, ref: string) {
    return provider.account?.logins?.find((login) => login.user?.toLowerCase() === ref)?.agent;
  }

  /**
   * Takes the line out of its key alone: the model off the key's allow
   * list, or the key off when the model was all it served. The provider is
   * switched off only when that key is its only one, so nothing else of it
   * is lost. Nothing written, nothing quarantined.
   */
  private async quarantine(line: string, check: LineCheck, existing: Incident | undefined) {
    const parts = splitLine(line)!;
    const attempt: CheckAttempt = {
      at: check.at,
      ok: false,
      decision: check.decision,
      ...(check.prediction ? { prediction: check.prediction } : {}),
      ...(check.error ? { error: check.error } : {}),
    };
    const reason = this.reasonText(check);
    if (existing) {
      existing.reason = reason;
      existing.detail = check.error;
      existing.decision = check.decision;
      existing.prediction = check.prediction;
      existing.attempts = [...existing.attempts, attempt];
      this.makePermanent(existing);
      await this.narrow(existing);
      this.schedule_(existing);
      await this.incidents.upsert(existing);
      return;
    }
    const providers = await this.admin.providers();
    const provider = this.findProvider(providers, parts.provider);
    if (!provider) throw new Error(`Magpie 里找不到 provider ${parts.provider}`);
    const entry = await this.entryOf(parts, true);
    if (!entry) throw new Error(`Magpie 里找不到 ${parts.provider} 的 Key ${parts.ref}`);
    const plan = planQuarantine(provider, parts.ref, parts.model, entry.models || []);
    if (plan.alreadyOff || (plan.kind === 'key' && !entry.on)) return;
    const groups = await this.admin.groups().catch(() => [] as AdminGroup[]);
    if (!this.automatic(line, entry) || this.settings.get(line).enforce === false) return;
    const incident: Incident = {
      id: crypto.randomUUID(),
      line,
      provider: parts.provider,
      ref: parts.ref,
      model: parts.model,
      kind: plan.kind,
      reason,
      detail: check.error,
      decision: check.decision,
      prediction: check.prediction,
      createdAt: new Date(this.now()).toISOString(),
      updatedAt: new Date(this.now()).toISOString(),
      retryAt: '',
      cooldownMs: 0,
      snapshot: plan.snapshot,
      offered: offeredOf(provider, parts.model, ...(entry.models || [])),
      ...(entry.kind === 'account' ? { agent: this.agentOf(provider, parts.ref) } : {}),
      active: true,
      groupRefs: groupsUsing(groups, line).map((item) => item.group.ref || item.group.id),
      attempts: [attempt],
    };
    this.makePermanent(incident);
    if (plan.kind === 'model')
      await this.admin.setAccountModels(provider.id, parts.ref, plan.allow, incident.offered);
    else incident.kind = await this.keyOff(provider, incident);
    this.schedule_(incident);
    await this.incidents.upsert(incident);
    void this.notify(
      '模型指纹警告',
      `${this.lineName(line)}：${reason}${incident.permanent ? '（已永久隔离）' : ''}`,
    );
    await this.warnDeadGroups(providers, groups, line);
  }

  /** When the next retest is due; none for one off for good. */
  private schedule_(incident: Incident) {
    const retryAt = this.nextSlot();
    incident.retryAt = incident.permanent ? '' : new Date(retryAt).toISOString();
    incident.cooldownMs = incident.permanent ? 0 : retryAt - this.now();
  }

  /** Switches the key (or account) off; its provider when Magpie refuses because it is the only key. */
  private async keyOff(provider: AdminProvider, incident: Incident): Promise<Incident['kind']> {
    const hours = this.offHours(incident);
    if (incident.agent) {
      await this.admin.loginOff(incident.agent, incident.ref, hours);
      return 'key';
    }
    try {
      await this.admin.keyOff(provider.id, incident.ref, hours);
      return 'key';
    } catch (error) {
      if (!/only key/i.test(String(error))) throw error;
      await this.admin.providerOff(provider.id, hours);
      return 'provider';
    }
  }

  /**
   * The policy's verdict on a quarantined line: off for good once it had
   * enough bad slots, or too large a share of them, in seven days. Never
   * for a line set to always watch.
   */
  private makePermanent(incident: Incident) {
    if (incident.permanent || this.settings.get(incident.line).always) return;
    const reason = permanentReason(
      this.log.between(incident.line, this.now() - WEEK_MS, this.now() + 1),
      this.settings.policy(),
      // The verdict being written now is not in the log yet.
      slotStart(this.now()),
    );
    if (reason) {
      incident.permanent = { at: new Date(this.now()).toISOString(), reason };
      void this.notify('线路已永久隔离', `${this.lineName(incident.line)}：${reason}`);
    }
  }

  private reasonText(check: LineCheck) {
    const against = (check.expected || []).join(' / ');
    if (check.decision === 'scored')
      return `指纹指向 ${check.prediction || '未知模型'}，不是 ${against || '期望的模型'}`;
    return `指纹检测未通过：${check.decision}`;
  }

  /** The model back on its key for a retest (or the key or provider on), marked so a crash narrows it again. */
  private async lift(incident: Incident) {
    if (incident.lifted) return;
    incident.lifted = true;
    await this.incidents.upsert(incident);
    await this.restore(incident);
  }

  /** What the key served before the incident, exactly. */
  private async restore(incident: Incident) {
    if (incident.kind === 'model')
      await this.admin.setAccountModels(
        incident.provider,
        incident.ref,
        incident.snapshot.allow ? [...incident.snapshot.allow] : [],
        incident.offered,
      );
    else if (incident.kind === 'key') {
      if (incident.agent) await this.admin.loginOn(incident.agent, incident.ref);
      else await this.admin.keyOn(incident.provider, incident.ref);
    } else await this.admin.providerOn(incident.provider);
  }

  /** The guard back on after a retest: the model off the key's list as it is now, or the key or provider off. */
  private async narrow(incident: Incident) {
    const providers = await this.admin.providers();
    const provider = this.findProvider(providers, incident.provider);
    if (!provider) throw new Error(`Magpie 里找不到 provider ${incident.provider}`);
    if (incident.kind === 'model') {
      const current = allowOf(provider, incident.ref);
      const base = current ?? incident.snapshot.allow ?? incident.offered;
      const allow = base.filter((id) => !sameModel(id, incident.model));
      if (allow.length)
        await this.admin.setAccountModels(provider.id, incident.ref, allow, incident.offered);
      else incident.kind = await this.keyOff(provider, incident);
    } else if (incident.kind === 'key') await this.keyOff(provider, incident);
    else await this.admin.providerOff(provider.id, this.offHours(incident));
    if (incident.lifted) {
      incident.lifted = false;
      await this.incidents.upsert(incident);
    }
  }

  /** After a retest that reached no verdict: the guard goes back on, the retest moves to the next slot. */
  private async requarantine(incident: Incident, check: LineCheck) {
    await this.narrow(incident);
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
    this.schedule_(incident);
    incident.detail = check.error;
    await this.incidents.upsert(incident);
  }

  private async warnDeadGroups(providers: AdminProvider[], groups: AdminGroup[], line: string) {
    const off = new Set(
      providers.filter((provider) => provider.off).map((provider) => provider.id),
    );
    const index = groupIndex(groups);
    const known = [
      ...new Set([...this.stats.keys(), ...this.incidents.listActive().map((item) => item.line)]),
    ];
    // A member (provider/model) is dead when its provider is off, or every key it was seen through is quarantined.
    const dead = (member: string) => {
      const at = member.indexOf('/');
      if (off.has(at > 0 ? member.slice(0, at) : member)) return true;
      const lines = known.filter((item) => {
        const parts = splitLine(item);
        return parts && sameModel(routeOf(parts), member);
      });
      return lines.length > 0 && lines.every((item) => this.incidents.isQuarantined(item));
    };
    for (const { group } of groupsUsing(groups, line)) {
      const result = groupIsDead(group, index, dead);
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
    try {
      await this.restore(incident);
    } catch (error) {
      return { ok: false, error: this.admin.redact(error) };
    }
    const released = await this.incidents.release(line);
    this.providerCache = null;
    this.keyCache = null;
    if (released) void this.notify('线路已手动恢复', `${this.lineName(line)} 已解除隔离。`);
    return { ok: true, incident: released };
  }

  /**
   * Quarantine spans of a line. A span ends when the line went off for good:
   * from then on nothing is sent to it, so its slots are gray, not black,
   * unless a check by hand finds it out again.
   */
  private quarantineSpans(line: string, now: number): [number, number][] {
    const spans: [number, number][] = [];
    const until = (incident: Incident, end: number) =>
      incident.permanent ? Math.min(Date.parse(incident.permanent.at), end) : end;
    const active = this.incidents.get(line);
    if (active) spans.push([Date.parse(active.createdAt), until(active, now)]);
    for (const incident of this.incidents.listRecent())
      if (incident.line === line && incident.restoredAt)
        spans.push([
          Date.parse(incident.createdAt),
          until(incident, Date.parse(incident.restoredAt)),
        ]);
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
        ...(record && 'observed' in record && record.observed ? { observed: record.observed } : {}),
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
          ...(incident.permanent ? { permanent: incident.permanent } : {}),
        }
      : null;
  }

  private lineView(line: string, now: number): LineView {
    const parts = splitLine(line)!;
    const lastSeen = this.stats.lastSeen(line);
    const current = this.slots.get(line, slotStart(now));
    const judged = shortStart(now - SHORT_GRACE_MS);
    return {
      line,
      provider: parts.provider,
      ref: parts.ref,
      model: parts.model,
      active: lastSeen >= now - this.activeWindowMs,
      lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
      lastStatus: this.stats.lastStatus(line),
      recent: metrics(this.stats.window(line, judged - SHORT_MS, judged)),
      recentFrom: new Date(judged - SHORT_MS).toISOString(),
      recentTo: new Date(judged).toISOString(),
      reference: this.referenceView(line, now),
      week: metrics(this.stats.window(line, now - WEEK_MS, now, { own: true })),
      anomalies: Object.values(current?.anomalies || {}).filter(
        (item): item is string => typeof item === 'string',
      ),
      incident: this.incidentView(line),
      check: this.log.latest(line) || null,
    };
  }

  /** The stretch the line's latest tier is judged against, for the page. */
  private referenceView(line: string, now: number): ReferenceView | null {
    const samples = this.stats.samples(line);
    let tier = '';
    for (let index = samples.length - 1; index >= 0; index--)
      if (!samples[index].own) {
        tier = samples[index].tier;
        break;
      }
    const reference = this.reference(line, tier, now);
    if (!reference.ttft.length && !reference.speed.length) return null;
    return {
      tier,
      from: new Date(reference.from).toISOString(),
      to: new Date(reference.to).toISOString(),
      ttftN: reference.ttft.length,
      speedN: reference.speed.length,
      ttftHigh: quantile(reference.ttft, ANOMALY.ttftHigh),
      speedLow: quantile(reference.speed, ANOMALY.speedLow),
      speed: quantile(reference.speed, 0.5),
      speedHigh: quantile(reference.speed, ANOMALY.speedHigh),
      pooled: reference.pooled,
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

  /**
   * Why a line is archived, or null. A line set by hand comes first; then a
   * provider that cannot be checked; a quarantined line stays in the main
   * list; then a provider or key gone from Magpie or switched off, and a
   * week unused.
   */
  private archiveReason(
    line: string,
    catalog: Catalog,
    now: number,
    setting: LineSetting = this.settings.get(line),
    providerArchived = this.settings.provider(splitLine(line)!.provider).archived,
  ): ArchiveReason | null {
    const parts = splitLine(line)!;
    const provider = catalog.providers?.find((item) => item.id === parts.provider);
    const entry = catalog.keys ? findEntry(catalog.keys, parts) : undefined;
    if (setting.archived) return 'manual';
    if (providerArchived) return 'provider';
    if (setting.kept) return null;
    if (provider && decideOnly(provider)) return 'undetectable';
    if (this.incidents.get(line)) return null;
    if (catalog.providers && !provider) return 'missing';
    if (provider?.off) return 'off';
    if (catalog.keys && provider && !entry) return 'missing';
    if (entry && !entry.on) return 'off';
    const recent = Math.max(
      this.stats.lastSeen(line),
      Date.parse(this.log.latest(line)?.at || '') || 0,
    );
    if (
      !setting.always &&
      recent < now - WEEK_MS &&
      this.slots.latestObserved(line) < now - WEEK_MS
    )
      return 'inactive';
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

  private async cachedKeys() {
    const now = this.now();
    if (this.keyCache && now - this.keyCache.at < PROVIDER_CACHE_MS) return this.keyCache.value;
    const value = await this.admin.accounts();
    this.keyCache = { at: now, value };
    return value;
  }

  /** Providers and keys as Magpie has them now, each null when it could not be read. */
  private async catalogNow(): Promise<Catalog> {
    const [providers, keys] = await Promise.all([
      this.cachedProviders().catch(() => null),
      this.cachedKeys().catch(() => null),
    ]);
    return { providers, keys };
  }

  /** The lines Magpie offers now: each key of each provider, by the models ticked and the key serves. */
  private offeredLines(catalog: Catalog, only?: string) {
    const out: string[] = [];
    for (const provider of catalog.providers || []) {
      if (only && provider.id !== only) continue;
      const picked = (provider.models || []).filter((model) => model.on).map((model) => model.id);
      for (const entry of (catalog.keys || []).filter((item) => item.provider === provider.id)) {
        const served = entry.models ? new Set(entry.models) : null;
        for (const model of picked)
          if (!served || served.has(model)) out.push(lineKey(provider.id, entryRef(entry), model));
      }
    }
    return out;
  }

  /** Every provider, each key and its models, each model's state, settings and strip; archived ones say why. */
  async overview(scope: OverviewScope = 'all'): Promise<Overview> {
    const now = this.now();
    let catalog: Catalog = { providers: null, keys: null };
    let providersError: string | undefined;
    if (this.enabled) {
      try {
        catalog.providers = await this.cachedProviders();
      } catch (error) {
        providersError = this.admin.redact(error);
      }
      catalog.keys = await this.cachedKeys().catch(() => null);
    }
    const found = new Map<string, { info?: AdminProvider; lines: Map<string, boolean> }>();
    const entry = (id: string) => {
      let item = found.get(id);
      if (!item) found.set(id, (item = { lines: new Map() }));
      return item;
    };
    for (const provider of catalog.providers || []) entry(provider.id).info = provider;
    for (const line of this.offeredLines(catalog))
      entry(splitLine(line)!.provider).lines.set(line, true);
    const known = [
      ...this.stats.keys(),
      ...this.slots.lines().filter((line) => this.slots.latestObserved(line) >= now - WEEK_MS),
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
    const visible: string[] = [];
    const reasons = new Map<string, ArchiveReason | null>();
    for (const item of found.values())
      for (const line of item.lines.keys()) {
        const reason = this.archiveReason(line, catalog, now);
        reasons.set(line, reason);
        if (!reason) visible.push(line);
      }
    await this.adopt(visible);
    const inScope = (line: string) =>
      scope === 'all' ||
      (scope === 'main' ? !reasons.get(line) : scope === 'archive' && Boolean(reasons.get(line)));
    const rank = (model: ModelView) =>
      model.incident ? 0 : model.active ? 1 : model.picked ? 2 : 3;
    const byProvider = new Map<string, AccountEntry[]>();
    for (const entry of catalog.keys || []) {
      const entries = byProvider.get(entry.provider);
      if (entries) entries.push(entry);
      else byProvider.set(entry.provider, [entry]);
    }
    const keysOf = (id: string) => byProvider.get(id) ?? [];
    const providers: ProviderView[] =
      scope === 'none'
        ? []
        : [...found.entries()]
            .map(([id, item]) => {
              const models = [...item.lines.entries()]
                .filter(([line]) => inScope(line))
                .map(([line, picked]) =>
                  this.modelView(line, picked, reasons.get(line) ?? null, now, catalog),
                )
                .sort(
                  (a, b) =>
                    a.keyLabel.localeCompare(b.keyLabel) ||
                    rank(a) - rank(b) ||
                    a.model.localeCompare(b.model),
                );
              const counted =
                scope === 'archive' ? models : models.filter((model) => !model.archived);
              const slots = mergeSlots(counted.map((model) => model.slots));
              const refs = new Set(models.map((model) => model.ref.toLowerCase()));
              const keys: KeyView[] = [];
              for (const key of keysOf(id))
                if (refs.delete(entryRef(key).toLowerCase()))
                  keys.push({
                    ref: entryRef(key),
                    label: key.label,
                    kind: key.kind,
                    on: key.on,
                    missing: false,
                  });
              for (const model of models)
                if (refs.delete(model.ref.toLowerCase()))
                  keys.push({
                    ref: model.ref,
                    label: model.ref,
                    kind: 'key',
                    on: false,
                    missing: true,
                  });
              return {
                id,
                name: item.info?.name || id,
                off: Boolean(item.info?.off),
                missing: Boolean(catalog.providers && !item.info),
                archived: Boolean(this.settings.provider(id).archived),
                uptime: slotPercent(slots),
                slots,
                keys,
                models,
              };
            })
            .filter((provider) => provider.models.length);
    const active = now - this.activeWindowMs;
    return {
      scope,
      summary: {
        providers: new Set(visible.map((line) => splitLine(line)!.provider)).size,
        lines: visible.length,
        active: visible.filter((line) => this.stats.lastSeen(line) >= active).length,
        quarantined: visible.filter((line) => this.incidents.isQuarantined(line)).length,
        archived: reasons.size - visible.length,
      },
      enabled: this.enabled,
      online: this.network.online,
      ...(this.reason ? { reason: this.reason } : {}),
      adminReady: this.admin.enabled,
      setup: !this.enabled
        ? 'missing'
        : providersError && /HTTP 40[13]\b/.test(providersError)
          ? 'rejected'
          : null,
      bankReady: this.bankReady,
      lastTailAt: this.lastTailAt,
      ...(this.lastTailError ? { lastTailError: this.lastTailError } : {}),
      ...(providersError ? { providersError } : {}),
      references: [...this.bankRefs.values()].sort((a, b) => a.id.localeCompare(b.id)),
      policy: this.settings.policy(),
      archiveStatus: this.archive.status,
      monitoring: [...found].map(([id, item]) => {
        const setting = this.settings.provider(id);
        const entries = keysOf(id);
        const allowed = entries.filter((entry) => this.allowsAutomatic(entry)).length;
        return {
          defaultMode: !allowed ? 'passive' : allowed === entries.length ? 'full' : 'mixed',
          id,
          name: item.info?.name || id,
          mode: setting.archived
            ? 'archived'
            : setting.passive
              ? 'passive'
              : setting.full
                ? 'full'
                : 'inherit',
          accounts: entries.some((e) => e.kind === 'account'),
          keys: entries.some((e) => e.kind === 'key'),
        };
      }),
      providers,
    };
  }

  private modelView(
    line: string,
    picked: boolean,
    archived: ArchiveReason | null,
    now: number,
    catalog: Catalog,
  ): ModelView {
    const setting = this.settings.get(line);
    const expected = this.expected(line);
    const view = this.lineView(line, now);
    const parts = splitLine(line)!;
    const key = catalog.keys ? findEntry(catalog.keys, parts) : undefined;
    const slots = this.strip(line, now);
    const trigger = this.triggers.get(line);
    return {
      ...view,
      automatic: !archived && this.automatic(line, key),
      passive: archived ? undefined : this.archive.summary(line),
      keyLabel: key?.label || parts.ref,
      picked,
      expected,
      autoClaims: this.autoClaims(line),
      judgeable: expected.length > 0,
      suggestion: this.suggestion(line, expected),
      settings: {
        always: Boolean(setting.always),
        enforce: setting.enforce !== false,
        archived: Boolean(setting.archived),
      },
      archived,
      rest: restOf(catalog.providers, parts, now),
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
      archived?: boolean;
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
    if (patch.archived === true) Object.assign(next, { archived: true, kept: false });
    else if (patch.archived === false)
      Object.assign(next, { archived: false, kept: await this.archivedByItself(line) });
    const before = this.expected(line).join('\n');
    const saved = await this.settings.set(line, next);
    const incident = this.incidents.get(line);
    if (patch.always === true && incident?.permanent) {
      // Always watch: off for good no more; retested each slot again.
      delete incident.permanent;
      this.schedule_(incident);
      await this.incidents.upsert(incident);
    }
    if (patch.expected === null) await this.adopt([line]);
    // The verdict on screen was judged against the old list; judge again against the new one.
    if (patch.expected !== undefined && this.enabled && this.expected(line).join('\n') !== before) {
      const catalog = await this.catalogNow();
      if (
        !this.archived(line, catalog, this.now()) &&
        catalog.keys &&
        this.automatic(line, findEntry(catalog.keys, splitLine(line)!))
      )
        this.request([line], 'config');
    }
    return { ...saved, expected: this.expected(line) };
  }

  /**
   * Archives or unarchives a provider. `all` with `archived: false` unarchives
   * every line of it too: those archived by hand and those by themselves.
   */
  async configureProvider(
    id: string,
    patch: { archived?: boolean; all?: boolean; mode?: MonitoringMode },
  ) {
    if (!id || id.includes('/')) throw new Error('provider 无效');
    const saved = await this.settings.setProvider(
      id,
      patch.mode
        ? patch.mode === 'archived'
          ? { archived: true }
          : { archived: false, full: patch.mode === 'full', passive: patch.mode === 'passive' }
        : patch.archived === undefined
          ? {}
          : { archived: patch.archived },
    );
    if (patch.archived === false && patch.all) {
      const lines = new Set<string>(this.offeredLines(await this.catalogNow(), id));
      for (const line of [
        ...this.stats.keys(),
        ...this.log.lines(),
        ...this.settings.entries().map(([line]) => line),
      ])
        if (splitLine(line)?.provider === id) lines.add(line);
      const patches: [string, Partial<LineSetting>][] = [];
      for (const line of lines)
        if (this.settings.get(line).archived || (await this.archivedByItself(line)))
          patches.push([line, { archived: false, kept: await this.archivedByItself(line) }]);
      if (patches.length) await this.settings.setMany(patches);
    }
    return saved;
  }

  /** Whether a line would be archived by itself, not by hand: off, gone, unused or not a chat model. */
  private async archivedByItself(line: string) {
    if (!splitLine(line)) return false;
    const setting = this.settings.get(line);
    const reason = this.archiveReason(
      line,
      await this.catalogNow(),
      this.now(),
      { ...setting, archived: false, kept: false },
      false,
    );
    return reason !== null;
  }

  /** The global permanent-quarantine policy. */
  policy() {
    return this.settings.policy();
  }

  async setPolicy(patch: unknown) {
    return this.settings.setPolicy(patch);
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

  /** A page of checks for the page: each with its line as provider · key name · model. */
  async namedChecks(options: Parameters<LineMonitor['checks']>[0]): Promise<CheckPage> {
    const page = this.checks(options);
    if (this.enabled) await this.cachedKeys().catch(() => null);
    return {
      ...page,
      checks: page.checks.map((check) => ({ ...check, name: this.lineName(check.line) })),
    };
  }
}

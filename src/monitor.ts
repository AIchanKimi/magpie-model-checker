import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Api, Detector } from '../vendor/lmfpd-sdk/index.js';
import { Gateway } from './gateway';
import { HealthMonitor, type LineHealth } from './health';
import { IncidentStore, type CheckAttempt, type Incident } from './incidents';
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
import { LineSettings, type LineSetting } from './line-settings';
import { decideOnly, MagpieAdmin, type AdminGroup, type AdminProvider } from './magpie-admin';
import { notify as desktopNotify } from './notify';
import { fingerprint, ProbeTransport, type ProbeResult } from './probe';
import { readBankManifest } from './reference-bank';
import { UsageTail, type UsageRow } from './usage-tail';
import { mergeSlots, type SlotState, type UptimeSlot } from './monitor-types';
import type {
  LineCheck,
  LineView,
  ModelView,
  MonitorSnapshot,
  Overview,
  ProviderView,
  ReferenceModel,
} from './monitor-types';

export type { LineCheck, LineView, MonitorSnapshot } from './monitor-types';

const APIS: Api[] = ['responses', 'chat_completions', 'messages'];
const CHECK_LOG_MAX = 5 * 1024 * 1024;
const UPTIME_WINDOW_MS = 7 * 24 * 3_600_000;
const SLOT_MS = 2 * 3_600_000;
/** Slots start on Shanghai's 00:00, 04:00, 08:00 … whatever the host's zone. */
const SLOT_OFFSET_MS = 8 * 3_600_000;
const SLOT_COUNT = UPTIME_WINDOW_MS / SLOT_MS;
const CHECKS_KEPT = 2000;
const PROVIDER_CACHE_MS = 15_000;

export interface MonitorOptions {
  gateway: string;
  apiKey: string;
  adminKey: string;
  dataDir: string;
  usagePath: string;
  activeWindowMs?: number;
  periodicMs?: number;
  anomalyCooldownMs?: number;
  quarantineMs?: number;
  tailMs?: number;
  tickMs?: number;
  notify?: (title: string, message: string) => Promise<boolean>;
  now?: () => number;
}

interface MonitorDeps {
  detector: () => Promise<Detector | undefined>;
}

/** Checks that reached a verdict; probes that failed to run say nothing about the line. */
const NON_VERDICTS = new Set(['error', 'busy', 'unknown_model', 'queued']);
export const countsForUptime = (check: Pick<LineCheck, 'decision'>) =>
  !NON_VERDICTS.has(check.decision);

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

/**
 * Watches the gateway's usage log, fingerprints the lines in use, and
 * quarantines a provider/model whose replies do not match the model it claims.
 * Metrics only trigger a check; the fingerprint is the only verdict.
 */
export class LineMonitor {
  private health = new HealthMonitor();
  private incidents: IncidentStore;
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
  private lastChecks = new Map<string, LineCheck>();
  private checks: LineCheck[] = [];
  private mismatches = new Map<string, { model: string; served: string; at: number }>();
  /** The anomaly each line is in: when it began and when it was last seen. */
  private episodes = new Map<string, { since: number; seen: number }>();
  /** The reference bank by normalized id. */
  private bankRefs = new Map<string, ReferenceModel>();
  private settings: LineSettings;
  private providerCache: { at: number; value: AdminProvider[] } | null = null;
  private bankReady = false;
  private catalogAt = 0;
  private catalog = new Map<string, Api>();
  private queue: string[] = [];
  private queued = new Set<string>();
  private running = false;
  private checking = new Set<string>();
  /** When the plugin's own probes ran: their usage rows stay out of the metrics. */
  private probeWindows: { line: string; from: number; to: number }[] = [];
  private lastCheckAt = new Map<string, number>();
  private notifiedGroups = new Map<string, number>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = false;
  private logWrite = Promise.resolve();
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
    this.incidents = new IncidentStore(join(options.dataDir, 'monitor'));
    this.settings = new LineSettings(join(options.dataDir, 'monitor'));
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

  get periodicMs() {
    return this.options.periodicMs ?? 15 * 60 * 1000;
  }

  get anomalyCooldownMs() {
    return this.options.anomalyCooldownMs ?? 5 * 60 * 1000;
  }

  get quarantineMs() {
    return this.options.quarantineMs ?? 30 * 60 * 1000;
  }

  async init() {
    if (!this.enabled) return;
    await this.incidents.load();
    await mkdir(join(this.options.dataDir, 'monitor'), { recursive: true, mode: 0o700 });
    await this.settings.load();
    await this.loadChecks();
    await this.loadBank();
  }

  start() {
    if (!this.enabled || this.stopped || this.timers.length) return;
    const tailTimer = setInterval(() => void this.poll(), this.options.tailMs ?? 2000);
    const tickTimer = setInterval(() => void this.tick(), this.options.tickMs ?? 15000);
    tailTimer.unref?.();
    tickTimer.unref?.();
    this.timers.push(tailTimer, tickTimer);
    void this.poll();
    void this.tick();
  }

  async stop() {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.transport.stop();
    await this.incidents.flush();
    await this.logWrite;
  }

  private async poll() {
    if (!this.enabled || this.stopped) return;
    await this.tail.poll();
    this.lastTailAt = new Date().toISOString();
  }

  private ingest(rows: UsageRow[]) {
    const now = this.now();
    for (const row of rows) {
      if (this.isProbeRow(row, now)) continue;
      this.health.ingest(row, now);
      if (
        typeof row.provider === 'string' &&
        typeof row.model === 'string' &&
        typeof row.served === 'string' &&
        row.served &&
        !sameModel(row.model, row.served)
      ) {
        const at = row.t ? Date.parse(row.t) : now;
        this.mismatches.set(lineKey(row.provider, row.model), {
          model: row.model,
          served: row.served,
          at: Number.isFinite(at) ? at : now,
        });
      }
    }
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

  /** Magpie logs a probe as agent "magpie" with no session of ours, so a
   * probe's rows are known by its line and the time it ran. */
  private isProbeRow(row: UsageRow, now: number) {
    if (row.agent !== 'magpie' || typeof row.provider !== 'string' || typeof row.model !== 'string')
      return false;
    const line = lineKey(row.provider, row.model);
    const at = row.t ? Date.parse(row.t) : now;
    if (!Number.isFinite(at)) return false;
    return this.probeWindows.some(
      (window) => window.line === line && at >= window.from && at <= window.to,
    );
  }

  private probeWindow(line: string, from: number, to: number) {
    const window = { line, from, to };
    this.probeWindows = [...this.probeWindows.slice(-499), window];
    return window;
  }

  private async loadChecks() {
    const path = join(this.options.dataDir, 'monitor', 'checks.jsonl');
    try {
      const text = await readFile(path, 'utf8');
      const lines = text.trim().split('\n').slice(-CHECKS_KEPT);
      this.checks = lines
        .map((line) => {
          try {
            return JSON.parse(line) as LineCheck;
          } catch {
            return null;
          }
        })
        .filter((item): item is LineCheck => Boolean(item?.line && item?.at))
        .reverse();
      // Oldest first, so each line ends on its latest check and keeps its
      // schedule across a restart instead of being probed again at once.
      for (const check of [...this.checks].reverse()) {
        if (countsForUptime(check)) await this.settings.touch(check.line, check.at);
        this.lastChecks.set(check.line, check);
        const at = Date.parse(check.at);
        if (!Number.isFinite(at)) continue;
        this.probeWindow(check.line, at - (check.durationMs || 0) - 5000, at + 15000);
        this.lastCheckAt.set(check.line, Math.max(this.lastCheckAt.get(check.line) || 0, at));
      }
    } catch {
      /* No checks yet. */
    }
  }

  private async recordCheck(check: LineCheck) {
    this.lastChecks.set(check.line, check);
    if (countsForUptime(check)) await this.settings.touch(check.line, check.at).catch(() => {});
    this.checks = [
      check,
      ...this.checks.filter((item) => item.line !== check.line || item.at !== check.at),
    ].slice(0, CHECKS_KEPT);
    const path = join(this.options.dataDir, 'monitor', 'checks.jsonl');
    const line = JSON.stringify(check) + '\n';
    this.logWrite = this.logWrite
      .then(async () => {
        try {
          const size = (await stat(path)).size;
          if (size > CHECK_LOG_MAX) await rename(path, `${path}.1`);
        } catch {
          /* First write. */
        }
        await appendFile(path, line, { mode: 0o600 });
      })
      .catch(() => {});
    await this.logWrite;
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

  /** The reference model a line must match: the user's pick, else the one its name claims. */
  private claims(line: string): string | null {
    return this.settings.get(line).expected || this.autoClaims(line);
  }

  /** The reference model the line's own name points to, tier and date tags taken off. */
  private autoClaims(line: string): string | null {
    const auto = claimedModel(splitLine(line)?.model || '', this.bankRefs);
    return auto ? this.bankRefs.get(auto)?.id || auto : null;
  }

  private judgeable(line: string) {
    return this.claims(line) !== null;
  }

  private async tick() {
    if (!this.enabled || this.stopped) return;
    if (!this.bankReady) await this.loadBank();
    const now = this.now();
    for (const incident of this.incidents.listActive())
      if (Date.parse(incident.retryAt) <= now) this.enqueue(incident.line);
    const lines = new Set(this.health.activeLines(now, this.activeWindowMs));
    for (const [line, setting] of this.settings.entries()) if (setting.always) lines.add(line);
    for (const line of lines) {
      if (this.incidents.isQuarantined(line)) continue;
      if (!this.judgeable(line)) continue;
      const last = this.lastCheckAt.get(line) || 0;
      const episode = this.episode(line, now);
      // An anomaly asks for one check; a line that stays odd after passing
      // is left to the periodic schedule until the anomaly clears and returns.
      const fresh = episode !== undefined && last < episode.since;
      if (fresh ? now - last >= this.anomalyCooldownMs : now - last >= this.periodicMs)
        this.enqueue(line);
    }
    void this.drain();
  }

  /** The line's ongoing anomaly; a gap shorter than the cooldown does not end it. */
  private episode(line: string, now: number) {
    const mismatch = this.mismatches.get(line);
    const odd =
      this.health.anomalies(line, now).length > 0 ||
      Boolean(mismatch && mismatch.at >= now - this.activeWindowMs);
    let episode = this.episodes.get(line);
    if (episode && now - episode.seen > this.anomalyCooldownMs * 2) {
      this.episodes.delete(line);
      episode = undefined;
    }
    if (!odd) return undefined;
    if (!episode) this.episodes.set(line, (episode = { since: now, seen: now }));
    episode.seen = now;
    return episode;
  }

  private enqueue(line: string) {
    if (this.checking.has(line) || this.queued.has(line)) return;
    this.queued.add(line);
    this.queue.push(line);
  }

  private async drain() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      while (this.queue.length && !this.stopped) {
        const line = this.queue.shift()!;
        this.queued.delete(line);
        await this.check(line);
      }
    } finally {
      this.running = false;
    }
  }

  /** One check, shared by the scheduler, the retry timer and the page. */
  async check(line: string, manual = false): Promise<LineCheck> {
    const parts = splitLine(line);
    const now = new Date(this.now()).toISOString();
    if (!this.enabled)
      return {
        at: now,
        line,
        ok: false,
        decision: 'error',
        prediction: '',
        family: '',
        samples: 0,
        durationMs: 0,
        error: this.reason || 'Monitoring is off.',
      };
    const bump = async () => {
      const incident = this.incidents.get(line);
      if (!incident) return;
      incident.retryAt = new Date(this.now() + incident.cooldownMs).toISOString();
      await this.incidents.upsert(incident);
      this.lastCheckAt.set(line, this.now());
    };
    if (!parts)
      return {
        at: now,
        line,
        ok: false,
        decision: 'error',
        prediction: '',
        family: '',
        samples: 0,
        durationMs: 0,
        error: '线路格式无效',
      };
    if (!this.judgeable(line)) {
      await bump();
      return {
        at: now,
        line,
        ok: false,
        decision: 'unknown_model',
        prediction: '',
        family: '',
        samples: 0,
        durationMs: 0,
        error: '参考库没有这个模型，无法判定',
      };
    }
    if (this.checking.has(line))
      return (
        this.lastChecks.get(line) || {
          at: now,
          line,
          ok: false,
          decision: 'busy',
          prediction: '',
          family: '',
          samples: 0,
          durationMs: 0,
          error: '这条线路正在检测',
        }
      );
    this.checking.add(line);
    this.lastCheckAt.set(line, this.now());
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
        {
          provider: parts.provider,
          model: parts.model,
          api,
          claims: this.claims(line) || undefined,
        },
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
    const check: LineCheck = {
      at: new Date().toISOString(),
      line,
      ok: result.ok,
      decision: result.decision,
      prediction: result.prediction,
      family: result.family,
      samples: result.samples,
      durationMs: result.durationMs,
      ...(result.expected ? { expected: result.expected } : {}),
      ...(result.probability !== undefined ? { probability: result.probability } : {}),
      ...(result.candidates?.length ? { candidates: result.candidates } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
    try {
      if (result.ok) {
        if (incident) {
          await this.incidents.release(line);
          void this.notify('线路已恢复', `${line} 复测通过，已恢复原来的模型范围。`);
        }
      } else if (result.decision !== 'error') {
        if (!incident && this.settings.get(line).enforce === false)
          void this.notify(
            '模型指纹不符（未隔离）',
            `${line}：${this.reasonText(check, undefined, false)}`,
          );
        else await this.quarantine(line, check, incident, lifted);
      } else if (incident) {
        // A failed probe is not a verdict: keep the line as it was and retry.
        await this.requarantine(incident, check);
      }
    } catch (error) {
      check.error = this.admin.redact(error);
      // A quarantine write failed after the line was lifted: put the guard back.
      if (incident && lifted)
        await this.requarantine(incident, check).catch((retry) => {
          check.error = `${check.error}; 恢复隔离失败：${this.admin.redact(retry)}`;
        });
    } finally {
      if (probeSpan) probeSpan.to = this.now() + 15000;
      this.providerCache = null;
      this.checking.delete(line);
      await this.recordCheck(check);
    }
    if (manual && this.enabled) void this.drain();
    return check;
  }

  private async providers() {
    return this.admin.providers();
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

  /** Turn the line off, by narrowing its accounts or, as a last resort, the provider. */
  private async quarantine(
    line: string,
    check: LineCheck,
    existing: Incident | undefined,
    wasLifted: boolean,
  ) {
    const parts = splitLine(line)!;
    const providers = await this.providers();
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
      await this.admin.providerOff(
        provider.id,
        this.offHours((existing?.attempts.length || 0) + 1),
      );
    }
    const reason = this.reasonText(check, existing, wasLifted);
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
    const cooldown = this.cooldown(attempts.length);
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
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      retryAt: new Date(this.now() + cooldown).toISOString(),
      cooldownMs: cooldown,
      snapshots: plan.snapshots,
      offered: this.offered(provider, parts.model),
      owned,
      active: true,
      groupRefs: groupsUsing(groups, line).map((item) => item.group.ref || item.group.id),
      attempts,
    };
    await this.incidents.upsert(incident);
    void this.notify('模型指纹警告', `${line}：${reason}`);
    await this.warnDeadGroups(providers, groups, line);
  }

  private reasonText(check: LineCheck, existing: Incident | undefined, wasLifted: boolean) {
    if (check.decision === 'route_mismatch') return 'Magpie 路由到的 provider/model 与请求不一致';
    if (check.decision === 'scored')
      return `指纹指向 ${check.prediction || '未知模型'}，与声称的模型不符`;
    if (check.decision === 'partial') return '样本不完整，无法确认是声称的模型';
    if (check.decision === 'unscorable') return '回复不含可评分的数字序列';
    if (check.decision === 'not_model') return '回复序列不像任何参考模型';
    return existing
      ? '复测仍未通过'
      : `指纹检测失败：${check.decision}${wasLifted ? '（临时放行后）' : ''}`;
  }

  /** A provider stays off a little past its retest, so Magpie never turns it
   * back on by itself before the plugin has checked it again. */
  private offHours(attempts: number) {
    return (this.cooldown(attempts) + 15 * 60_000) / 3_600_000;
  }

  private cooldown(attempts: number) {
    return Math.min(this.quarantineMs * 2 ** Math.min(Math.max(attempts - 1, 0), 6), 6 * 3_600_000);
  }

  /** Put a quarantined line back to the exact allow list it had before. */
  private async lift(incident: Incident) {
    const providers = await this.providers();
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

  private async requarantine(incident: Incident, check: LineCheck) {
    const providers = await this.providers();
    const provider = this.findProvider(providers, incident.provider);
    if (!provider) throw new Error(`Magpie 里找不到 provider ${incident.provider}`);
    if (!incident.owned) {
      incident.attempts = [
        ...incident.attempts,
        {
          at: check.at,
          ok: false,
          decision: check.decision,
          ...(check.error ? { error: check.error } : {}),
        },
      ];
      incident.retryAt = new Date(
        this.now() + this.cooldown(incident.attempts.length),
      ).toISOString();
      incident.cooldownMs = this.cooldown(incident.attempts.length);
      await this.incidents.upsert(incident);
      return;
    }
    if (incident.kind === 'provider' || !incident.snapshots.length) {
      if (!provider.off)
        await this.admin.providerOff(provider.id, this.offHours(incident.attempts.length + 1));
    } else if (!provider.off) {
      for (const snapshot of incident.snapshots) {
        const current = provider.accountModels?.[snapshot.ref.toLowerCase()];
        const base =
          current === undefined || !current.length
            ? this.offered(provider, incident.model)
            : current;
        const allow = base.filter((id) => !sameModel(id, incident.model));
        if (!allow.length) {
          if (!provider.off)
            await this.admin.providerOff(provider.id, this.offHours(incident.attempts.length + 1));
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
    const attempts: CheckAttempt[] = [
      ...incident.attempts,
      {
        at: check.at,
        ok: false,
        decision: check.decision,
        ...(check.error ? { error: check.error } : {}),
      },
    ];
    incident.attempts = attempts;
    incident.retryAt = new Date(this.now() + this.cooldown(attempts.length)).toISOString();
    incident.cooldownMs = this.cooldown(attempts.length);
    incident.decision = check.decision;
    incident.prediction = check.prediction;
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

  private lineView(line: string, health: LineHealth | undefined, now: number): LineView {
    const parts = splitLine(line)!;
    const incident = this.incidents.get(line);
    const mismatch = this.mismatches.get(line);
    return {
      line,
      provider: parts.provider,
      model: parts.model,
      active: Boolean(health && health.lastSeen >= now - this.activeWindowMs),
      judgeable: this.judgeable(line),
      claims: this.claims(line),
      lastSeen: health?.lastSeen ? new Date(health.lastSeen).toISOString() : null,
      lastStatus: health?.lastStatus ?? null,
      ttftMs: health?.ttftMs ?? null,
      speed: health?.speed ?? null,
      cacheHitRate: health?.cacheHitRate ?? null,
      failureRate: health?.failureRate ?? 0,
      samples: health?.samples ?? 0,
      anomaly:
        (health && this.health.anomalies(line, now)[0]?.message) ||
        (mismatch && mismatch.at >= now - this.activeWindowMs
          ? `实际服务 ${mismatch.served}，不是请求的 ${mismatch.model}`
          : null),
      incident: incident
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
        : null,
      check: this.lastChecks.get(line) || null,
    };
  }

  snapshot(): MonitorSnapshot {
    const now = this.now();
    const views: LineView[] = this.health
      .snapshot(now)
      .map((health) => this.lineView(health.line, health, now));
    // Quarantined lines that the log no longer lists still need a row to release.
    for (const incident of this.incidents.listActive())
      if (!views.some((view) => view.line === incident.line))
        views.push(this.lineView(incident.line, undefined, now));
    return {
      enabled: this.enabled,
      ...(this.reason ? { reason: this.reason } : {}),
      usagePath: this.options.usagePath,
      adminReady: this.admin.enabled,
      bankReady: this.bankReady,
      startedAt: this.startedAt,
      lastTailAt: this.lastTailAt,
      ...(this.lastTailError ? { lastTailError: this.lastTailError } : {}),
      lines: views,
      incidents: this.incidents.listActive(),
      checks: this.checks.slice(0, 50),
    };
  }

  private quarantineSpans(line: string, now: number): [number, number][] {
    return [
      ...this.incidents
        .listActive()
        .filter((incident) => incident.line === line)
        .map((incident) => [Date.parse(incident.createdAt), now] as [number, number]),
      ...this.incidents
        .listRecent()
        .filter((incident) => incident.line === line && incident.restoredAt)
        .map(
          (incident) =>
            [Date.parse(incident.createdAt), Date.parse(incident.restoredAt!)] as [number, number],
        ),
    ];
  }

  private downtime(spans: [number, number][], from: number, to: number) {
    let down = 0;
    for (const [start, end] of spans) {
      const overlap = Math.min(end, to) - Math.max(start, from);
      if (overlap > 0) down += overlap;
    }
    return down;
  }

  /** Share of the last seven days since the first check that the line was not quarantined. */
  private uptime(line: string, now: number): number | null {
    const since = Date.parse(this.settings.get(line).since || '');
    if (!Number.isFinite(since)) return null;
    const start = Math.max(now - UPTIME_WINDOW_MS, since);
    if (now <= start) return null;
    const down = this.downtime(this.quarantineSpans(line, now), start, now);
    return Math.max(0, 1 - down / (now - start));
  }

  /** The last seven days in two-hour slots, oldest first, ending with the current one. */
  private slots(line: string, now: number): UptimeSlot[] {
    const since = Date.parse(this.settings.get(line).since || '');
    const spans = this.quarantineSpans(line, now);
    const checks = this.checks.filter((check) => check.line === line);
    const end = Math.floor((now + SLOT_OFFSET_MS) / SLOT_MS) * SLOT_MS - SLOT_OFFSET_MS + SLOT_MS;
    return Array.from({ length: SLOT_COUNT }, (_, index) => {
      const from = end - (SLOT_COUNT - index) * SLOT_MS;
      const to = from + SLOT_MS;
      const inside = checks.filter((check) => {
        const at = Date.parse(check.at);
        return at >= from && at < to;
      });
      const start = Math.max(from, Number.isFinite(since) ? since : Infinity);
      const stop = Math.min(to, now);
      let state: SlotState = 'none';
      if (stop > start) {
        const down = this.downtime(spans, start, stop);
        state =
          down * 2 >= stop - start
            ? 'down'
            : down > 0 ||
                inside.some(
                  (check) => !check.ok && (check.decision === 'error' || countsForUptime(check)),
                )
              ? 'degraded'
              : 'up';
      }
      return {
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        state,
        checks: inside.length,
      };
    });
  }

  private modelView(
    line: string,
    picked: boolean,
    health: LineHealth | undefined,
    now: number,
  ): ModelView {
    const setting = this.settings.get(line);
    const view = this.lineView(line, health, now);
    return {
      ...view,
      picked,
      autoClaims: this.autoClaims(line),
      expectedSource: setting.expected ? 'manual' : view.claims ? 'auto' : null,
      settings: {
        expected: setting.expected || null,
        always: Boolean(setting.always),
        enforce: setting.enforce !== false,
      },
      uptime: this.uptime(line, now),
      slots: this.slots(line, now),
      since: setting.since || null,
      checks: this.checks.filter((check) => check.line === line).slice(0, 10),
      queued: this.queued.has(line),
      checking: this.checking.has(line),
    };
  }

  private async cachedProviders() {
    const now = this.now();
    if (this.providerCache && now - this.providerCache.at < PROVIDER_CACHE_MS)
      return this.providerCache.value;
    const value = await this.admin.providers();
    this.providerCache = { at: now, value };
    return value;
  }

  /** Every provider with the models it offers, and each model's state, settings and history. */
  async overview(): Promise<Overview> {
    const now = this.now();
    const healths = new Map(this.health.snapshot(now).map((health) => [health.line, health]));
    let admin: AdminProvider[] = [];
    let providersError: string | undefined;
    if (this.enabled)
      try {
        admin = await this.cachedProviders();
      } catch (error) {
        providersError = this.admin.redact(error);
      }
    const found = new Map<string, { info?: AdminProvider; lines: Map<string, boolean> }>();
    // Decision-only providers serve Magpie's internal routing judge; agents never talk to them.
    const internal = new Set(admin.filter(decideOnly).map((provider) => provider.id));
    const entry = (id: string) => {
      let item = found.get(id);
      if (!item) found.set(id, (item = { lines: new Map() }));
      return item;
    };
    for (const provider of admin) {
      if (internal.has(provider.id)) continue;
      const item = entry(provider.id);
      item.info = provider;
      for (const model of provider.models || [])
        if (model.on) item.lines.set(lineKey(provider.id, model.id), true);
    }
    const known = [
      ...healths.keys(),
      ...this.incidents.listActive().map((incident) => incident.line),
      ...this.settings.entries().map(([line]) => line),
    ];
    for (const line of known) {
      const parts = splitLine(line);
      if (!parts || internal.has(parts.provider)) continue;
      const item = entry(parts.provider);
      if (!item.lines.has(line)) item.lines.set(line, false);
    }
    const rank = (model: ModelView) =>
      model.incident ? 0 : model.active ? 1 : model.picked ? 2 : 3;
    const providers: ProviderView[] = [...found.entries()]
      .map(([id, item]) => {
        const models = [...item.lines.entries()]
          .map(([line, picked]) => this.modelView(line, picked, healths.get(line), now))
          .sort((a, b) => rank(a) - rank(b) || a.model.localeCompare(b.model));
        const uptimes = models
          .map((model) => model.uptime)
          .filter((value): value is number => value !== null);
        return {
          id,
          name: item.info?.name || id,
          off: Boolean(item.info?.off),
          missing: Boolean(this.enabled && !providersError && !item.info),
          uptime: uptimes.length
            ? uptimes.reduce((sum, value) => sum + value, 0) / uptimes.length
            : null,
          slots: mergeSlots(models.map((model) => model.slots)),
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
      recent: this.checks.slice(0, 30),
    };
  }

  /** Saves the user's choices for a line; an expected model must be in the bank. */
  async configure(
    line: string,
    patch: { expected?: string | null; always?: boolean; enforce?: boolean },
  ) {
    if (!splitLine(line)) throw new Error('线路格式无效');
    const next: Partial<LineSetting> = {};
    if (patch.expected !== undefined) {
      const expected = patch.expected?.trim() || '';
      if (expected && !this.bankRefs.has(normalizeModel(expected)))
        throw new Error(`参考库没有 ${expected}`);
      next.expected = expected ? this.bankRefs.get(normalizeModel(expected))!.id : undefined;
    }
    if (patch.always !== undefined) next.always = Boolean(patch.always);
    if (patch.enforce !== undefined) next.enforce = Boolean(patch.enforce);
    const before = this.claims(line);
    const saved = await this.settings.set(line, next);
    // The verdict on screen was judged against the old fingerprint; judge again against the new one.
    if (patch.expected !== undefined && this.enabled && this.claims(line) !== before)
      this.request([line]);
    return saved;
  }

  /** Queues a check and returns at once; the page follows it through the overview. */
  request(lines: string[]) {
    let queued = 0;
    for (const line of lines)
      if (splitLine(line) && this.judgeable(line) && !this.checking.has(line)) {
        this.enqueue(line);
        queued++;
      }
    void this.drain();
    return { queued };
  }
}

import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Api, Detector } from '../vendor/lmfpd-sdk/index.js';
import { Gateway } from './gateway';
import { HealthMonitor } from './health';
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
import { MagpieAdmin, type AdminGroup, type AdminProvider } from './magpie-admin';
import { notify as desktopNotify } from './notify';
import { fingerprint, ProbeTransport, type ProbeResult } from './probe';
import { readBankManifest } from './reference-bank';
import { UsageTail, type UsageRow } from './usage-tail';
import type { LineCheck, LineView, MonitorSnapshot } from './monitor-types';

export type { LineCheck, LineView, MonitorSnapshot } from './monitor-types';

const APIS: Api[] = ['responses', 'chat_completions', 'messages'];
const CHECK_LOG_MAX = 5 * 1024 * 1024;

export interface MonitorOptions {
  gateway: string;
  apiKey: string;
  adminKey: string;
  dataDir: string;
  usagePath: string;
  demo?: boolean;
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
  private bankModels = new Set<string>();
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
    this.enabled = !options.demo && Boolean(options.adminKey);
    this.reason = options.demo
      ? '示例模式不监控真实线路。'
      : options.adminKey
        ? ''
        : '未配置 MAGPIE_FINGERPRINT_ADMIN_KEY（带 Admin 的网关密钥），监控未启动。';
    this.notify = options.notify || desktopNotify;
    this.now = options.now || Date.now;
    this.incidents = new IncidentStore(join(options.dataDir, 'monitor'));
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

  private async loadBank() {
    try {
      const manifest = await readBankManifest(join(this.options.dataDir, 'reference.bin'));
      const models = (manifest.models || []).map((model) => normalizeModel(model));
      this.bankModels = new Set(models);
      this.bankReady = models.length > 0;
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
      const lines = text.trim().split('\n').slice(-100);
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
      for (const check of this.checks) {
        this.lastChecks.set(check.line, check);
        const at = Date.parse(check.at);
        if (Number.isFinite(at))
          this.probeWindow(check.line, at - (check.durationMs || 0) - 5000, at + 15000);
      }
    } catch {
      /* No checks yet. */
    }
  }

  private async recordCheck(check: LineCheck) {
    this.lastChecks.set(check.line, check);
    this.checks = [
      check,
      ...this.checks.filter((item) => item.line !== check.line || item.at !== check.at),
    ].slice(0, 100);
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

  private claims(model: string) {
    return claimedModel(model, this.bankModels);
  }

  private judgeable(model: string) {
    return this.claims(model) !== null;
  }

  private async tick() {
    if (!this.enabled || this.stopped) return;
    if (!this.bankReady) await this.loadBank();
    const now = this.now();
    for (const incident of this.incidents.listActive())
      if (Date.parse(incident.retryAt) <= now) this.enqueue(incident.line);
    for (const line of this.health.activeLines(now, this.activeWindowMs)) {
      if (this.incidents.isQuarantined(line)) continue;
      if (!this.judgeable(splitLine(line)?.model || '')) continue;
      const last = this.lastCheckAt.get(line) || 0;
      const mismatch = this.mismatches.get(line);
      const anomaly =
        this.health.anomalies(line, now)[0] ||
        (mismatch && mismatch.at >= now - this.activeWindowMs
          ? {
              kind: 'served' as const,
              message: `实际服务 ${mismatch.served}，不是请求的 ${mismatch.model}`,
            }
          : undefined);
      if (anomaly ? now - last >= this.anomalyCooldownMs : now - last >= this.periodicMs)
        this.enqueue(line);
    }
    void this.drain();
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
    if (!this.judgeable(parts.model)) {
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
          claims: this.claims(parts.model) || undefined,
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
      ...(result.error ? { error: result.error } : {}),
    };
    try {
      if (result.ok) {
        if (incident) {
          await this.incidents.release(line);
          void this.notify('线路已恢复', `${line} 复测通过，已恢复原来的模型范围。`);
        }
      } else if (result.decision !== 'error') {
        await this.quarantine(line, check, incident, lifted);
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
    if (released) void this.notify('线路已手动恢复', `${line} 已解除隔离。`);
    return { ok: true, incident: released };
  }

  snapshot(): MonitorSnapshot {
    const now = this.now();
    const views: LineView[] = this.health.snapshot(now).map((health) => {
      const incident = this.incidents.get(health.line);
      const mismatch = this.mismatches.get(health.line);
      return {
        line: health.line,
        provider: health.provider,
        model: health.model,
        active: health.lastSeen >= now - this.activeWindowMs,
        judgeable: this.judgeable(health.model),
        claims: this.claims(health.model),
        lastSeen: health.lastSeen ? new Date(health.lastSeen).toISOString() : null,
        lastStatus: health.lastStatus,
        ttftMs: health.ttftMs,
        speed: health.speed,
        cacheHitRate: health.cacheHitRate,
        failureRate: health.failureRate,
        samples: health.samples,
        anomaly:
          this.health.anomalies(health.line, now)[0]?.message ||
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
        check: this.lastChecks.get(health.line) || null,
      };
    });
    // Quarantined lines that the log no longer lists still need a row to release.
    for (const incident of this.incidents.listActive())
      if (!views.some((view) => view.line === incident.line))
        views.push({
          line: incident.line,
          provider: incident.provider,
          model: incident.model,
          active: false,
          judgeable: this.judgeable(incident.model),
          claims: this.claims(incident.model),
          lastSeen: null,
          lastStatus: null,
          ttftMs: null,
          speed: null,
          cacheHitRate: null,
          failureRate: 0,
          samples: 0,
          anomaly: null,
          incident: {
            kind: incident.kind,
            reason: incident.reason,
            detail: incident.detail,
            createdAt: incident.createdAt,
            retryAt: incident.retryAt,
            attempts: incident.attempts.length,
            decision: incident.decision,
            prediction: incident.prediction,
            owned: incident.owned,
          },
          check: this.lastChecks.get(incident.line) || null,
        });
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
}

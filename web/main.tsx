import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import {
  Archive,
  ArrowClockwise,
  CaretLeft,
  CaretRight,
  Check,
  CircleNotch,
  ClockCounterClockwise,
  Info,
  Moon,
  Monitor,
  Play,
  Plus,
  Sun,
  TrayArrowUp,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import {
  checkOutcome,
  mergeSlots,
  slotPercent,
  slotRate,
  unpackPageState,
  uptimeTone,
  type CheckPage,
  type CheckTrigger,
  type ArchiveReason,
  type KeyView,
  type KeyRestView,
  type LineCheck,
  type LineMetrics,
  type ReferenceView,
  type ModelView,
  type PageState,
  type Policy,
  type SlotState,
  type UptimeSlot,
  type OverviewScope,
  type WirePageState,
} from '../src/monitor-types';
import { embedded, pluginOptions, subscribeTheme } from './magpie';
import { SearchMenu } from './SearchMenu';
import { localeFor, type Locale } from './locale';
import './vendor/magpie-ui.css';
import './style.css';

declare global {
  interface Window {
    __FINGERPRINT__?: {
      token?: string;
      initialProvider?: string;
      theme?: string;
      lang?: string;
      launcher?: string;
    };
  }
}

const DEFAULT_PORT = 47388;
const boot = () => window.__FINGERPRINT__ || {};
const apiUrl = (path: string) => new URL(path.replace(/^\//, ''), document.baseURI).toString();

async function api<T>(path: string, body?: unknown): Promise<T> {
  const headers = new Headers();
  if (boot().token) headers.set('Authorization', `Bearer ${boot().token}`);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(apiUrl(path), {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 401) location.reload();
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || `${response.status} ${response.statusText}`);
  }
  return response.json();
}

let language: Locale = 'zh-Hans';
/** Chinese for zh-Hans and zh-Hant alike; English otherwise. */
const tr = (zh: string, en: string) => (language === 'en' ? en : zh);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const normalize = (id: string) =>
  id.trim().toLowerCase().replace(/[._]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');

function ago(value: string | null | undefined) {
  if (!value) return '';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return '';
  const seconds = Math.round((Date.now() - at) / 1000);
  const future = seconds < 0;
  const span = Math.abs(seconds);
  const [count, zh, en] =
    span < 60
      ? [span, '秒', 's']
      : span < 3600
        ? [Math.round(span / 60), '分钟', 'm']
        : span < 86400
          ? [Math.round(span / 3600), '小时', 'h']
          : [Math.round(span / 86400), '天', 'd'];
  if (span < 10) return tr('刚刚', 'just now');
  return future
    ? tr(`${count} ${zh}后`, `in ${count}${en}`)
    : tr(`${count} ${zh}前`, `${count}${en} ago`);
}

const clock = (value: string | null | undefined) =>
  value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '';

const hourMinute = (value: string) =>
  Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
    : '';

const seconds = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
const share = (value: number) => `${Math.round(value * 100)}%`;

function decisionLabel(check: Pick<LineCheck, 'decision' | 'ok'>) {
  if (check.ok) return tr('指纹相符', 'Matches');
  switch (check.decision) {
    case 'scored':
      return tr('指纹不符', 'Mismatch');
    case 'partial':
      return tr('样本不完整', 'Incomplete samples');
    case 'unscorable':
      return tr('无法评分', 'Unscorable');
    case 'not_model':
      return tr('不像任何参考模型', 'Not a known model');
    case 'swap':
      return tr('回复自称其他模型', 'Reply named another model');
    case 'uncertain':
      return tr('置信度低，重试', 'Unsure, retried');
    case 'route_mismatch':
      return tr('路由不符，重试', 'Misrouted, retried');
    case 'unknown_model':
      return tr('没有目标指纹', 'No fingerprint set');
    case 'busy':
      return tr('正在检测', 'Checking');
    case 'offline':
      return tr('本机离线', 'Offline');
    case 'no_credit':
      return tr('余额或额度不足，不计', 'Out of credit, not counted');
    case 'resting':
      return tr('Magpie 暂停了这把 Key', 'Key resting in Magpie');
    case 'unreachable':
      return tr('不可用', 'Unreachable');
    default:
      return tr('探针出错', 'Probe failed');
  }
}

const triggerLabel = (trigger: CheckTrigger | undefined) =>
  trigger === 'manual'
    ? tr('手动', 'By hand')
    : trigger === 'anomaly'
      ? tr('指标异动', 'Anomaly')
      : trigger === 'retest'
        ? tr('隔离复测', 'Retest')
        : trigger === 'periodic'
          ? tr('定时（在用 20 分钟 / 常态 2 小时）', 'Scheduled (20 min in use / 2 h watched)')
          : trigger === 'config'
            ? tr('改了指纹', 'Fingerprint changed')
            : '—';

/** Whether a probe can reach an archived line at all. */
const unreachable = (reason: ArchiveReason | null) =>
  reason === 'missing' || reason === 'undetectable';

const unreachableText = (reason: ArchiveReason | null) =>
  reason === 'missing'
    ? tr(
        'provider 或这把 Key 在 Magpie 中已不存在，无法检测',
        'The provider or this key is gone from Magpie; it cannot be checked',
      )
    : tr('Magpie 的内部决策模型，无法检测', 'Magpie’s decision model; it cannot be checked');

const archiveLabel = (reason: ArchiveReason) =>
  reason === 'manual'
    ? tr('手动归档', 'Archived by hand')
    : reason === 'provider'
      ? tr('provider 已归档', 'Provider archived')
      : reason === 'undetectable'
        ? tr('无法检测（Magpie 内部决策模型）', 'Cannot be checked (Magpie’s decision model)')
        : reason === 'missing'
          ? tr('Magpie 中已不存在', 'Gone from Magpie')
          : reason === 'off'
            ? tr('provider 或 Key 已关闭', 'Provider or key is off')
            : tr('7 天未使用', 'Unused for 7 days');

type Tone = 'green' | 'amber' | 'red' | 'blue' | 'muted' | 'black';

function rowStatus(row: ModelView): { tone: Tone; label: string } {
  if (row.checking) return { tone: 'blue', label: tr('检测中', 'Checking') };
  if (row.queued) return { tone: 'blue', label: tr('排队中', 'Queued') };
  if (row.incident) {
    const tone: Tone = row.incident.decision === 'unreachable' ? 'red' : 'black';
    return row.incident.permanent
      ? { tone, label: tr('永久隔离', 'Off for good') }
      : tone === 'red'
        ? { tone, label: tr('不可用，已隔离', 'Unreachable, quarantined') }
        : { tone, label: tr('已隔离', 'Quarantined') };
  }
  if (!row.judgeable) return { tone: 'muted', label: tr('未设目标指纹', 'No fingerprint') };
  const check = row.check;
  if (!check) return { tone: 'muted', label: tr('未检测', 'Not checked') };
  const outcome = checkOutcome(check);
  if (outcome === 'pass') return { tone: 'green', label: tr('指纹相符', 'Matches') };
  if (outcome === 'inconclusive') return { tone: 'amber', label: decisionLabel(check) };
  if (outcome === 'down')
    return { tone: 'red', label: tr('不可用（未隔离）', 'Unreachable (kept on)') };
  return { tone: 'black', label: tr('不符（未隔离）', 'Mismatch (kept on)') };
}

/** Magpie's rest on a key, as its routing page would say it. */
function restLabel(rest: KeyRestView) {
  switch (rest.why) {
    case 'credit':
      return tr('余额不足', 'Out of credit');
    case 'quota':
      return tr('额度用尽', 'Quota used up');
    case 'rate':
      return tr('限流中', 'Rate limited');
    case 'auth':
      return tr('鉴权失败', 'Auth failed');
    default:
      return tr('Magpie 暂停中', 'Resting in Magpie');
  }
}

function restTitle(rest: KeyRestView) {
  const until = new Date(rest.until).toLocaleString(undefined, { hour12: false });
  return [
    tr(
      `Magpie 的判断（HTTP ${rest.status}），到 ${until} 前不路由到这把 Key${rest.model ? ` 的 ${rest.model}` : ''}`,
      `Magpie's call (HTTP ${rest.status}): not routed to${rest.model ? ` ${rest.model} of` : ''} this key until ${until}`,
    ),
    rest.error || '',
  ]
    .filter(Boolean)
    .join('\n');
}

function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

const slotLabel = (state: SlotState) =>
  state === 'up'
    ? tr('正常', 'Up')
    : state === 'degraded'
      ? tr('可用率 90%–95%', '90–95% up')
      : state === 'down'
        ? tr('可用率低于 90% / 不可用', 'Below 90% up / unreachable')
        : state === 'mismatch'
          ? tr('指纹不符 / 已隔离', 'Mismatch / quarantined')
          : tr('无请求', 'No traffic');

function SlotTip({ slot }: { slot: UptimeSlot }) {
  const from = new Date(slot.from);
  const to = new Date(slot.to);
  const day = from.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
  const time = (value: Date) =>
    value.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  const lines: string[] = [];
  const rate = slotRate(slot);
  if (rate !== null)
    lines.push(
      tr(
        `可用率 ${(rate * 100).toFixed(2)}%（异动每条按一次失败计）`,
        `${(rate * 100).toFixed(2)}% up (each anomaly counts as a failed try)`,
      ),
    );
  if (slot.tries || slot.canceled)
    lines.push(
      tr(
        `请求 ${slot.tries} · 失败 ${slot.failed}${slot.canceled ? ` · 取消 ${slot.canceled}` : ''}`,
        `${slot.tries} tries · ${slot.failed} failed${slot.canceled ? ` · ${slot.canceled} canceled` : ''}`,
      ),
    );
  if (slot.ownTries)
    lines.push(
      tr(
        `探针请求 ${slot.ownTries} · 失败 ${slot.ownFailed}`,
        `${slot.ownTries} probe tries · ${slot.ownFailed} failed`,
      ),
    );
  const figures = [
    slot.ttft !== null ? tr(`首字 ${seconds(slot.ttft)}`, `first token ${seconds(slot.ttft)}`) : '',
    slot.speed !== null ? `${slot.speed.toFixed(1)} tok/s` : '',
    slot.hitRate !== null ? tr(`缓存 ${share(slot.hitRate)}`, `cache ${share(slot.hitRate)}`) : '',
  ].filter(Boolean);
  if (figures.length) lines.push(figures.join(' · '));
  if (slot.checks)
    lines.push(
      tr(
        `检测 ${slot.checks} 次：相符 ${slot.passed} · 不符 ${slot.mismatched}`,
        `${slot.checks} checks: ${slot.passed} matched · ${slot.mismatched} mismatched`,
      ),
    );
  if (slot.unreachable)
    lines.push(
      tr(`${slot.unreachable} 次检测判定不可用`, `${slot.unreachable} checks found it unreachable`),
    );
  if (slot.quarantined) lines.push(tr('这段时间处于隔离中', 'Quarantined in this span'));
  if (slot.blocked)
    lines.push(tr('这段时间因不可用处于隔离中', 'Quarantined as unreachable in this span'));
  return (
    <>
      <strong>
        {day} {time(from)}–{time(to)}
        <span className={`tip-state ${slot.state}`}>{slotLabel(slot.state)}</span>
      </strong>
      {lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
      {slot.anomalies.map((item) => (
        <span key={item} className="tip-anomaly">
          {item}
        </span>
      ))}
    </>
  );
}

/** A hover card for the strip: Magpie's frame shows no native title tooltips. */
function Uptime({ value, slots }: { value: number | null; slots: UptimeSlot[] }) {
  const [hover, setHover] = useState<{ index: number; rect: DOMRect } | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!hover || !tip.current) return setPlace(null);
    const width = tip.current.offsetWidth;
    const height = tip.current.offsetHeight;
    const center = hover.rect.left + hover.rect.width / 2;
    const left = Math.max(8, Math.min(center - width / 2, window.innerWidth - width - 8));
    const above = hover.rect.top - height - 8;
    setPlace({ left, top: above >= 8 ? above : hover.rect.bottom + 8 });
  }, [hover]);
  const percent = value === null ? null : value * 100;
  const tone = uptimeTone(value);
  const slot = hover ? slots[hover.index] : null;
  return (
    <div className="uptime" onMouseLeave={() => setHover(null)}>
      <div className="uptime-bars" role="img" aria-label={tr('近 7 天状态', 'Last 7 days')}>
        {slots.map((item, index) => (
          <i
            key={item.from}
            className={`${item.state} ${hover?.index === index ? 'hover' : ''}`}
            onMouseEnter={(event) =>
              setHover({ index, rect: event.currentTarget.getBoundingClientRect() })
            }
          />
        ))}
      </div>
      <b className={tone}>
        {percent === null
          ? '—'
          : `${percent >= 100 ? '100' : percent <= 0 ? '0' : percent.toFixed(2)}%`}
      </b>
      {slot &&
        createPortal(
          <div
            ref={tip}
            className="slot-tip"
            role="tooltip"
            style={place ? { left: place.left, top: place.top } : { visibility: 'hidden' }}
          >
            <SlotTip slot={slot} />
          </div>,
          document.body,
        )}
    </div>
  );
}

/** Archives on a second click: the first asks, and the question lapses after a few seconds. */
function ArchiveButton({
  label,
  confirm,
  disabled,
  onArchive,
}: {
  label: string;
  confirm: string;
  disabled: boolean;
  onArchive: () => void;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 5000);
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setArmed(false);
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [armed]);
  if (armed && !disabled)
    return (
      <span className="confirm-archive" role="group" aria-label={label}>
        <button
          type="button"
          className="ctl danger"
          autoFocus
          onClick={() => {
            setArmed(false);
            onArchive();
          }}
        >
          <Archive size={13} />
          {tr(`确认${confirm}`, confirm)}
        </button>
        <button
          type="button"
          className="ctl square"
          aria-label={tr('取消', 'Cancel')}
          title={tr('取消', 'Cancel')}
          onClick={() => setArmed(false)}
        >
          <X size={13} />
        </button>
      </span>
    );
  return (
    <button
      type="button"
      className="ctl square"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={() => setArmed(true)}
    >
      <Archive size={14} />
    </button>
  );
}

function UnarchiveButton({
  label,
  disabled,
  onUnarchive,
}: {
  label: string;
  disabled: boolean;
  onUnarchive: () => void;
}) {
  return (
    <button
      type="button"
      className="ctl square"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onUnarchive}
    >
      <TrayArrowUp size={14} />
    </button>
  );
}

function Toggle({
  on,
  label,
  hint,
  disabled,
  onChange,
}: {
  on: boolean;
  label: string;
  hint: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      className={`ctl toggle ${on ? 'on' : ''}`}
      aria-pressed={on}
      title={hint}
      disabled={disabled}
      onClick={() => onChange(!on)}
    >
      <i aria-hidden="true">{on && <Check size={10} weight="bold" />}</i>
      {label}
    </button>
  );
}

const percentText = (value: number | null | undefined) =>
  typeof value === 'number' ? ` ${Math.round(value * 100)}%` : '';

/** The verified stretch a line's windows are judged against, and the bounds a median must keep. */
function referenceText(reference: ReferenceView | null) {
  if (!reference) return '';
  const tps = (value: number | null) => (value === null ? '–' : value.toFixed(0));
  const span = `${hourMinute(reference.from)}–${hourMinute(reference.to)}`;
  return [
    tr(`参考段 ${span}（上次通过检测之前）`, `Reference ${span} (before the last pass)`),
    reference.tier ? tr(`${reference.tier} 档`, `${reference.tier} tier`) : '',
    reference.speedN >= 10
      ? tr(
          `速度 p5–p95 ${tps(reference.speedLow)}–${tps(reference.speedHigh)} tok/s`,
          `speed p5–p95 ${tps(reference.speedLow)}–${tps(reference.speedHigh)} tok/s`,
        )
      : tr(`速度样本 ${reference.speedN}`, `${reference.speedN} speed samples`),
    reference.ttftN >= 10 && reference.ttftHigh !== null
      ? tr(
          `首字 p95 ${seconds(reference.ttftHigh)}`,
          `first token p95 ${seconds(reference.ttftHigh)}`,
        )
      : tr(`首字样本 ${reference.ttftN}`, `${reference.ttftN} first-token samples`),
    reference.pooled.length
      ? tr(`并入 ${reference.pooled.join('、')}`, `with ${reference.pooled.join(', ')}`)
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function metricsText(label: string, metrics: LineMetrics) {
  if (!metrics.tries && !metrics.canceled) return '';
  return [
    label,
    tr(`请求 ${metrics.tries}`, `${metrics.tries} tries`),
    metrics.failed ? tr(`失败 ${metrics.failed}`, `${metrics.failed} failed`) : '',
    metrics.ttft !== null
      ? tr(`首字 ${seconds(metrics.ttft)}`, `first token ${seconds(metrics.ttft)}`)
      : '',
    metrics.speed !== null ? `${metrics.speed.toFixed(1)} tok/s` : '',
    metrics.hitRate !== null
      ? tr(`缓存 ${share(metrics.hitRate)}`, `cache ${share(metrics.hitRate)}`)
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

type Row = ModelView & {
  providerName: string;
  providerOff: boolean;
  providerArchived: boolean;
  /** How many keys and accounts the provider has: a row names its key only when there are several. */
  keyCount: number;
};
/** How the lines are grouped; the archive, the check log and the settings are tabs of their own. */
type View = 'provider' | 'fingerprint';
type Tab = View | 'archive' | 'history' | 'settings';
interface Group {
  key: string;
  /** The provider's id, in the provider view. */
  provider?: string;
  /** The provider's keys, in the provider view. */
  keys: KeyView[];
  title: string;
  sub: string;
  off: boolean;
  missing: boolean;
  archived: boolean;
  uptime: number | null;
  slots: UptimeSlot[];
  rows: Row[];
  /** A fingerprint's providers, each a card as on the provider tab. */
  children?: Group[];
}

const blankGroup = (key: string, title: string, sub = ''): Group => ({
  key,
  keys: [],
  title,
  sub,
  off: false,
  missing: false,
  archived: false,
  uptime: null,
  slots: [],
  rows: [],
});

/**
 * A provider's card. `whole`: its own strip, over every line; otherwise
 * the strip of the rows it holds (a fingerprint's lines of it).
 */
function providerGroup(state: PageState, key: string, row: Row, whole: boolean): Group {
  const provider = state.providers.find((item) => item.id === row.provider);
  const single = provider && provider.keys.length === 1 ? provider.keys[0] : null;
  const several = provider && provider.keys.length > 1 ? provider.keys.length : 0;
  return {
    ...blankGroup(
      key,
      row.providerName,
      [
        row.providerName !== row.provider ? row.provider : '',
        single ? `Key ${single.label}` : '',
        several ? tr(`${several} 个 Key`, `${several} keys`) : '',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    provider: row.provider,
    keys: provider?.keys ?? [],
    off: Boolean(provider?.off),
    missing: Boolean(provider?.missing),
    archived: Boolean(provider?.archived),
    uptime: whole ? (provider?.uptime ?? null) : null,
    slots: whole ? (provider?.slots ?? []) : [],
  };
}

const groupRank = (group: Group) =>
  group.rows.some((row) => row.incident)
    ? 0
    : group.rows.some((row) => row.active)
      ? 1
      : group.off || group.missing
        ? 3
        : 2;

/** A provider's model across its keys: one row when it goes through one key, a family to open when through several. */
function familiesOf(rows: Row[]) {
  const families = new Map<string, Row[]>();
  for (const row of rows) {
    const id = `${row.provider}\n${row.model}`;
    families.set(id, [...(families.get(id) || []), row]);
  }
  return [...families.entries()].map(([key, members]) => ({ key, rows: members }));
}

function groupsOf(state: PageState, view: View, query: string, archived: boolean) {
  const needle = query.trim().toLowerCase();
  const matches = (row: Row) =>
    !needle ||
    [row.provider, row.providerName, row.keyLabel, row.ref, row.model, ...row.expected]
      .join(' ')
      .toLowerCase()
      .includes(needle);
  const rows: Row[] = state.providers.flatMap((provider) =>
    provider.models.map((model) => ({
      ...model,
      providerName: provider.name,
      providerOff: provider.off,
      providerArchived: provider.archived,
      keyCount: provider.keys.length,
    })),
  );
  const picked = rows.filter((row) => Boolean(row.archived) === archived && matches(row));
  const groups = new Map<string, Group>();
  for (const row of picked) {
    const keys: [string, () => Group][] =
      view === 'provider' || archived
        ? [
            [
              `provider:${row.provider}`,
              () => providerGroup(state, `provider:${row.provider}`, row, true),
            ],
          ]
        : row.expected.length
          ? row.expected.map((model) => [
              `fingerprint:${model}`,
              () => blankGroup(`fingerprint:${model}`, model),
            ])
          : [
              [
                'fingerprint:',
                () => blankGroup('fingerprint:', tr('没有目标指纹', 'No fingerprint set')),
              ],
            ];
    for (const [key, make] of keys) {
      let group = groups.get(key);
      if (!group) groups.set(key, (group = make()));
      group.rows.push(row);
    }
  }
  const list = [...groups.values()];
  for (const group of list)
    if (view !== 'provider' && !archived) {
      // As a provider's: each slot the worst line's, the figure over all their tries.
      group.slots = mergeSlots(group.rows.map((row) => row.slots));
      group.uptime = slotPercent(group.slots);
      // Fingerprint → provider → model → key: each provider a card as on the provider tab.
      const children = new Map<string, Group>();
      for (const row of group.rows) {
        const key = `${group.key}|provider:${row.provider}`;
        let child = children.get(key);
        if (!child) children.set(key, (child = providerGroup(state, key, row, false)));
        child.rows.push(row);
      }
      group.children = [...children.values()];
      for (const child of group.children) {
        child.slots = mergeSlots(child.rows.map((row) => row.slots));
        child.uptime = slotPercent(child.slots);
      }
      group.children.sort((a, b) => groupRank(a) - groupRank(b) || a.title.localeCompare(b.title));
    }
  list.sort((a, b) => groupRank(a) - groupRank(b) || a.title.localeCompare(b.title));
  return list;
}

function App() {
  const [lang, setLang] = useState<Locale>(() => {
    try {
      return localeFor((!embedded && localStorage.getItem('mc-lang')) || boot().lang);
    } catch {
      return localeFor(boot().lang);
    }
  });
  language = lang;
  const [theme, setTheme] = useState<'light' | 'dark' | 'system'>(() => {
    try {
      return ((!embedded && localStorage.getItem('mc-theme')) || boot().theme || 'system') as
        'light' | 'dark' | 'system';
    } catch {
      return (boot().theme as 'light' | 'dark') || 'system';
    }
  });
  const [state, setState] = useState<PageState | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>(() => {
    try {
      const saved = localStorage.getItem('mc-view');
      return saved === 'fingerprint' ||
        saved === 'archive' ||
        saved === 'history' ||
        saved === 'settings'
        ? saved
        : 'provider';
    } catch {
      return 'provider';
    }
  });
  const view: View = tab === 'fingerprint' ? 'fingerprint' : 'provider';
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(boot().initialProvider ? [`provider:${boot().initialProvider}`] : []),
  );
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<'about' | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const focus = useRef(boot().initialProvider || '');

  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const paint = () => {
      document.documentElement.dataset.theme =
        theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
    };
    paint();
    media.addEventListener('change', paint);
    try {
      if (!embedded) localStorage.setItem('mc-theme', theme);
    } catch {}
    return () => media.removeEventListener('change', paint);
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = tr('模型线路检查', 'Model Checker');
    try {
      if (!embedded) localStorage.setItem('mc-lang', lang);
    } catch {}
  }, [lang]);
  useEffect(() => {
    try {
      localStorage.setItem('mc-view', tab);
    } catch {}
  }, [tab]);
  useEffect(
    () =>
      subscribeTheme((next) => {
        setTheme(next.dark ? 'dark' : 'light');
        setLang(localeFor(next.lang));
      }),
    [],
  );
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const message = event.data;
      const id = message?.magpie === 1 && message.event === 'action' && message.data?.provider?.id;
      if (typeof id !== 'string') return;
      setTab('provider');
      setOpen((current) => new Set([...current, `provider:${id}`]));
      focus.current = id;
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const scope: OverviewScope =
    tab === 'archive' ? 'archive' : tab === 'history' || tab === 'settings' ? 'none' : 'main';
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const load = useCallback(async () => {
    const asked = scopeRef.current;
    try {
      const next = unpackPageState(await api<WirePageState>(`api/overview?scope=${asked}`));
      if (asked !== scopeRef.current) return null;
      setState(next);
      setError('');
      return next;
    } catch (e) {
      setError(errorText(e));
      return null;
    }
  }, []);
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const tick = async () => {
      const next = await load();
      if (!alive) return;
      const busy =
        next?.bank.checking ||
        next?.providers.some((provider) => provider.models.some((m) => m.checking || m.queued));
      timer = window.setTimeout(tick, busy ? 3000 : 15000);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [load, scope]);
  useEffect(() => {
    if (!state || !focus.current) return;
    const target = document.getElementById(`group-provider:${focus.current}`);
    if (target) {
      target.scrollIntoView({ block: 'start' });
      focus.current = '';
    }
  }, [state, tab]);

  const act = async (key: string, path: string, body: unknown) => {
    setPending((current) => new Set([...current, key]));
    try {
      await api(path, body);
      setError('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      await load();
      setPending((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };
  const actions: Actions = {
    check: (lines, key = lines[0]) => act(`check:${key}`, 'api/lines/check', { lines }),
    configure: (line, patch) => act(`config:${line}`, 'api/lines/config', { line, ...patch }),
    release: (line) => act(`release:${line}`, 'api/lines/unquarantine', { line }),
    archiveProvider: (id, archived, all = false) =>
      act(`provider:${id}`, 'api/providers/config', { id, archived, all }),
  };
  const checkBank = () => act('bank', 'api/bank/check', {});

  const loaded = state?.scope === scope;
  const groups = useMemo(
    () => (state?.scope === 'main' ? groupsOf(state, view, query, false) : []),
    [state, view, query, lang],
  );
  const archiveGroups = useMemo(
    () => (state?.scope === 'archive' ? groupsOf(state, 'provider', query, true) : []),
    [state, query, lang],
  );
  const archivedCount = state?.summary.archived ?? 0;
  const setup = state?.setup ?? null;
  const totals = state?.summary ?? {
    providers: 0,
    lines: 0,
    active: 0,
    quarantined: 0,
    archived: 0,
  };
  const referenceOptions = useMemo(
    () =>
      (state?.references || []).map((reference) => ({ value: reference.id, label: reference.id })),
    [state?.references],
  );
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const card = (group: Group, archiveList: boolean) => (
    <GroupCard
      key={group.key}
      group={group}
      view={archiveList ? 'provider' : view}
      archiveList={archiveList}
      open={open.has(`${archiveList ? 'archive:' : ''}${group.key}`)}
      onToggle={() => toggle(`${archiveList ? 'archive:' : ''}${group.key}`)}
      isOpen={(key) => open.has(key)}
      toggle={toggle}
      enabled={Boolean(state?.enabled)}
      pending={pending}
      references={referenceOptions}
      actions={actions}
    />
  );

  return (
    <div className={`app-shell ${embedded ? 'embedded' : 'standalone'}`}>
      {!embedded && <h1 className="standalone-title">{tr('模型线路检查', 'Model Checker')}</h1>}
      <div className="page-tools">
        <nav className="segs" aria-label={tr('视图', 'View')} hidden={Boolean(setup)}>
          {(
            [
              ['provider', tr('按 Provider', 'By provider')],
              ['fingerprint', tr('按目标指纹', 'By target fingerprint')],
              [
                'archive',
                state
                  ? tr(`归档（${archivedCount}）`, `Archive (${archivedCount})`)
                  : tr('归档', 'Archive'),
              ],
              ['history', tr('检测记录', 'Checks')],
              ['settings', tr('设置', 'Settings')],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              className={`opt ${tab === value ? 'on' : ''}`}
              aria-pressed={tab === value}
              onClick={() => setTab(value)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="page-status">
          <span className="service-dot" role="status">
            <i
              className={!state?.enabled || error ? 'bad' : state.online === false ? 'warn' : ''}
            />
            {!state
              ? error
                ? tr('服务离线', 'Offline')
                : tr('正在连接…', 'Connecting…')
              : !state.enabled
                ? tr('监控未启动', 'Monitoring off')
                : state.online
                  ? tr('监控运行中', 'Monitoring')
                  : tr('本机离线，检测暂停', 'Offline; checks paused')}
          </span>
          <button
            className="icon icon-button"
            onClick={() => void load()}
            aria-label={tr('刷新', 'Refresh')}
          >
            <ArrowClockwise size={15} />
          </button>
          <button
            className="icon icon-button"
            onClick={() => setDialog('about')}
            aria-label={tr('关于与致谢', 'About')}
          >
            <Info size={15} />
          </button>
          {!embedded && (
            <>
              <button className="text" onClick={() => setLang(lang === 'en' ? 'zh-Hans' : 'en')}>
                {lang === 'en' ? '中文' : 'English'}
              </button>
              <button
                className="icon icon-button"
                aria-label={tr('主题', 'Theme')}
                onClick={() =>
                  setTheme(theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light')
                }
              >
                {theme === 'system' ? (
                  <Monitor size={15} />
                ) : theme === 'dark' ? (
                  <Moon size={15} />
                ) : (
                  <Sun size={15} />
                )}
              </button>
            </>
          )}
        </div>
      </div>
      <main className="main">
        {error && (
          <div className="notice error" role="alert">
            <WarningCircle size={16} />
            <span>{error}</span>
          </div>
        )}
        {setup && <SetupGuide state={state!} />}
        {state && !setup && state.providersError && (
          <div className="notice warn">
            <WarningCircle size={16} />
            <span>
              {tr('读取 Magpie provider 失败：', 'Could not read Magpie providers: ')}
              {state.providersError}
            </span>
          </div>
        )}
        {state && !setup && state.lastTailError && (
          <div className="notice warn">
            <WarningCircle size={16} />
            <span>
              {tr('读取用量日志失败：', 'Could not read the usage log: ')}
              {state.lastTailError}
            </span>
          </div>
        )}
        {state && !setup && tab !== 'settings' && (
          <div className="summary">
            <span>
              {tr(
                `${totals.providers} 个 provider · ${totals.lines} 条线路 · ${totals.active} 在用`,
                `${totals.providers} providers · ${totals.lines} lines · ${totals.active} in use`,
              )}
              {totals.quarantined > 0 && (
                <b className="red">
                  {tr(` · ${totals.quarantined} 已隔离`, ` · ${totals.quarantined} quarantined`)}
                </b>
              )}
            </span>
            <span className="bank">
              {state.bank.state === 'ready'
                ? tr(
                    `参考库 ${state.references.length} 个模型 · ${state.bank.builtAt ? clock(state.bank.builtAt) : ''}`,
                    `Reference: ${state.references.length} models · ${state.bank.builtAt ? clock(state.bank.builtAt) : ''}`,
                  )
                : tr('参考库未加载', 'Reference data not loaded')}
              {state.bank.update.state === 'failed' && (
                <span className="amber">{tr(' · 更新失败', ' · update failed')}</span>
              )}
              <button
                className="text"
                disabled={state.bank.checking || pending.has('bank')}
                onClick={() => void checkBank()}
              >
                {state.bank.checking || pending.has('bank')
                  ? tr('检查中…', 'Checking…')
                  : tr('检查更新', 'Check for updates')}
              </button>
            </span>
          </div>
        )}
        {state && !setup && tab !== 'history' && tab !== 'settings' && (
          <div className="filters">
            <input
              type="search"
              value={query}
              placeholder={tr(
                '搜索 provider、模型或指纹',
                'Search providers, models or fingerprints',
              )}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Legend />
            <span className="filters-actions">
              <button
                className="text"
                onClick={() =>
                  setOpen(
                    new Set(
                      tab === 'archive'
                        ? archiveGroups.map((group) => `archive:${group.key}`)
                        : groups.map((group) => group.key),
                    ),
                  )
                }
              >
                {tr('全部展开', 'Expand all')}
              </button>
              <button className="text" onClick={() => setOpen(new Set())}>
                {tr('全部折叠', 'Collapse all')}
              </button>
            </span>
          </div>
        )}
        {state && !setup && !loaded && tab !== 'settings' && (
          <div className="empty">{tr('加载中…', 'Loading…')}</div>
        )}
        {state && !setup && loaded && (tab === 'provider' || tab === 'fingerprint') && (
          <>
            {!groups.length && (
              <div className="empty">
                {query
                  ? tr('没有匹配的线路。', 'No lines match.')
                  : tr(
                      '还没有在用的线路：近 7 天用量日志里出现过的线路，以及设了常态监测的线路会显示在这里。',
                      'No lines in use yet: lines in the last 7 days of the usage log, and lines set to always watch, appear here.',
                    )}
              </div>
            )}
            <div className="groups">{groups.map((group) => card(group, false))}</div>
          </>
        )}
        {state && !setup && loaded && tab === 'archive' && (
          <>
            <p className="hint tab-hint">
              {tr(
                '手动归档的、provider 已关闭或已不存在的、无法检测的，以及 7 天没用过的线路。归档的线路不做任何自动检测，自称其他模型也不隔离、不通知，只记录用量；手动检测照常可用。自动归档的线路重新被使用或 provider 重新开启后，会回到主列表。',
                'Lines archived by hand, of a provider that is off or gone, that cannot be checked, or unused for 7 days. An archived line gets no check of its own accord, and a reply naming another model neither quarantines it nor notifies; its usage is still read, and a check by hand still runs. A line archived by itself comes back once it is used again or its provider is on again.',
              )}
            </p>
            {!archiveGroups.length ? (
              <div className="empty">
                {query
                  ? tr('没有匹配的线路。', 'No lines match.')
                  : tr('没有归档的线路。', 'No archived lines.')}
              </div>
            ) : (
              <div className="groups">{archiveGroups.map((group) => card(group, true))}</div>
            )}
          </>
        )}
        {state && !setup && tab === 'history' && (
          <section className="history-tab">
            <CheckHistory showLine stamp={state.lastTailAt || ''} />
          </section>
        )}
        {state && !setup && tab === 'settings' && (
          <SettingsPage state={state} onPolicy={() => void load()} />
        )}
      </main>
      {dialog === 'about' && (
        <AboutDialog version={state?.version} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

function Legend() {
  const items: [SlotState, string][] = [
    ['up', tr('正常（≥95%）', 'Up (95%+)')],
    ['degraded', tr('可用率 90%–95%', '90–95% up')],
    ['down', tr('可用率低于 90% / 不可用', 'Below 90% up / unreachable')],
    ['mismatch', tr('指纹不符 / 隔离', 'Mismatch')],
    ['none', tr('无请求', 'No traffic')],
  ];
  return (
    <span className="legend">
      {items.map(([state, label]) => (
        <span key={state}>
          <i className={state} />
          {label}
        </span>
      ))}
    </span>
  );
}

interface Actions {
  check: (lines: string[], key?: string) => void;
  configure: (line: string, patch: Record<string, unknown>) => void;
  release: (line: string) => void;
  archiveProvider: (id: string, archived: boolean, all?: boolean) => void;
}

function GroupCard({
  group,
  view,
  archiveList,
  open,
  onToggle,
  isOpen,
  toggle,
  enabled,
  pending,
  references,
  actions,
}: {
  group: Group;
  view: View;
  archiveList: boolean;
  open: boolean;
  onToggle: () => void;
  /** Open state of the cards inside: a fingerprint's providers. */
  isOpen: (key: string) => boolean;
  toggle: (key: string) => void;
  enabled: boolean;
  pending: Set<string>;
  references: { value: string; label: string }[];
  actions: Actions;
}) {
  const quarantined = group.rows.filter((row) => row.incident).length;
  const active = group.rows.filter((row) => row.active).length;
  const checkable = group.rows.filter(
    (row) => row.judgeable && !unreachable(row.archived) && !row.checking && !row.queued,
  );
  return (
    <section
      id={`group-${group.key}`}
      className={`group ${open ? 'open' : ''} ${group.off || group.missing ? 'off' : ''}`}
    >
      <div className="group-head">
        <button className="group-toggle" aria-expanded={open} onClick={onToggle}>
          <CaretRight size={12} className="chevron" />
          <span className="group-title">
            <strong>{group.title}</strong>
            {group.sub && <small>{group.sub}</small>}
          </span>
          <span className="group-badges">
            {group.off && <Badge tone="muted">{tr('已关闭', 'Off')}</Badge>}
            {group.missing && (
              <Badge tone="muted">{tr('Magpie 中已不存在', 'Gone from Magpie')}</Badge>
            )}
            {group.archived && <Badge tone="muted">{tr('已归档', 'Archived')}</Badge>}
            {quarantined > 0 && (
              <Badge tone="black">
                {tr(`${quarantined} 已隔离`, `${quarantined} quarantined`)}
              </Badge>
            )}
            {active > 0 && <Badge tone="green">{tr(`${active} 在用`, `${active} in use`)}</Badge>}
          </span>
          <span className="group-count">
            {view === 'provider'
              ? tr(
                  `${familiesOf(group.rows).length} 个模型`,
                  `${familiesOf(group.rows).length} model${familiesOf(group.rows).length === 1 ? '' : 's'}`,
                )
              : tr(
                  `${new Set(group.rows.map((row) => row.provider)).size} 个 provider · ${group.rows.length} 条线路`,
                  `${new Set(group.rows.map((row) => row.provider)).size} providers · ${group.rows.length} lines`,
                )}
          </span>
        </button>
        <button
          type="button"
          className="ctl group-check"
          title={
            checkable.length || !group.rows.length
              ? undefined
              : tr('组内线路都无法检测', 'Nothing in this group can be checked')
          }
          disabled={!enabled || !checkable.length || pending.has(`check:${group.key}`)}
          onClick={() =>
            actions.check(
              checkable.map((row) => row.line),
              group.key,
            )
          }
        >
          <Play size={12} />
          {tr('全部检测', 'Check all')}
        </button>
        {group.provider &&
          (archiveList ? (
            <>
              <UnarchiveButton
                label={tr(
                  '取消归档这个 provider 及其全部线路',
                  'Unarchive this provider and all its lines',
                )}
                disabled={!enabled || pending.has(`provider:${group.provider}`)}
                onUnarchive={() => actions.archiveProvider(group.provider!, false, true)}
              />
            </>
          ) : (
            <>
              <span className="ctl-gap" aria-hidden="true" />
              <ArchiveButton
                label={tr('归档这个 provider', 'Archive this provider')}
                confirm={tr('归档 provider', 'Archive provider')}
                disabled={!enabled || pending.has(`provider:${group.provider}`)}
                onArchive={() => actions.archiveProvider(group.provider!, true)}
              />
            </>
          ))}
      </div>
      {group.slots.length > 0 && (
        <div className="group-uptime">
          <Uptime value={group.uptime} slots={group.slots} />
        </div>
      )}
      {open && group.children && (
        <div className="group-rows nested-groups">
          {group.children.map((child) => (
            <GroupCard
              key={child.key}
              group={child}
              view="provider"
              archiveList={archiveList}
              open={isOpen(child.key)}
              onToggle={() => toggle(child.key)}
              isOpen={isOpen}
              toggle={toggle}
              enabled={enabled}
              pending={pending}
              references={references}
              actions={actions}
            />
          ))}
        </div>
      )}
      {open && !group.children && (
        <div className="group-rows">
          {familiesOf(group.rows).map((family) =>
            family.rows.length === 1 ? (
              <ModelRow
                key={family.key}
                row={family.rows[0]}
                archiveList={archiveList}
                enabled={enabled}
                pending={pending}
                references={references}
                actions={actions}
              />
            ) : (
              <ModelFamily
                key={family.key}
                rows={family.rows}
                archiveList={archiveList}
                enabled={enabled}
                pending={pending}
                references={references}
                actions={actions}
              />
            ),
          )}
        </div>
      )}
    </section>
  );
}

/** A model a provider serves through several keys: their strips folded as a provider's, each key a row inside. */
function ModelFamily({
  rows,
  archiveList,
  enabled,
  pending,
  references,
  actions,
}: {
  rows: Row[];
  archiveList: boolean;
  enabled: boolean;
  pending: Set<string>;
  references: { value: string; label: string }[];
  actions: Actions;
}) {
  const first = rows[0];
  const [open, setOpen] = useState(() => rows.some((row) => row.incident));
  const slots = useMemo(() => mergeSlots(rows.map((row) => row.slots)), [rows]);
  const quarantined = rows.filter((row) => row.incident).length;
  const active = rows.some((row) => row.active);
  const checkable = rows.filter(
    (row) => row.judgeable && !unreachable(row.archived) && !row.checking && !row.queued,
  );
  const busy = rows.some((row) => row.checking || row.queued);
  const tries = rows.reduce((sum, row) => sum + row.week.tries, 0);
  const failed = rows.reduce((sum, row) => sum + row.week.failed, 0);
  const id = `family:${first.provider}/${first.model}`;
  return (
    <div className={`model-row model-family ${open ? 'open' : ''}`}>
      <div className="model-top">
        <button
          type="button"
          className="family-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <CaretRight size={12} className="chevron" />
          {active && <i className="live" aria-label={tr('在用', 'In use')} />}
          <strong>{first.model}</strong>
          <small>{tr(`${rows.length} 个 Key`, `${rows.length} keys`)}</small>
          {busy && <CircleNotch size={12} className="spin" />}
          {quarantined > 0 && (
            <Badge tone="black">
              {quarantined === rows.length
                ? tr('全部已隔离', 'All quarantined')
                : tr(`${quarantined} 个 Key 已隔离`, `${quarantined} quarantined`)}
            </Badge>
          )}
        </button>
        <div className="model-controls">
          <button
            type="button"
            className="ctl"
            title={checkable.length ? undefined : tr('没有可检测的 Key', 'No key can be checked')}
            disabled={!enabled || !checkable.length || pending.has(`check:${id}`)}
            onClick={() =>
              actions.check(
                checkable.map((row) => row.line),
                id,
              )
            }
          >
            <Play size={11} />
            {tr('检测全部 Key', 'Check every key')}
          </button>
        </div>
      </div>
      <div className="model-meta">
        {tries > 0 && (
          <span>
            {tr(`近 7 天 · 请求 ${tries}`, `7 days · ${tries} tries`)}
            {failed ? tr(` · 失败 ${failed}`, ` · ${failed} failed`) : ''}
          </span>
        )}
        <span className="family-keys-summary">
          {rows.map((row) => (
            <span key={row.line}>
              Key {row.keyLabel}：{rowStatus(row).label}
              {row.rest ? ` · ${restLabel(row.rest)}` : ''}
            </span>
          ))}
        </span>
      </div>
      <Uptime value={slotPercent(slots)} slots={slots} />
      {open && (
        <div className="family-keys">
          {rows.map((row) => (
            <ModelRow
              key={row.line}
              row={row}
              asKey
              archiveList={archiveList}
              enabled={enabled}
              pending={pending}
              references={references}
              actions={actions}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ModelRow({
  row,
  asKey = false,
  archiveList,
  enabled,
  pending,
  references,
  actions,
}: {
  row: Row;
  /** One of a family's keys: named by its key, under the model. */
  asKey?: boolean;
  archiveList: boolean;
  enabled: boolean;
  pending: Set<string>;
  references: { value: string; label: string }[];
  actions: Actions;
}) {
  const [history, setHistory] = useState(false);
  const status = rowStatus(row);
  const check = row.check;
  const title = asKey ? `Key ${row.keyLabel}` : row.model;
  const sub = asKey
    ? row.keyLabel !== row.ref
      ? row.ref
      : ''
    : row.keyCount > 1
      ? `Key ${row.keyLabel}`
      : '';
  const configuring = pending.has(`config:${row.line}`);
  const options = useMemo(() => {
    const known = new Set(references.map((option) => option.value));
    return [
      ...row.expected
        .filter((model) => !known.has(model))
        .map((model) => ({ value: model, label: model })),
      ...references,
    ];
  }, [references, row.expected]);
  const week = metricsText(tr('近 7 天', '7 days'), row.week);
  const span = `${hourMinute(row.recentFrom)}–${hourMinute(row.recentTo)}`;
  const recent = metricsText(
    tr(`上个 5 分钟 ${span}（不含探针）`, `Last 5 minutes ${span} (no probes)`),
    row.recent,
  );
  const reference = referenceText(row.reference);
  return (
    <div className={`model-row ${asKey ? 'key-row' : ''} ${row.incident ? 'quarantined' : ''}`}>
      <div className="model-top">
        <div className="model-title">
          {row.active && <i className="live" aria-label={tr('在用', 'In use')} />}
          <strong>{title}</strong>
          {sub && <small>{sub}</small>}
          <Badge tone={status.tone}>
            {(row.checking || row.queued) && <CircleNotch size={11} className="spin" />}
            {status.label}
          </Badge>
          {row.rest && (
            <span className="badge amber" title={restTitle(row.rest)}>
              {restLabel(row.rest)}
            </span>
          )}
          {row.archived && <Badge tone="muted">{archiveLabel(row.archived)}</Badge>}
          {!row.picked && !row.incident && (
            <Badge tone="muted">{tr('未在 provider 中勾选', 'Not ticked in the provider')}</Badge>
          )}
        </div>
        <div className="model-controls">
          <SearchMenu
            multiple
            label={tr('目标指纹', 'Fingerprints')}
            value={row.expected}
            options={options}
            none={tr('未设目标指纹', 'No fingerprint')}
            placeholder={tr('搜索参考模型，可多选', 'Search references; pick several')}
            empty={tr('没有匹配的参考模型', 'No reference matches')}
            disabled={!enabled || configuring || !references.length}
            onChange={(expected) => actions.configure(row.line, { expected })}
          />
          <Toggle
            on={row.settings.always}
            label={tr('常态监测', 'Always watch')}
            hint={
              row.archived && !row.settings.always
                ? tr(
                    '打开会取消归档，并在每个时段检测一次',
                    'Turns it on by unarchiving, and checks it once a slot',
                  )
                : tr('没在使用时也每个时段检测一次', 'Check once a slot even when it is not in use')
            }
            disabled={!enabled || configuring}
            onChange={(always) =>
              actions.configure(row.line, {
                always,
                ...(always && row.archived ? { archived: false } : {}),
              })
            }
          />
          <Toggle
            on={row.settings.enforce}
            label={tr('不符即隔离', 'Quarantine')}
            hint={tr(
              '指纹不符时把它从 provider 的模型范围里移除；关掉则只通知',
              'Take the model out of the provider on a mismatch; off only notifies',
            )}
            disabled={!enabled || configuring}
            onChange={(enforce) => actions.configure(row.line, { enforce })}
          />
          {row.incident && (
            <button
              type="button"
              className="ctl"
              disabled={pending.has(`release:${row.line}`)}
              onClick={() => actions.release(row.line)}
            >
              {tr('解除隔离', 'Release')}
            </button>
          )}
          <button
            type="button"
            className="ctl primary"
            title={
              !row.judgeable
                ? tr('没有目标指纹，先在右侧选一个', 'No target fingerprint; pick one first')
                : unreachable(row.archived)
                  ? unreachableText(row.archived)
                  : undefined
            }
            disabled={
              !enabled ||
              !row.judgeable ||
              unreachable(row.archived) ||
              row.checking ||
              row.queued ||
              pending.has(`check:${row.line}`)
            }
            onClick={() => actions.check([row.line])}
          >
            {row.checking || row.queued ? (
              <CircleNotch size={12} className="spin" />
            ) : (
              <Play size={11} weight="fill" />
            )}
            {row.checking
              ? tr('检测中', 'Checking')
              : row.queued
                ? tr('排队中', 'Queued')
                : tr('检测', 'Check')}
          </button>
          <button
            type="button"
            className={`ctl square ${history ? 'on' : ''}`}
            aria-expanded={history}
            aria-label={tr('检测历史', 'Check history')}
            onClick={() => setHistory(!history)}
          >
            <ClockCounterClockwise size={14} />
          </button>
          {archiveList ? (
            row.archived === 'provider' ? (
              <UnarchiveButton
                label={tr('取消归档所属的 provider', 'Unarchive its provider')}
                disabled={!enabled || pending.has(`provider:${row.provider}`)}
                onUnarchive={() => actions.archiveProvider(row.provider, false)}
              />
            ) : (
              <UnarchiveButton
                label={tr('取消归档这条线路', 'Unarchive this line')}
                disabled={!enabled || configuring}
                onUnarchive={() => actions.configure(row.line, { archived: false })}
              />
            )
          ) : (
            <>
              <span className="ctl-gap" aria-hidden="true" />
              <ArchiveButton
                label={
                  row.incident
                    ? tr('已隔离的线路不能归档', 'A quarantined line cannot be archived')
                    : tr('归档这条线路', 'Archive this line')
                }
                confirm={tr('归档线路', 'Archive line')}
                disabled={!enabled || configuring || Boolean(row.incident)}
                onArchive={() => actions.configure(row.line, { archived: true })}
              />
            </>
          )}
        </div>
      </div>
      <div className="model-meta">
        {week && <span>{week}</span>}
        {recent && <span>{recent}</span>}
        {reference && <span>{reference}</span>}
        {row.lastSeen && (
          <span>{tr(`最近使用 ${ago(row.lastSeen)}`, `used ${ago(row.lastSeen)}`)}</span>
        )}
        {check && (
          <span>
            {tr(`上次检测 ${ago(check.at)}`, `checked ${ago(check.at)}`)}：{decisionLabel(check)}
            {check.prediction && !check.ok
              ? tr(`，指向 ${check.prediction}`, `, looks like ${check.prediction}`)
              : ''}
          </span>
        )}
      </div>
      <Uptime value={row.uptime} slots={row.slots} />
      {row.incident && (
        <div className="model-note black">
          {row.incident.reason}
          {' · '}
          {tr(
            `隔离于 ${ago(row.incident.createdAt)}`,
            `quarantined ${ago(row.incident.createdAt)}`,
          )}
          {' · '}
          {row.incident.kind === 'model'
            ? tr(
                `已从 Key ${row.keyLabel} 的模型列表移除`,
                `taken off key ${row.keyLabel}'s models`,
              )
            : row.incident.kind === 'key'
              ? tr(
                  `这个模型是 Key ${row.keyLabel} 唯一的模型，已关闭这把 Key`,
                  `the key ${row.keyLabel} served only this model, so it is off`,
                )
              : tr(
                  `Key ${row.keyLabel} 是这个 provider 唯一的 Key，已关闭 provider`,
                  `key ${row.keyLabel} is the provider's only one, so the provider is off`,
                )}
          {' · '}
          {row.incident.permanent
            ? tr(
                `永久隔离：${row.incident.permanent.reason}。不再自动复测；打开常态监测或手动解除隔离可恢复复测`,
                `off for good: ${row.incident.permanent.reason}. No retest of its own accord; turn on always-watch or release it by hand`,
              )
            : tr(`${ago(row.incident.retryAt)}复测`, `retest ${ago(row.incident.retryAt)}`)}
        </div>
      )}
      {row.anomalies.length > 0 && !row.incident && (
        <div className="model-note amber">
          {tr('本时段指标异动：', 'Anomalies this slot: ')}
          {row.anomalies.join('；')}
        </div>
      )}
      {row.suggestion && (
        <div className="model-note suggestion">
          <span>
            {tr(
              `最近一次检测指向 ${row.suggestion}，它和目标指纹是同一模型的不同版本。确认是同一个模型的话，可以把它加为可接受的指纹。`,
              `The last check pointed to ${row.suggestion}, another release of the expected model. If it is the same model, accept it as well.`,
            )}
          </span>
          <button
            type="button"
            className="ctl"
            disabled={!enabled || configuring}
            onClick={() =>
              actions.configure(row.line, { expected: [...row.expected, row.suggestion!] })
            }
          >
            <Plus size={12} />
            {tr(`接受 ${row.suggestion}`, `Accept ${row.suggestion}`)}
          </button>
        </div>
      )}
      {check?.error &&
        (checkOutcome(check) === 'inconclusive' ||
          (checkOutcome(check) === 'down' && !row.incident)) && (
          <div className="model-note muted clamp" title={check.error}>
            {check.error}
          </div>
        )}
      {!row.judgeable && (
        <div className="model-note muted">
          {tr(
            '参考库里没有和这个名字对应的指纹，在右上角选择目标指纹后才能检测。',
            'No reference matches this name; pick a fingerprint above to check it.',
          )}
        </div>
      )}
      {history && (
        <div className="model-history">
          <CheckHistory line={row.line} stamp={check?.at || ''} />
        </div>
      )}
    </div>
  );
}

/** A line's checks (or everyone's), newest first, a page at a time. */
function CheckHistory({
  line,
  showLine,
  stamp,
}: {
  line?: string;
  showLine?: boolean;
  /** Changes when a new check may have landed. */
  stamp: string;
}) {
  const [data, setData] = useState<CheckPage | null>(null);
  const [page, setPage] = useState(1);
  /** Past the first page the list is pinned to the newest check seen there. */
  const [until, setUntil] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  useEffect(() => {
    setPage(1);
    setUntil(undefined);
  }, [line]);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    const params = new URLSearchParams({ limit: String(HISTORY_PAGE), page: String(page) });
    if (line) params.set('line', line);
    if (until) params.set('until', until);
    api<CheckPage>(`api/lines/checks?${params}`)
      .then((next) => {
        if (!alive) return;
        setData(next);
        setProblem('');
      })
      .catch((e) => alive && setProblem(errorText(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [line, page, until, stamp]);
  const goTo = (next: number) => {
    if (!data || next === page || next < 1 || next > data.pages) return;
    if (next === 1) setUntil(undefined);
    else if (!until) setUntil(data.checks[0]?.at);
    setPage(next);
  };
  const checks = data?.checks || [];
  const toggle = (key: string) =>
    setOpen((before) => {
      const next = new Set(before);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  if (!checks.length)
    return (
      <p className="history-empty">
        {loading
          ? tr('正在读取…', 'Loading…')
          : problem || tr('还没有检测记录。', 'No checks yet.')}
      </p>
    );
  return (
    <div className="history">
      <table className="checks">
        <thead>
          <tr>
            <th>{tr('时间', 'Time')}</th>
            {showLine && <th>{tr('线路', 'Line')}</th>}
            <th>{tr('触发', 'Trigger')}</th>
            <th>{tr('结果', 'Result')}</th>
            <th>{tr('检测结果（概率）', 'Detected (probability)')}</th>
            <th>{tr('目标指纹', 'Expected')}</th>
            <th>{tr('样本 · 耗时', 'Samples · time')}</th>
            <th>{tr('说明', 'Note')}</th>
          </tr>
        </thead>
        <tbody>
          {checks.map((check) => {
            const outcome = checkOutcome(check);
            const key = `${check.line}@${check.at}`;
            const expanded = open.has(key);
            const truncated =
              check.sampleStates?.filter((sample) => sample.state === 'truncated').length || 0;
            return (
              <React.Fragment key={key}>
                <tr
                  className={`check-row ${expanded ? 'open' : ''}`}
                  aria-expanded={expanded}
                  title={tr(
                    '点击展开这条检测的请求与样本',
                    'Click for this check’s requests and samples',
                  )}
                  onClick={() => toggle(key)}
                >
                  <td className="time">
                    <span className="when">
                      <CaretRight size={10} weight="bold" className={expanded ? 'rot' : ''} />
                      {ago(check.at)}
                    </span>
                    <small>{clock(check.at)}</small>
                  </td>
                  {showLine && <td className="line">{check.name || check.line}</td>}
                  <td>{triggerLabel(check.trigger)}</td>
                  <td>
                    <Badge
                      tone={
                        outcome === 'pass'
                          ? 'green'
                          : outcome === 'mismatch'
                            ? 'black'
                            : outcome === 'down'
                              ? 'red'
                              : 'amber'
                      }
                    >
                      {decisionLabel(check)}
                    </Badge>
                  </td>
                  <td className="prediction">
                    <span>
                      {check.prediction || '—'}
                      {check.prediction ? percentText(check.probability) : ''}
                    </span>
                    {check.candidates && check.candidates.length > 1 && (
                      <small>
                        {tr('其次', 'then')} {check.candidates[1].model}
                        {percentText(check.candidates[1].probability)}
                      </small>
                    )}
                  </td>
                  <td className="expected">{check.expected?.join(' / ') || '—'}</td>
                  <td>
                    {tr(`${check.samples} 个`, `${check.samples}`)}
                    {check.durationMs ? ` · ${(check.durationMs / 1000).toFixed(1)}s` : ''}
                    {truncated > 0 && (
                      <small className="truncated">
                        {tr(` · 截断 ${truncated}`, ` · ${truncated} truncated`)}
                      </small>
                    )}
                  </td>
                  <td className="error" title={check.error || ''}>
                    {check.error && check.error.length > 42
                      ? `${check.error.slice(0, 42)}…`
                      : check.error || ''}
                  </td>
                </tr>
                {expanded && (
                  <tr className="check-detail-row">
                    <td colSpan={showLine ? 8 : 7}>
                      <CheckDetails check={check} />
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
      <div className="history-foot">
        <span>
          {tr(
            `共 ${data!.total} 条 · 每页 ${data!.pageSize} 条`,
            `${data!.total} checks · ${data!.pageSize} a page`,
          )}
        </span>
        {data!.newer > 0 && (
          <button className="text" onClick={() => goTo(1)}>
            {tr(`有 ${data!.newer} 条新记录，回到第 1 页`, `${data!.newer} newer · back to page 1`)}
          </button>
        )}
        {data!.pages > 1 && (
          <Pager page={data!.page} pages={data!.pages} busy={loading} onPage={goTo} />
        )}
        {problem && <span className="error">{problem}</span>}
      </div>
    </div>
  );
}

const HISTORY_PAGE = 20;

/** What one check's probe actually saw: each request, each reply, and the verdict. */
type ProbeTry = NonNullable<LineCheck['tries']>[number];

/** Repeats of one failure (a detector retrying a refusal) shown once, with a count. */
function groupTries(tries: ProbeTry[]) {
  const groups: { item: ProbeTry; count: number; key: string }[] = [];
  for (const item of tries) {
    const err = (item.err || '').replace(/\s*\(request id:[^)]*\)/gi, '').trim();
    const key = item.ok ? `ok\n${groups.length}` : `${item.status}\n${err}`;
    const same = groups.find((group) => group.key === key);
    if (same) same.count++;
    else groups.push({ item: { ...item, ...(err ? { err } : {}) }, count: 1, key });
  }
  return groups;
}

function CheckDetails({ check }: { check: LineCheck }) {
  const states = check.sampleStates || [];
  const count = (state: string) => states.filter((sample) => sample.state === state).length;
  const stopText = (stop: string) =>
    stop === 'max_tokens' || stop === 'length'
      ? tr('max_tokens（被截断）', 'max_tokens (truncated)')
      : stop;
  return (
    <div className="check-detail">
      <section>
        <h4>{tr('探针请求', 'Probe requests')}</h4>
        {check.requests?.length ? (
          <ul>
            {check.requests.map((request, index) => (
              <li key={index}>
                <span className="num">#{index + 1}</span>
                <span className={request.status >= 200 && request.status < 300 ? 'ok' : 'bad'}>
                  {request.status ? `HTTP ${request.status}` : tr('连接失败', 'No connection')}
                </span>
                {request.stop ? ` · ${tr('停止原因', 'stop')} ${stopText(request.stop)}` : ''}
                {(request.provider || request.model) &&
                  ` · ${request.provider || '?'}/${request.model || '?'}`}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">
            {tr('旧记录没有逐请求明细。', 'This older check kept no request detail.')}
          </p>
        )}
      </section>
      {check.tries?.length ? (
        <section>
          <h4>{tr('用量日志里的探针请求', 'Probe tries in the usage log')}</h4>
          <ul>
            {groupTries(check.tries).map(({ item, count }, index) => (
              <li key={index}>
                <span className="num">{count > 1 ? `×${count}` : `#${index + 1}`}</span>
                <span className={item.ok ? 'ok' : 'bad'}>
                  {item.status ? `HTTP ${item.status}` : tr('无状态码', 'No status')}
                  {item.ok ? '' : tr(' · 失败', ' · failed')}
                </span>
                {item.out !== undefined
                  ? tr(` · 输出 ${item.out} token`, ` · ${item.out} out`)
                  : ''}
                {item.err && <span className="detail-error"> · {item.err}</span>}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section>
        <h4>{tr('回复样本', 'Reply samples')}</h4>
        {states.length ? (
          <>
            <p>
              {tr(
                `完整 ${count('complete')} · 截断 ${count('truncated')} · 失败 ${count('failed')}`,
                `${count('complete')} complete · ${count('truncated')} truncated · ${count('failed')} failed`,
              )}
            </p>
            <ul>
              {states.map((sample, index) => (
                <li key={index}>
                  <span className="num">#{index + 1}</span>
                  {sample.state}
                  {sample.expected
                    ? tr(
                        `（${sample.count}/${sample.expected} 个数字）`,
                        ` (${sample.count}/${sample.expected} numbers)`,
                      )
                    : ''}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="muted">{tr('没有样本明细。', 'No sample detail.')}</p>
        )}
      </section>
      <section>
        <h4>{tr('判定', 'Verdict')}</h4>
        <p>
          {decisionLabel(check)}
          {` · ${tr('目标', 'expected')} ${check.expected?.join(' / ') || '—'}`}
        </p>
        {check.candidates?.length ? (
          <ul>
            {check.candidates.slice(0, 3).map((candidate) => (
              <li key={candidate.model}>
                {candidate.model}
                {percentText(candidate.probability)}
              </li>
            ))}
          </ul>
        ) : null}
        {check.error && <p className="detail-error">{check.error}</p>}
      </section>
    </div>
  );
}

/** The page numbers to show: the first, the last, and two either side of the current. */
function pageList(page: number, pages: number): (number | null)[] {
  const out: (number | null)[] = [];
  for (let at = 1; at <= pages; at++) {
    if (at === 1 || at === pages || Math.abs(at - page) <= 2) out.push(at);
    else if (out.at(-1) !== null) out.push(null);
  }
  return out;
}

function Pager({
  page,
  pages,
  busy,
  onPage,
}: {
  page: number;
  pages: number;
  busy: boolean;
  onPage: (page: number) => void;
}) {
  return (
    <nav className="pager" aria-label={tr('翻页', 'Pages')}>
      <button
        className="pager-step"
        disabled={busy || page <= 1}
        aria-label={tr('上一页', 'Previous page')}
        onClick={() => onPage(page - 1)}
      >
        <CaretLeft size={12} />
      </button>
      {pageList(page, pages).map((at, index) =>
        at === null ? (
          <span key={`gap-${index}`} className="pager-gap">
            …
          </span>
        ) : (
          <button
            key={at}
            className={`pager-page ${at === page ? 'on' : ''}`}
            aria-current={at === page ? 'page' : undefined}
            disabled={busy && at !== page}
            onClick={() => onPage(at)}
          >
            {at}
          </button>
        ),
      )}
      <button
        className="pager-step"
        disabled={busy || page >= pages}
        aria-label={tr('下一页', 'Next page')}
        onClick={() => onPage(page + 1)}
      >
        <CaretRight size={12} />
      </button>
    </nav>
  );
}

function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-head">
          <h2>{title}</h2>
          <button className="icon icon-button" aria-label={tr('关闭', 'Close')} onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function SetupGuide({ state }: { state: PageState }) {
  const rejected = state.setup === 'rejected';
  return (
    <section className="setup">
      <h2>
        {rejected
          ? tr('Magpie 没有接受这个 Admin Key', 'Magpie refused the Admin Key')
          : tr('先接上 Magpie 的管理 API', 'Connect Magpie’s management API first')}
      </h2>
      <p className="hint">
        {rejected
          ? tr(
              `读取 provider 时被拒绝：${state.providersError || ''}。通常是这个密钥没开管理 API，或密钥已被删除。按下面的步骤检查后重新保存。`,
              `Reading providers was refused: ${state.providersError || ''}. Usually the key does not have the management API on, or it was deleted. Check the steps below and save again.`,
            )
          : tr(
              '本插件通过 Magpie 的管理 API 读取 provider、隔离和恢复模型。没有开了管理 API 的网关密钥时，监控不会启动，也不显示线路。',
              'This plugin reads providers and quarantines or restores models through Magpie’s management API. Without a gateway key that has it on, monitoring stays off and no lines are shown.',
            )}
      </p>
      <ol className="setup-steps">
        {[
          tr(
            '在 Magpie 左侧点「网关」，把「局域网共享」从「本机」切到「局域网」。',
            'In Magpie, click 「Gateway」 on the left and switch sharing from 「This computer」 to 「Local network」.',
          ),
          tr(
            '点「添加网关密钥」，起个名字（例如 model-checker）。共享用的默认密钥开不了管理 API，要用新加的这把。',
            'Click 「Add gateway key」 and name it (for example model-checker). The default sharing key cannot get the management API; use the new one.',
          ),
          tr(
            '在这把密钥那一行点「⋯」→「高级」→「管理 API」→「仅限本机」。这一行出现「可管理 magpie」就好了。',
            'On that key’s row click 「…」 → 「Advanced」 → 「Management API」 → 「From this computer」. The row then shows 「Manages magpie」.',
          ),
          tr(
            '复制这把密钥，粘到下面的「Admin Key」，点「保存」。插件服务会重启，页面随后自动重新连接。',
            'Copy the key, paste it into 「Admin Key」 below and click 「Save」. The plugin service restarts and this page reconnects.',
          ),
        ].map((step, index) => (
          <li key={index}>
            {step.split(/「([^」]+)」/).map((part, at) =>
              at % 2 ? (
                <span key={at} className="ui-label">
                  {part}
                </span>
              ) : (
                part
              ),
            )}
          </li>
        ))}
      </ol>
      <p className="hint">
        {tr(
          'Magpie 没有给插件页面提供打开它其他页面的接口，「网关」页只能手动切过去。',
          'Magpie gives plugin pages no way to open its other pages, so Gateway has to be opened by hand.',
        )}
      </p>
      <SettingsForm state={state} />
    </section>
  );
}

/** The settings tab: the plugin's connection and the permanent-quarantine policy, each a card. */
function SettingsPage({ state, onPolicy }: { state: PageState; onPolicy: () => void }) {
  return (
    <div className="settings-page">
      <section className="group set-card">
        <header className="set-head">
          <h2>{tr('连接', 'Connection')}</h2>
          <p>
            {tr(
              '保存在 Magpie 为本插件保存的选项里。保存后 Magpie 会重启插件服务，页面随后自动重新连接。',
              'Kept in the options Magpie stores for this plugin. Saving restarts the plugin service, and this page reconnects.',
            )}
          </p>
        </header>
        <SettingsForm state={state} />
      </section>
      <PolicyCard policy={state.policy} enabled={state.enabled} onSaved={onPolicy} />
    </div>
  );
}

function SetRow({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="set-row">
      <div className="set-label">
        <strong>{title}</strong>
        {hint && <small>{hint}</small>}
      </div>
      <div className="set-control">{children}</div>
    </div>
  );
}

/** A whole number field that saves on blur or Enter. */
function NumberField({
  value,
  min,
  max,
  suffix,
  disabled,
  onSave,
}: {
  value: number;
  min: number;
  max: number;
  suffix: string;
  disabled?: boolean;
  onSave: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const next = Math.round(Number(draft));
    if (!Number.isFinite(next) || next < min || next > max) return setDraft(String(value));
    if (next !== value) onSave(next);
  };
  return (
    <span className="set-number">
      <input
        inputMode="numeric"
        value={draft}
        disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => event.key === 'Enter' && (event.target as HTMLInputElement).blur()}
      />
      <span>{suffix}</span>
    </span>
  );
}

function PolicyCard({
  policy,
  enabled,
  onSaved,
}: {
  policy: Policy;
  enabled: boolean;
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const save = async (patch: Record<string, unknown>) => {
    setBusy(true);
    setProblem('');
    try {
      await api('api/policy', patch);
      onSaved();
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const off = !enabled || busy;
  return (
    <section className="group set-card">
      <header className="set-head">
        <h2>{tr('永久隔离', 'Off for good')}</h2>
        <p>
          {tr(
            '隔离的线路每 2 小时复测一次。满足下面任一条件时改为永久隔离：这把 Key 的这个模型保持关闭，不再自动复测。按 7 天内的 2 小时时段计算，每个时段看它最后一次检测结论。开了常态监测的线路不会永久隔离；对永久隔离的线路打开常态监测，或手动解除隔离，都会恢复复测。',
            'A quarantined line is retested every two hours. Meeting either rule below turns it off for good: the model stays off this key and is not retested of its own accord. Rules read the two-hour slots of the last seven days, each by its last verdict. A line set to always watch is never off for good; turning always-watch on, or releasing it by hand, brings the retests back.',
          )}
        </p>
      </header>
      <SetRow
        title={tr('连续不符', 'In a row')}
        hint={tr(
          '最近连续这么多个检测过的时段都是指纹不符；中间通过一次就重新计数。默认 12 个，即复测整整一天都不符。',
          'This many judged slots in a row ended on a mismatch; a pass starts the count again. 12 by default: a whole day of retests.',
        )}
      >
        <NumberField
          value={policy.streak.count}
          min={1}
          max={84}
          suffix={tr('个时段', 'slots')}
          disabled={off || !policy.streak.on}
          onSave={(count) => void save({ streak: { count } })}
        />
        <Toggle
          on={policy.streak.on}
          label={tr('启用', 'On')}
          hint={tr('按连续不符永久隔离', 'Off for good by a run of mismatches')}
          disabled={off}
          onChange={(on) => void save({ streak: { on } })}
        />
      </SetRow>
      <SetRow
        title={tr('按不符比例', 'By share')}
        hint={tr(
          '7 天内有检测结论的时段里，不符的占比达到这个比例；检测过的时段太少时不算。用来处理通过和不符交替出现、连续计数一直被打断的线路。',
          'Of the slots with a verdict in seven days, this share or more were mismatches; too few judged slots do not count. It catches lines that alternate, whose run keeps being broken.',
        )}
      >
        <NumberField
          value={Math.round(policy.share.share * 100)}
          min={5}
          max={100}
          suffix="%"
          disabled={off || !policy.share.on}
          onSave={(share) => void save({ share: { share: share / 100 } })}
        />
        <NumberField
          value={policy.share.minSlots}
          min={1}
          max={84}
          suffix={tr('个时段起算', 'slots at least')}
          disabled={off || !policy.share.on}
          onSave={(minSlots) => void save({ share: { minSlots } })}
        />
        <Toggle
          on={policy.share.on}
          label={tr('启用', 'On')}
          hint={tr('按不符比例永久隔离', 'Off for good by share')}
          disabled={off}
          onChange={(on) => void save({ share: { on } })}
        />
      </SetRow>
      {problem && (
        <div className="notice error set-notice">
          <WarningCircle size={16} />
          <span>{problem}</span>
        </div>
      )}
    </section>
  );
}

function SettingsForm({ state }: { state: PageState }) {
  const [values, setValues] = useState({ apiKey: '', adminKey: '', port: '' });
  const [phase, setPhase] = useState<'loading' | 'ready' | 'unavailable' | 'saving' | 'saved'>(
    'loading',
  );
  const [reveal, setReveal] = useState(false);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let alive = true;
    pluginOptions()
      .then(async (bridge) => {
        if (!bridge) return alive && setPhase('unavailable');
        const current = await bridge.get();
        if (!alive) return;
        setValues({
          apiKey: text(current.apiKey),
          adminKey: text(current.adminKey),
          port: current.port === undefined || current.port === null ? '' : String(current.port),
        });
        setPhase('ready');
      })
      .catch(() => alive && setPhase('unavailable'));
    return () => {
      alive = false;
    };
  }, []);
  const save = async () => {
    setProblem('');
    const port = values.port.trim();
    if (port && (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535)) {
      setProblem(
        tr(
          '端口需要是 1024–65535 之间的整数。',
          'The port must be a whole number from 1024 to 65535.',
        ),
      );
      return;
    }
    setPhase('saving');
    try {
      const bridge = await pluginOptions();
      if (!bridge)
        throw new Error(tr('Magpie 页面桥不可用', 'The Magpie page bridge is unavailable'));
      const next: Record<string, unknown> = { ...(await bridge.get()) };
      for (const key of ['apiKey', 'adminKey'] as const) {
        const value = values[key].trim();
        if (value) next[key] = value;
        else delete next[key];
      }
      if (port) next.port = Number(port);
      else delete next.port;
      await bridge.set(next);
      setPhase('saved');
      // Magpie restarts its plugin host for the new options; loading the
      // launcher page starts it again and follows the port it now has.
      const launcher = boot().launcher;
      window.setTimeout(() => {
        if (launcher) location.replace(launcher);
        else location.reload();
      }, 1500);
    } catch (e) {
      setProblem(errorText(e));
      setPhase('ready');
    }
  };
  const editable = phase === 'ready' || phase === 'saving';
  const status = (set: boolean) =>
    set ? tr('当前服务：已设置', 'Service: set') : tr('当前服务：未设置', 'Service: not set');
  return (
    <div className="settings">
      <SetRow
        title="Admin Key"
        hint={
          <>
            {tr(
              '开了管理 API 的网关密钥。读取 provider 和 Key、隔离和恢复模型；不设置则监控不启动。',
              'A gateway key with the management API on. Reads providers and keys, quarantines and restores models; monitoring stays off without it.',
            )}{' '}
            {status(state.config.adminKey)}
          </>
        }
      >
        <input
          className="set-input"
          type={reveal ? 'text' : 'password'}
          value={values.adminKey}
          disabled={!editable}
          autoComplete="off"
          placeholder={tr('开了管理 API 的网关密钥', 'A gateway key with the management API on')}
          onChange={(event) => setValues({ ...values, adminKey: event.target.value })}
        />
      </SetRow>
      <SetRow
        title="API Key"
        hint={
          <>
            {tr(
              '发指纹探针用，要能请求被检测的 Key 和模型；留空就用 Admin Key。',
              'Sends the fingerprint probes and must reach the keys and models checked; empty uses the Admin Key.',
            )}{' '}
            {status(state.config.apiKey)}
          </>
        }
      >
        <input
          className="set-input"
          type={reveal ? 'text' : 'password'}
          value={values.apiKey}
          disabled={!editable}
          autoComplete="off"
          placeholder={tr('留空则用 Admin Key', 'Empty: the Admin Key')}
          onChange={(event) => setValues({ ...values, apiKey: event.target.value })}
        />
      </SetRow>
      <SetRow
        title={tr('端口', 'Port')}
        hint={tr(
          `插件本地服务的端口，留空用默认 ${DEFAULT_PORT}。当前服务：${state.config.port}`,
          `The plugin service's local port; empty uses ${DEFAULT_PORT}. Service: ${state.config.port}`,
        )}
      >
        <input
          className="set-input short"
          inputMode="numeric"
          value={values.port}
          disabled={!editable}
          placeholder={String(DEFAULT_PORT)}
          onChange={(event) => setValues({ ...values, port: event.target.value })}
        />
      </SetRow>
      {phase === 'unavailable' && (
        <div className="notice warn set-notice">
          <WarningCircle size={16} />
          <span>
            {tr(
              '只有在 Magpie 窗口里打开本页时才能修改连接设置；单独运行服务时用环境变量 MAGPIE_FINGERPRINT_API_KEY、MAGPIE_FINGERPRINT_ADMIN_KEY、MAGPIE_FINGERPRINT_PORT。',
              'Connection settings can be changed only with this page open in Magpie; a standalone service reads MAGPIE_FINGERPRINT_API_KEY, MAGPIE_FINGERPRINT_ADMIN_KEY and MAGPIE_FINGERPRINT_PORT.',
            )}
          </span>
        </div>
      )}
      {problem && (
        <div className="notice error set-notice">
          <WarningCircle size={16} />
          <span>{problem}</span>
        </div>
      )}
      {phase === 'saved' && (
        <div className="notice ok set-notice">
          <CircleNotch size={16} className="spin" />
          <span>{tr('已保存，插件服务正在重启…', 'Saved; the plugin service is restarting…')}</span>
        </div>
      )}
      <div className="set-foot">
        <Toggle
          on={reveal}
          label={tr('显示密钥', 'Show keys')}
          hint={tr('显示输入框里的密钥', 'Show the keys in the fields')}
          onChange={setReveal}
        />
        <button
          type="button"
          className="ctl primary"
          disabled={phase !== 'ready'}
          onClick={() => void save()}
        >
          {phase === 'saving' ? tr('保存中…', 'Saving…') : tr('保存', 'Save')}
        </button>
      </div>
    </div>
  );
}

const CREDITS = [
  {
    name: 'KaranocaVe/magpie-fingerprint',
    url: 'https://github.com/KaranocaVe/magpie-fingerprint',
    zh: '本项目 fork 自它：指纹探针、判定逻辑、页面骨架和图标都来自这里。',
    en: 'This project is forked from it: the fingerprint probe, verdict, page scaffolding and icon come from it.',
  },
  {
    name: 'Ikaleio/lm-detector（lmfpd-sdk）',
    url: 'https://github.com/Ikaleio/lm-detector',
    zh: '指纹检测算法与参考数据。',
    en: 'The fingerprint detector and its reference data.',
  },
  {
    name: 'mu-zi-lee/magpie-intelligence-check',
    url: 'https://github.com/mu-zi-lee/magpie-intelligence-check',
    zh: '持续监测线路的思路参考。',
    en: 'Inspiration for watching lines continuously.',
  },
  {
    name: 'yetone/magpie',
    url: 'https://github.com/yetone/magpie',
    zh: '网关、管理 API、插件运行时与页面桥。',
    en: 'The gateway, management API, plugin runtime and page bridge.',
  },
];

function AboutDialog({ version, onClose }: { version?: string; onClose: () => void }) {
  return (
    <Dialog title={tr('关于与致谢', 'About')} onClose={onClose}>
      <div className="about">
        <p>
          <strong>{tr('模型线路检查', 'Model Checker')}</strong>
          {version ? ` v${version}` : ''}
        </p>
        <p className="hint">
          {tr(
            '监控实际在用的 provider/模型：在用线路每 20 分钟测一次指纹；每 5 分钟把指标和上次通过检测前的参考段比，异动就提前检测；回复自称其他模型时立即隔离再检测，会话内缓存连续冷掉也立即检测。指纹是唯一判定标准，不符即通过管理 API 隔离该模型，之后每个两小时时段复测一次。',
            'Watches the provider/models in use: a line in use is fingerprinted every 20 minutes; every 5 minutes its figures are held against the stretch before its last pass, and an anomaly checks it early; a reply that names another model quarantines it at once and checks it, as cold misses in a conversation check it. The fingerprint is the only verdict, and a mismatch quarantines the model through the management API, retested once every two-hour slot.',
          )}
        </p>
        <p>
          <a
            href="https://github.com/AIchanKimi/magpie-model-checker"
            target="_blank"
            rel="noreferrer"
          >
            github.com/AIchanKimi/magpie-model-checker
          </a>
        </p>
        <h3>{tr('致谢与参考项目', 'Thanks and references')}</h3>
        <ul>
          {CREDITS.map((credit) => (
            <li key={credit.url}>
              <a href={credit.url} target="_blank" rel="noreferrer">
                {credit.name}
              </a>
              <span>{tr(credit.zh, credit.en)}</span>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}

createRoot(document.getElementById('root')!).render(<App />);

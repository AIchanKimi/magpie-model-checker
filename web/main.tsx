import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowClockwise,
  CaretRight,
  Check,
  CircleNotch,
  ClockCounterClockwise,
  Gear,
  Info,
  Moon,
  Monitor,
  Play,
  Sun,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import {
  mergeSlots,
  type LineCheck,
  type ModelView,
  type PageState,
  type SlotState,
  type UptimeSlot,
} from '../src/monitor-types';
import { embedded, pluginOptions, subscribeTheme } from './magpie';
import { AppMenu } from './AppMenu';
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
const sameRef = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && normalize(a) === normalize(b));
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
    case 'route_mismatch':
      return tr('路由不符', 'Route mismatch');
    case 'unknown_model':
      return tr('参考库无此模型', 'Not in the reference');
    case 'busy':
      return tr('正在检测', 'Checking');
    default:
      return tr('检测出错', 'Check failed');
  }
}

type Tone = 'green' | 'amber' | 'red' | 'blue' | 'muted';

function rowStatus(row: ModelView): { tone: Tone; label: string } {
  if (row.checking) return { tone: 'blue', label: tr('检测中', 'Checking') };
  if (row.queued) return { tone: 'blue', label: tr('排队中', 'Queued') };
  if (row.incident) return { tone: 'red', label: tr('已隔离', 'Quarantined') };
  if (!row.judgeable) return { tone: 'muted', label: tr('无对应指纹', 'No reference') };
  const check = row.check;
  if (!check) return { tone: 'muted', label: tr('未检测', 'Not checked') };
  if (check.ok) return { tone: 'green', label: tr('指纹相符', 'Matches') };
  if (check.decision === 'error' || check.decision === 'busy')
    return { tone: 'amber', label: tr('检测出错', 'Check failed') };
  return { tone: 'amber', label: tr('不符（未隔离）', 'Mismatch (kept on)') };
}

function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

const slotLabel = (state: SlotState) =>
  state === 'up'
    ? tr('正常', 'Up')
    : state === 'degraded'
      ? tr('有异常', 'Degraded')
      : state === 'down'
        ? tr('已隔离', 'Quarantined')
        : tr('无数据', 'No data');

function slotTitle(slot: UptimeSlot) {
  const from = new Date(slot.from);
  const to = new Date(slot.to);
  const day = from.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
  const time = (value: Date) =>
    value.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  const checks = slot.checks
    ? tr(` · ${slot.checks} 次检测`, ` · ${slot.checks} check${slot.checks === 1 ? '' : 's'}`)
    : '';
  return `${day} ${time(from)}–${time(to)} · ${slotLabel(slot.state)}${checks}`;
}

function Uptime({
  value,
  slots,
  since,
}: {
  value: number | null;
  slots: UptimeSlot[];
  since?: string | null;
}) {
  const percent = value === null ? null : value * 100;
  const tone: Tone =
    percent === null ? 'muted' : percent >= 99.5 ? 'green' : percent >= 95 ? 'amber' : 'red';
  const title =
    percent === null
      ? tr('还没有真正判定过的检测', 'No verdict yet')
      : since
        ? tr(
            `近 7 天（自 ${clock(since)} 首次检测起）未被隔离的时间占比`,
            `Share of the last 7 days (since the first check, ${clock(since)}) not quarantined`,
          )
        : tr('近 7 天未被隔离的时间占比', 'Share of the last 7 days not quarantined');
  return (
    <div className="uptime">
      <div className="uptime-bars" role="img" aria-label={tr('近 7 天状态', 'Last 7 days')}>
        {slots.map((slot) => (
          <i key={slot.from} className={slot.state} title={slotTitle(slot)} />
        ))}
      </div>
      <b className={tone} title={title}>
        {percent === null
          ? '—'
          : `${percent >= 100 ? '100' : percent <= 0 ? '0' : percent.toFixed(2)}%`}
      </b>
    </div>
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

type Row = ModelView & { providerName: string; providerOff: boolean };
type View = 'provider' | 'claimed' | 'fingerprint';
interface Group {
  key: string;
  title: string;
  sub: string;
  off: boolean;
  missing: boolean;
  uptime: number | null;
  slots: UptimeSlot[];
  rows: Row[];
}

const average = (values: (number | null)[]) => {
  const known = values.filter((value): value is number => value !== null);
  return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : null;
};

function groupsOf(state: PageState, view: View, query: string, showOff: boolean) {
  const needle = query.trim().toLowerCase();
  const matches = (row: Row) =>
    !needle ||
    [row.provider, row.providerName, row.model, row.claims || '', row.autoClaims || '']
      .join(' ')
      .toLowerCase()
      .includes(needle);
  const rows: Row[] = state.providers.flatMap((provider) =>
    provider.models.map((model) => ({
      ...model,
      providerName: provider.name,
      providerOff: provider.off,
    })),
  );
  let hidden = 0;
  const visible = rows.filter((row) => {
    if (!matches(row)) return false;
    if (row.providerOff && !showOff && !row.incident) {
      hidden++;
      return false;
    }
    return true;
  });
  const groups = new Map<string, Group>();
  const names = new Map(state.references.map((reference) => [reference.id, reference.name]));
  for (const row of visible) {
    const key =
      view === 'provider'
        ? `provider:${row.provider}`
        : view === 'claimed'
          ? `claimed:${normalize(row.model)}`
          : `fingerprint:${row.claims || ''}`;
    let group = groups.get(key);
    if (!group) {
      const provider = state.providers.find((item) => item.id === row.provider);
      group =
        view === 'provider'
          ? {
              key,
              title: row.providerName,
              sub: row.providerName !== row.provider ? row.provider : '',
              off: Boolean(provider?.off),
              missing: Boolean(provider?.missing),
              uptime: provider?.uptime ?? null,
              slots: provider?.slots ?? [],
              rows: [],
            }
          : view === 'claimed'
            ? {
                key,
                title: row.model,
                sub: '',
                off: false,
                missing: false,
                uptime: null,
                slots: [],
                rows: [],
              }
            : {
                key,
                title: row.claims || tr('没有对应的指纹', 'No matching reference'),
                sub:
                  row.claims && names.get(row.claims) !== row.claims
                    ? names.get(row.claims) || ''
                    : '',
                off: false,
                missing: false,
                uptime: null,
                slots: [],
                rows: [],
              };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  const list = [...groups.values()];
  for (const group of list)
    if (view !== 'provider') {
      group.uptime = average(group.rows.map((row) => row.uptime));
      group.slots = mergeSlots(group.rows.map((row) => row.slots));
    }
  const rank = (group: Group) =>
    group.rows.some((row) => row.incident)
      ? 0
      : group.rows.some((row) => row.active)
        ? 1
        : group.off || group.missing
          ? 3
          : 2;
  list.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
  return { groups: list, hidden };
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
  const [view, setView] = useState<View>(() => {
    try {
      const saved = localStorage.getItem('mc-view');
      return saved === 'claimed' || saved === 'fingerprint' ? saved : 'provider';
    } catch {
      return 'provider';
    }
  });
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(boot().initialProvider ? [`provider:${boot().initialProvider}`] : []),
  );
  const [query, setQuery] = useState('');
  const [showOff, setShowOff] = useState(false);
  const [dialog, setDialog] = useState<'settings' | 'about' | null>(null);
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
      localStorage.setItem('mc-view', view);
    } catch {}
  }, [view]);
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
      setView('provider');
      setOpen((current) => new Set([...current, `provider:${id}`]));
      focus.current = id;
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await api<PageState>('api/overview');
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
  }, [load]);
  useEffect(() => {
    if (!state || !focus.current) return;
    const target = document.getElementById(`group-provider:${focus.current}`);
    if (target) {
      target.scrollIntoView({ block: 'start' });
      focus.current = '';
    }
  }, [state, view]);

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
  const check = (lines: string[], key = lines[0]) =>
    act(`check:${key}`, 'api/lines/check', { lines });
  const configure = (line: string, patch: Record<string, unknown>) =>
    act(`config:${line}`, 'api/lines/config', { line, ...patch });
  const release = (line: string) => act(`release:${line}`, 'api/lines/unquarantine', { line });
  const checkBank = () => act('bank', 'api/bank/check', {});

  const { groups, hidden } = useMemo(
    () => (state ? groupsOf(state, view, query, showOff) : { groups: [], hidden: 0 }),
    [state, view, query, showOff, lang],
  );
  const totals = useMemo(() => {
    const rows = state?.providers.flatMap((provider) => provider.models) || [];
    return {
      providers: state?.providers.length || 0,
      lines: rows.length,
      active: rows.filter((row) => row.active).length,
      quarantined: rows.filter((row) => row.incident).length,
    };
  }, [state]);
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

  return (
    <div className={`app-shell ${embedded ? 'embedded' : 'standalone'}`}>
      {!embedded && <h1 className="standalone-title">{tr('模型线路检查', 'Model Checker')}</h1>}
      <div className="page-tools">
        <nav className="segs" aria-label={tr('分组方式', 'Group by')}>
          {(
            [
              ['provider', tr('按 Provider', 'By provider')],
              ['claimed', tr('按宣称模型', 'By claimed model')],
              ['fingerprint', tr('按指纹', 'By fingerprint')],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              className={`opt ${view === value ? 'on' : ''}`}
              aria-pressed={view === value}
              onClick={() => setView(value)}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="page-status">
          <span className="service-dot" role="status">
            <i className={state?.enabled && !error ? '' : 'bad'} />
            {!state
              ? error
                ? tr('服务离线', 'Offline')
                : tr('正在连接…', 'Connecting…')
              : state.enabled
                ? tr('监控运行中', 'Monitoring')
                : tr('监控未启动', 'Monitoring off')}
          </span>
          <button
            className="icon icon-button"
            onClick={() => void load()}
            aria-label={tr('刷新', 'Refresh')}
            title={tr('刷新', 'Refresh')}
          >
            <ArrowClockwise size={15} />
          </button>
          <button
            className="icon icon-button"
            onClick={() => setDialog('settings')}
            aria-label={tr('设置', 'Settings')}
            title={tr('设置', 'Settings')}
          >
            <Gear size={15} />
          </button>
          <button
            className="icon icon-button"
            onClick={() => setDialog('about')}
            aria-label={tr('关于与致谢', 'About')}
            title={tr('关于与致谢', 'About')}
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
        {state && !state.enabled && (
          <div className="notice warn">
            <WarningCircle size={16} />
            <span>{state.reason}</span>
            <button className="text primary" onClick={() => setDialog('settings')}>
              {tr('打开设置', 'Open settings')}
            </button>
          </div>
        )}
        {state?.providersError && (
          <div className="notice warn">
            <WarningCircle size={16} />
            <span>
              {tr('读取 Magpie provider 失败：', 'Could not read Magpie providers: ')}
              {state.providersError}
            </span>
          </div>
        )}
        {state?.lastTailError && (
          <div className="notice warn">
            <WarningCircle size={16} />
            <span>
              {tr('读取用量日志失败：', 'Could not read the usage log: ')}
              {state.lastTailError}
            </span>
          </div>
        )}
        {state && (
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
                <span className="amber" title={state.bank.update.error}>
                  {tr(' · 更新失败', ' · update failed')}
                </span>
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
        {state && (
          <div className="filters">
            <input
              type="search"
              value={query}
              placeholder={tr('搜索 provider 或模型', 'Search providers or models')}
              onChange={(event) => setQuery(event.target.value)}
            />
            <label className="check">
              <input
                type="checkbox"
                checked={showOff}
                onChange={(event) => setShowOff(event.target.checked)}
              />
              {tr('显示已关闭的 provider', 'Show providers that are off')}
              {hidden > 0 && !showOff && <small>({hidden})</small>}
            </label>
            <span className="filters-actions">
              <button className="text" onClick={() => setOpen(new Set(groups.map((g) => g.key)))}>
                {tr('全部展开', 'Expand all')}
              </button>
              <button className="text" onClick={() => setOpen(new Set())}>
                {tr('全部折叠', 'Collapse all')}
              </button>
            </span>
          </div>
        )}
        {state && !groups.length && (
          <div className="empty">
            {query
              ? tr('没有匹配的线路。', 'No lines match.')
              : tr(
                  '还没有线路：provider 列表里勾选的模型、用量日志里出现过的线路都会显示在这里。',
                  'No lines yet: models ticked in a provider and lines seen in the usage log appear here.',
                )}
          </div>
        )}
        <div className="groups">
          {state &&
            groups.map((group) => (
              <GroupCard
                key={group.key}
                group={group}
                view={view}
                open={open.has(group.key)}
                onToggle={() => toggle(group.key)}
                enabled={state.enabled}
                pending={pending}
                references={referenceOptions}
                onCheck={check}
                onConfigure={configure}
                onRelease={release}
              />
            ))}
        </div>
        {state && state.recent.length > 0 && (
          <details className="recent">
            <summary>
              <ClockCounterClockwise size={14} />
              {tr(`最近检测（${state.recent.length}）`, `Recent checks (${state.recent.length})`)}
            </summary>
            <CheckList checks={state.recent} showLine />
          </details>
        )}
      </main>
      {dialog === 'settings' && state && (
        <SettingsDialog state={state} onClose={() => setDialog(null)} />
      )}
      {dialog === 'about' && (
        <AboutDialog version={state?.version} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

function GroupCard({
  group,
  view,
  open,
  onToggle,
  enabled,
  pending,
  references,
  onCheck,
  onConfigure,
  onRelease,
}: {
  group: Group;
  view: View;
  open: boolean;
  onToggle: () => void;
  enabled: boolean;
  pending: Set<string>;
  references: { value: string; label: string }[];
  onCheck: (lines: string[], key?: string) => void;
  onConfigure: (line: string, patch: Record<string, unknown>) => void;
  onRelease: (line: string) => void;
}) {
  const quarantined = group.rows.filter((row) => row.incident).length;
  const active = group.rows.filter((row) => row.active).length;
  const checkable = group.rows.filter((row) => row.judgeable && !row.checking && !row.queued);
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
            {quarantined > 0 && (
              <Badge tone="red">{tr(`${quarantined} 已隔离`, `${quarantined} quarantined`)}</Badge>
            )}
            {active > 0 && <Badge tone="green">{tr(`${active} 在用`, `${active} in use`)}</Badge>}
          </span>
          <span className="group-count">
            {view === 'provider'
              ? tr(
                  `${group.rows.length} 个模型`,
                  `${group.rows.length} model${group.rows.length === 1 ? '' : 's'}`,
                )
              : tr(
                  `${group.rows.length} 个 provider`,
                  `${group.rows.length} provider${group.rows.length === 1 ? '' : 's'}`,
                )}
          </span>
        </button>
        <button
          type="button"
          className="ctl group-check"
          disabled={!enabled || !checkable.length || pending.has(`check:${group.key}`)}
          title={tr(
            '检测这一组里所有能判定的线路',
            'Check every line in this group that has a reference',
          )}
          onClick={() =>
            onCheck(
              checkable.map((row) => row.line),
              group.key,
            )
          }
        >
          <Play size={12} />
          {tr('全部检测', 'Check all')}
        </button>
      </div>
      {group.slots.length > 0 && (
        <div className="group-uptime">
          <Uptime value={group.uptime} slots={group.slots} />
        </div>
      )}
      {open && (
        <div className="group-rows">
          {group.rows.map((row) => (
            <ModelRow
              key={row.line}
              row={row}
              view={view}
              enabled={enabled}
              pending={pending}
              references={references}
              onCheck={onCheck}
              onConfigure={onConfigure}
              onRelease={onRelease}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ModelRow({
  row,
  view,
  enabled,
  pending,
  references,
  onCheck,
  onConfigure,
  onRelease,
}: {
  row: Row;
  view: View;
  enabled: boolean;
  pending: Set<string>;
  references: { value: string; label: string }[];
  onCheck: (lines: string[], key?: string) => void;
  onConfigure: (line: string, patch: Record<string, unknown>) => void;
  onRelease: (line: string) => void;
}) {
  const [history, setHistory] = useState(false);
  const status = rowStatus(row);
  const check = row.check;
  const title = view === 'provider' ? row.model : row.providerName;
  const sub = view === 'provider' ? '' : row.model;
  const configuring = pending.has(`config:${row.line}`);
  const fingerprintOptions = useMemo(
    () => [
      {
        value: '',
        label: row.autoClaims
          ? tr(`自动：${row.autoClaims}`, `Auto: ${row.autoClaims}`)
          : tr('自动：无匹配', 'Auto: no match'),
      },
      ...references,
    ],
    [references, row.autoClaims, language],
  );
  const metrics = [
    row.ttftMs !== null ? `TTFT ${Math.round(row.ttftMs)} ms` : '',
    row.speed !== null ? `${row.speed.toFixed(1)} tok/s` : '',
    row.samples > 0
      ? tr(
          `失败 ${(row.failureRate * 100).toFixed(0)}%`,
          `${(row.failureRate * 100).toFixed(0)}% failed`,
        )
      : '',
    row.cacheHitRate !== null
      ? tr(
          `缓存 ${(row.cacheHitRate * 100).toFixed(0)}%`,
          `cache ${(row.cacheHitRate * 100).toFixed(0)}%`,
        )
      : '',
  ].filter(Boolean);
  return (
    <div className={`model-row ${row.incident ? 'quarantined' : ''}`}>
      <div className="model-main">
        <div className="model-title">
          {row.active && (
            <i className="live" title={tr('最近 10 分钟有请求', 'Used in the last 10 minutes')} />
          )}
          <strong>{title}</strong>
          {sub && <small>{sub}</small>}
          <Badge tone={status.tone}>
            {(row.checking || row.queued) && <CircleNotch size={11} className="spin" />}
            {status.label}
          </Badge>
          {!row.picked && !row.incident && (
            <Badge tone="muted">{tr('未在 provider 中勾选', 'Not ticked in the provider')}</Badge>
          )}
        </div>
        <div className="model-meta">
          {metrics.length > 0 && <span>{metrics.join(' · ')}</span>}
          {row.lastSeen && (
            <span>{tr(`最近使用 ${ago(row.lastSeen)}`, `used ${ago(row.lastSeen)}`)}</span>
          )}
          {check && (
            <span title={clock(check.at)}>
              {tr(`上次检测 ${ago(check.at)}`, `checked ${ago(check.at)}`)}：{decisionLabel(check)}
              {check.prediction && !check.ok
                ? tr(`，指向 ${check.prediction}`, `, looks like ${check.prediction}`)
                : ''}
              {check.expected && !sameRef(check.expected, row.claims)
                ? tr(`（当时按 ${check.expected} 判定）`, ` (judged against ${check.expected})`)
                : ''}
            </span>
          )}
        </div>
        <Uptime value={row.uptime} slots={row.slots} since={row.since} />
        {row.incident && (
          <div className="model-note red">
            {row.incident.reason}
            {' · '}
            {tr(
              `隔离于 ${ago(row.incident.createdAt)}`,
              `quarantined ${ago(row.incident.createdAt)}`,
            )}
            {' · '}
            {tr(`${ago(row.incident.retryAt)}自动复测`, `retest ${ago(row.incident.retryAt)}`)}
            {row.incident.kind === 'provider' &&
              tr('（已关闭整个 provider）', ' (the whole provider is off)')}
          </div>
        )}
        {row.anomaly && !row.incident && <div className="model-note amber">{row.anomaly}</div>}
        {check?.error && !check.ok && <div className="model-note muted">{check.error}</div>}
        {!row.judgeable && (
          <div className="model-note muted">
            {tr(
              '参考库里没有和这个名字对应的指纹，在右侧手动指定后才能检测。',
              'No reference matches this name; pick one on the right to check it.',
            )}
          </div>
        )}
      </div>
      <div className="model-controls">
        <SearchMenu
          label={tr('匹配指纹', 'Fingerprint')}
          value={row.settings.expected || ''}
          options={fingerprintOptions}
          pinned={1}
          placeholder={tr('搜索参考模型', 'Search references')}
          empty={tr('没有匹配的参考模型', 'No reference matches')}
          disabled={!enabled || configuring || !references.length}
          onChange={(value) => onConfigure(row.line, { expected: value || null })}
        />
        <Toggle
          on={row.settings.always}
          label={tr('常态监测', 'Always watch')}
          hint={tr(
            '没在使用时也按周期检测这条线路',
            'Check the line on schedule even when it is not in use',
          )}
          disabled={!enabled || configuring}
          onChange={(always) => onConfigure(row.line, { always })}
        />
        <Toggle
          on={row.settings.enforce}
          label={tr('不符即隔离', 'Quarantine')}
          hint={tr(
            '指纹不符时把它从 provider 的模型范围里移除；关掉则只通知',
            'Take the model out of the provider on a mismatch; off only notifies',
          )}
          disabled={!enabled || configuring}
          onChange={(enforce) => onConfigure(row.line, { enforce })}
        />
        <span className="ctl-gap" />
        {row.incident && (
          <button
            type="button"
            className="ctl"
            disabled={pending.has(`release:${row.line}`)}
            onClick={() => onRelease(row.line)}
          >
            {tr('解除隔离', 'Release')}
          </button>
        )}
        <button
          type="button"
          className="ctl primary"
          disabled={
            !enabled ||
            !row.judgeable ||
            row.checking ||
            row.queued ||
            pending.has(`check:${row.line}`)
          }
          onClick={() => onCheck([row.line])}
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
          title={tr('检测历史', 'Check history')}
          onClick={() => setHistory(!history)}
        >
          <ClockCounterClockwise size={14} />
        </button>
      </div>
      {history && (
        <div className="model-history">
          {row.checks.length ? (
            <CheckList checks={row.checks} />
          ) : (
            <p>{tr('这条线路还没有检测记录。', 'No checks for this line yet.')}</p>
          )}
        </div>
      )}
    </div>
  );
}

function CheckList({ checks, showLine }: { checks: LineCheck[]; showLine?: boolean }) {
  return (
    <table className="checks">
      <tbody>
        {checks.map((check) => (
          <tr key={`${check.line}@${check.at}`}>
            <td title={clock(check.at)}>{ago(check.at)}</td>
            {showLine && <td className="line">{check.line}</td>}
            <td>
              <Badge
                tone={
                  check.ok
                    ? 'green'
                    : check.decision === 'error' || check.decision === 'busy'
                      ? 'amber'
                      : 'red'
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
                <small
                  title={check.candidates
                    .map((item) => `${item.model}${percentText(item.probability)}`)
                    .join('\n')}
                >
                  {tr('其次', 'then')} {check.candidates[1].model}
                  {percentText(check.candidates[1].probability)}
                </small>
              )}
            </td>
            <td className="expected">
              {check.expected ? tr(`按 ${check.expected} 判定`, `vs ${check.expected}`) : ''}
            </td>
            <td>
              {tr(`${check.samples} 个样本`, `${check.samples} samples`)}
              {check.durationMs ? ` · ${(check.durationMs / 1000).toFixed(1)}s` : ''}
            </td>
            <td className="error">{check.error || ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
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

function SettingsDialog({ state, onClose }: { state: PageState; onClose: () => void }) {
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
  return (
    <Dialog title={tr('设置', 'Settings')} onClose={onClose}>
      <div className="settings">
        <p className="hint">
          {tr(
            '这里的输入框写回 Magpie 插件选项（和插件页的 JSON 是同一份）。保存后 Magpie 会重启插件服务，页面随后自动重新连接。',
            'These fields write the plugin options Magpie keeps (the same as the JSON on the Plugins page). Saving restarts the plugin service, and this page reconnects.',
          )}
        </p>
        <label>
          <span>API Key</span>
          <input
            type={reveal ? 'text' : 'password'}
            value={values.apiKey}
            disabled={!editable}
            autoComplete="off"
            placeholder={tr(
              '能请求目标 provider/模型的网关密钥',
              'A gateway key that can reach the providers',
            )}
            onChange={(event) => setValues({ ...values, apiKey: event.target.value })}
          />
          <small>
            {tr('用于发指纹探针请求。', 'Sends the fingerprint probes.')}
            {state.config.apiKey
              ? tr('当前服务：已设置', ' Service: set')
              : tr('当前服务：未设置', ' Service: not set')}
          </small>
        </label>
        <label>
          <span>Admin Key</span>
          <input
            type={reveal ? 'text' : 'password'}
            value={values.adminKey}
            disabled={!editable}
            autoComplete="off"
            placeholder={tr('带 Admin 权限的网关密钥', 'A gateway key with Admin')}
            onChange={(event) => setValues({ ...values, adminKey: event.target.value })}
          />
          <small>
            {tr(
              '用于读取 provider、隔离和恢复模型；不设置则监控不启动。',
              'Reads providers and quarantines or restores models; monitoring stays off without it.',
            )}
            {state.config.adminKey
              ? tr('当前服务：已设置', ' Service: set')
              : tr('当前服务：未设置', ' Service: not set')}
          </small>
        </label>
        <label>
          <span>{tr('端口', 'Port')}</span>
          <input
            inputMode="numeric"
            value={values.port}
            disabled={!editable}
            placeholder={String(DEFAULT_PORT)}
            onChange={(event) => setValues({ ...values, port: event.target.value })}
          />
          <small>
            {tr(
              `插件本地服务的端口，留空用默认 ${DEFAULT_PORT}。当前服务：${state.config.port}`,
              `The plugin service's local port; empty uses ${DEFAULT_PORT}. Service: ${state.config.port}`,
            )}
          </small>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={reveal}
            onChange={(event) => setReveal(event.target.checked)}
          />
          {tr('显示密钥', 'Show keys')}
        </label>
        {phase === 'unavailable' && (
          <div className="notice warn">
            <WarningCircle size={16} />
            <span>
              {tr(
                '只有在 Magpie 窗口里打开本页时才能修改设置；也可以在 Magpie 插件页编辑 JSON：{"apiKey":"…","adminKey":"…","port":47388}。',
                'Settings can be changed only with this page open in Magpie, or in the JSON on the Plugins page: {"apiKey":"…","adminKey":"…","port":47388}.',
              )}
            </span>
          </div>
        )}
        {problem && (
          <div className="notice error">
            <WarningCircle size={16} />
            <span>{problem}</span>
          </div>
        )}
        {phase === 'saved' && (
          <div className="notice ok">
            <CircleNotch size={16} className="spin" />
            <span>
              {tr('已保存，插件服务正在重启…', 'Saved; the plugin service is restarting…')}
            </span>
          </div>
        )}
        <div className="dialog-actions">
          <button className="text" onClick={onClose}>
            {tr('取消', 'Cancel')}
          </button>
          <button className="text primary" disabled={phase !== 'ready'} onClick={() => void save()}>
            {phase === 'saving' ? tr('保存中…', 'Saving…') : tr('保存', 'Save')}
          </button>
        </div>
      </div>
    </Dialog>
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
            '监控实际在用的 provider/模型；指标异动只触发复测，指纹是唯一判定标准，不符即通过管理 API 隔离该模型，冷却后自动复测。',
            'Watches the provider/models in use; a metric anomaly only triggers a recheck, the fingerprint is the only verdict, and a mismatch quarantines the model through the management API until a retest passes.',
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

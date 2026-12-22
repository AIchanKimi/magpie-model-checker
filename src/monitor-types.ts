/** Shapes the page reads from the service, and the strip's rules. Kept free of Node imports. */

import type { Incident } from './incidents';
import type { PassiveSummary } from './passive';
import type { MonitoringMode, Policy } from './line-settings';

export type { Policy } from './line-settings';

/**
 * Why a check ran: by hand, for an anomaly (a swap, a cold run or a window
 * off its stretch), a quarantined line's slot retest, the mid cycle or the
 * slot (periodic), or a changed fingerprint (config).
 */
export type CheckTrigger = 'manual' | 'anomaly' | 'retest' | 'periodic' | 'config';

export interface LineCheck {
  at: string;
  /** provider/ref/model */
  line: string;
  /** provider · key name · model, added for the page; never stored. */
  name?: string;
  ok: boolean;
  /**
   * The SDK's decision (scored, partial, unscorable, not_model) or this
   * plugin's: swap (a reply named another model: the line was quarantined
   * before any probe), route_mismatch, uncertain (a top probability under the floor),
   * error (the probe did not run through), unknown_model, busy, no_credit
   * (it failed while Magpie has the key resting for credit or quota: not
   * counted), resting (Magpie answered for a key it rests, the probe never
   * went out), unreachable (repeated upstream failures, no model verdict).
   */
  decision: string;
  /** Every probe request of this round reached the upstream and failed. */
  down?: boolean;
  prediction: string;
  family: string;
  samples: number;
  durationMs: number;
  /** The reference models this check was judged against. */
  expected?: string[];
  probability?: number | null;
  candidates?: { model: string; score: number; probability: number | null }[];
  /** What each probe request got back (HTTP status, stop reason), when known. */
  requests?: { status: number; provider?: string; model?: string; stop?: string }[];
  /** The probe's tries as Magpie's usage log has them: status, failure, error text, output tokens. */
  tries?: { status: number | null; ok: boolean; err?: string; out?: number }[];
  /** The state of every reply the SDK collected: complete, truncated, failed… */
  sampleStates?: { state: string; count: number; expected: number }[];
  trigger?: CheckTrigger;
  error?: string;
}

// Unknown or incomplete detector results never count as a model mismatch.
export function checkOutcome(
  check: Pick<LineCheck, 'ok' | 'decision'>,
): 'pass' | 'mismatch' | 'inconclusive' {
  if (check.ok) return 'pass';
  return check.decision === 'scored' ? 'mismatch' : 'inconclusive';
}

export interface LineIncidentView {
  /** model: off the key's allow list; key: the key off; provider: its only key, so the provider off. */
  kind: 'model' | 'key' | 'provider';
  reason: string;
  detail?: string;
  createdAt: string;
  retryAt: string;
  attempts: number;
  decision?: string;
  prediction?: string;
  /** Off for good by the policy: not retested unless set to always watch. */
  permanent?: { at: string; reason: string };
}

/** A span's tries the way Magpie's usage page counts them. */
export interface LineMetrics {
  /** Answered or failed tries; canceled and rejected ones are apart. */
  tries: number;
  failed: number;
  canceled: number;
  /** Median ms to the first token, over the tries of 100+ output tokens. */
  ttft: number | null;
  ttftN: number;
  /** Median output tokens a second over the decode window. */
  speed: number | null;
  speedN: number;
  /** Median reported reasoning tokens on successful non-probe calls. */
  reasoning: number | null;
  /** Prompt tokens read from cache over those the vendor counted. */
  hitRate: number | null;
}

/**
 * The requests before a line's last passing check that its windows are
 * judged against, and the bounds a window's medians must stay inside.
 */
export interface ReferenceView {
  /** The service tier, "" when no field names one. */
  tier: string;
  from: string;
  to: string;
  ttftN: number;
  speedN: number;
  /** The 95th percentile of the first token: a window's median above it is an anomaly. */
  ttftHigh: number | null;
  /** The 5th and 95th percentiles of the speed, and its median. */
  speedLow: number | null;
  speed: number | null;
  speedHigh: number | null;
  /** Lines matching the same fingerprint whose stretches filled this one in. */
  pooled: string[];
}

export interface LineView {
  /** provider/ref/model */
  line: string;
  provider: string;
  /** The key's id or the account's login. */
  ref: string;
  model: string;
  /** Used by an agent in the last ten minutes. */
  active: boolean;
  lastSeen: string | null;
  lastStatus: number | null;
  /** The last five-minute window judged for anomalies, without the plugin's probes. */
  recent: LineMetrics;
  recentFrom: string;
  recentTo: string;
  /** The verified stretch its windows are judged against, at its latest tier. */
  reference: ReferenceView | null;
  /** The last seven days. */
  week: LineMetrics;
  /** The current slot's anomalies. */
  anomalies: string[];
  incident: LineIncidentView | null;
  check: LineCheck | null;
}

export interface MonitorSnapshot {
  enabled: boolean;
  reason?: string;
  usagePath: string;
  adminReady: boolean;
  bankReady: boolean;
  startedAt: string;
  lastTailAt: string | null;
  lastTailError?: string;
  lines: LineView[];
  incidents: Incident[];
  checks: LineCheck[];
}

export interface ReferenceModel {
  id: string;
  name: string;
  family: string;
}

/**
 * One two-hour segment of the strip, worst first: `mismatch` (black) a
 * fingerprint that did not match or a quarantine, `down` (red) most tries failed, `degraded` (yellow) an anomaly or a share of failures, `up`
 * (green) tries that went through or a passing check, `none` (gray) no data.
 */
export type SlotState = 'mismatch' | 'down' | 'degraded' | 'up' | 'none';

export const SLOT_SEVERITY: Record<SlotState, number> = {
  mismatch: 4,
  down: 3,
  degraded: 2,
  up: 1,
  none: 0,
};

export interface UptimeSlot {
  observed?: import('./slot-store').ObservedCounts;
  from: string;
  to: string;
  state: SlotState;
  /** Agents' tries, and this plugin's probe tries apart. */
  tries: number;
  failed: number;
  canceled: number;
  ownTries: number;
  ownFailed: number;
  ttft: number | null;
  speed: number | null;
  hitRate: number | null;
  checks: number;
  passed: number;
  mismatched: number;
  quarantined: boolean;
  anomalies: string[];
}

/**
 * Availability bands, by tries: 95% or better is green, 90% or better is
 * yellow, anything under 90% is red once two tries have failed. A single
 * failure is only yellow: Magpie backs a failing line off, so a short slot
 * with one failure is not enough to call the whole slot down. An anomaly
 * counts as one failed try, so a slot is judged by its requests.
 */
export const UPTIME_GREEN = 0.95;
export const UPTIME_YELLOW = 0.9;
export const UPTIME_DOWN_FAILED = 2;

export function slotState(slot: Omit<UptimeSlot, 'state' | 'from' | 'to'>): SlotState {
  if (slot.mismatched > 0 || slot.quarantined) return 'mismatch';
  const anomalies = slot.anomalies.length;
  const tries = slot.tries + slot.ownTries + anomalies;
  if (!tries) return slot.passed > 0 ? 'up' : 'none';
  const failed = slot.failed + slot.ownFailed + anomalies;
  const rate = (tries - failed) / tries;
  if (rate < UPTIME_YELLOW && failed >= UPTIME_DOWN_FAILED) return 'down';
  if (rate < UPTIME_GREEN) return 'degraded';
  return 'up';
}

/**
 * One slot's availability: successful tries over all tries, anomalies counted
 * as failures. A fingerprint mismatch or quarantine is 0: the line could not
 * be used, whatever its transport said. A pass-only slot is 1.
 */
export function slotRate(
  slot: Pick<
    UptimeSlot,
    'state' | 'tries' | 'failed' | 'ownTries' | 'ownFailed' | 'anomalies' | 'passed'
  >,
): number | null {
  if (slot.state === 'mismatch') return 0;
  const anomalies = slot.anomalies.length;
  const tries = slot.tries + slot.ownTries + anomalies;
  if (tries) return Math.max(0, (tries - slot.failed - slot.ownFailed - anomalies) / tries);
  if (slot.state === 'none') return null;
  return slot.passed > 0 ? 1 : 0;
}

/** The seven days' availability, weighted by tries; null without data. */
export function slotPercent(slots: UptimeSlot[]): number | null {
  let tries = 0;
  let up = 0;
  for (const slot of slots) {
    const rate = slotRate(slot);
    if (rate === null) continue;
    const weight = slot.tries + slot.ownTries + slot.anomalies.length || Math.max(1, slot.checks);
    tries += weight;
    up += weight * rate;
  }
  return tries ? up / tries : null;
}

/** The right-hand seven-day figure's tone: 95% or better, 90% or better, red. */
export function uptimeTone(rate: number | null): 'green' | 'amber' | 'red' | 'muted' {
  if (rate === null) return 'muted';
  if (rate >= UPTIME_GREEN) return 'green';
  if (rate >= UPTIME_YELLOW) return 'amber';
  return 'red';
}

export function mergeObserved(slots: UptimeSlot[]) {
  let observed: UptimeSlot['observed'];
  for (const slot of slots) {
    if (!slot.observed) continue;
    if (!observed) {
      observed = { ...slot.observed };
      continue;
    }
    for (const k of Object.keys(slot.observed) as (keyof typeof observed)[])
      observed[k] = (observed[k] ?? 0) + (slot.observed[k] ?? 0);
  }
  return observed ? { observed } : {};
}

/** Folds several lines' strips into one: each slot takes the worst line's state, and the sums. */
export function mergeSlots(strips: UptimeSlot[][]): UptimeSlot[] {
  const known = strips.filter((strip) => strip.length);
  if (!known.length) return [];
  return known[0].map((first, index) => {
    const slots = known.map((strip) => strip[index]).filter(Boolean);
    const worst = slots.reduce((a, b) => (SLOT_SEVERITY[b.state] > SLOT_SEVERITY[a.state] ? b : a));
    const sum = (
      key:
        | 'tries'
        | 'failed'
        | 'canceled'
        | 'ownTries'
        | 'ownFailed'
        | 'checks'
        | 'passed'
        | 'mismatched',
    ) => slots.reduce((total, slot) => total + slot[key], 0);
    return {
      ...mergeObserved(slots),
      from: first.from,
      to: first.to,
      state: worst.state,
      tries: sum('tries'),
      failed: sum('failed'),
      canceled: sum('canceled'),
      ownTries: sum('ownTries'),
      ownFailed: sum('ownFailed'),
      ttft: null,
      speed: null,
      hitRate: null,
      checks: sum('checks'),
      passed: sum('passed'),
      mismatched: sum('mismatched'),
      quarantined: slots.some((slot) => slot.quarantined),
      anomalies: slots.flatMap((slot) => slot.anomalies),
    };
  });
}

export interface LineSettingView {
  always: boolean;
  enforce: boolean;
  archived: boolean;
}

/**
 * Why a line is out of the main list: archived by hand (the line or its
 * provider), its provider cannot be checked (Magpie's decision judge), is
 * gone from Magpie or switched off, or the line saw no use for seven days.
 */
export type ArchiveReason = 'manual' | 'provider' | 'undetectable' | 'missing' | 'off' | 'inactive';

export interface ModelView extends LineView {
  automatic: boolean;
  passive?: PassiveSummary;
  /** The name the user gave the key, an account's email, or the masked key. */
  keyLabel: string;
  /** Ticked in the provider's model list in Magpie, and served by the key. */
  picked: boolean;
  /** The reference models its fingerprint may match; empty cannot be checked. */
  expected: string[];
  /** What the model's name matches in the reference bank. */
  autoClaims: string | null;
  judgeable: boolean;
  /**
   * A version of an expected model the last mismatch pointed to, that the
   * bank has (deepseek-v4.1-flash and its -1017 release): offered, never adopted by itself.
   */
  suggestion: string | null;
  settings: LineSettingView;
  archived: ArchiveReason | null;
  /** Magpie's rest on this key (or on this model of it), as the admin API has it now. */
  rest: KeyRestView | null;
  uptime: number | null;
  /** The last seven days in two-hour slots, oldest first. */
  slots: UptimeSlot[];
  queued: boolean;
  checking: boolean;
}

/**
 * A key Magpie rests: why (credit, quota, rate, auth, other…), the status
 * that set it, until when, and the upstream's words. Magpie's judgement:
 * a credit rest may be a five-hour window that refills.
 */
export interface KeyRestView {
  why: string;
  status: number;
  until: string;
  by?: string;
  model?: string;
  error?: string;
}

/** Whether a rest says the money or the allowance ran out. */
export const restForCredit = (rest: Pick<KeyRestView, 'why'> | null | undefined) =>
  rest?.why === 'credit' || rest?.why === 'quota';

/** One key (or signed-in account) of a provider, as the page groups lines under it. */
export interface KeyView {
  ref: string;
  label: string;
  kind: 'key' | 'account';
  /** Routing may send to it. */
  on: boolean;
  /** Lines in the log of a key Magpie no longer has. */
  missing: boolean;
}

export interface ProviderView {
  id: string;
  name: string;
  off: boolean;
  /** Lines in the log of a provider Magpie no longer has. */
  missing: boolean;
  /** The provider is archived by hand. */
  archived: boolean;
  uptime: number | null;
  slots: UptimeSlot[];
  /** Its keys that have lines in this list, in Magpie's order. */
  keys: KeyView[];
  models: ModelView[];
}

/** Which lines an overview carries: the main list, the archive, all, or none (the header alone). */
export type OverviewScope = 'all' | 'main' | 'archive' | 'none';

export interface Overview {
  scope: OverviewScope;
  /** Counts over every line, whatever the scope. */
  summary: {
    providers: number;
    lines: number;
    active: number;
    quarantined: number;
    archived: number;
  };
  enabled: boolean;
  /** Whether the internet was reachable at the last reading; offline nothing is probed. */
  online: boolean;
  reason?: string;
  adminReady: boolean;
  /** What the first-run guide is about: no admin key yet, or Magpie refused
   * the one set (the management API off for it, or a key that is gone). */
  setup: 'missing' | 'rejected' | null;
  bankReady: boolean;
  lastTailAt: string | null;
  lastTailError?: string;
  providersError?: string;
  references: ReferenceModel[];
  policy: Policy;
  monitoring: {
    id: string;
    name: string;
    /** The saved preference, independent of the global subscription switch. */
    mode: MonitoringMode;
    /** Effective policy when following the default for this provider. */
    defaultMode: 'full' | 'mixed' | 'passive';
    accounts: boolean;
    keys: boolean;
  }[];
  archiveStatus: 'missing' | 'reading' | 'ready' | 'error';
  providers: ProviderView[];
}

export interface CheckPage {
  checks: LineCheck[];
  more: boolean;
  /** Checks in the list, past the `until` pin when there is one. */
  total: number;
  page: number;
  pages: number;
  pageSize: number;
  /** Checks newer than the `until` pin. */
  newer: number;
}

export type BankUpdate =
  { state: 'idle' | 'local' | 'current' | 'updated' } | { state: 'failed'; error: string };

/** What the page polls: the overview plus the service's own state. */
export interface PageState extends Overview {
  version: string;
  bank: {
    state: 'missing' | 'cached' | 'ready';
    builtAt: string | null;
    modelCount: number | null;
    update: BankUpdate;
    checking: boolean;
    error?: string;
  };
  config: {
    port: number;
    gateway: string;
    /** Whether each key is set; the page never sees them. */
    apiKey: boolean;
    adminKey: boolean;
  };
}

/**
 * A slot on the wire: one with nothing in it goes as its span alone,
 * `from/to` (an ISO interval), and the page rebuilds the rest.
 */
export type WireSlot = UptimeSlot | string;

type Wired<T> = Omit<T, 'slots'> & { slots: WireSlot[] };

export type WirePageState = Omit<PageState, 'providers'> & {
  providers: (Omit<Wired<ProviderView>, 'models'> & { models: Wired<ModelView>[] })[];
};

function emptySlot(slot: UptimeSlot) {
  return (
    !slot.observed &&
    slot.state === 'none' &&
    !slot.tries &&
    !slot.failed &&
    !slot.canceled &&
    !slot.ownTries &&
    !slot.ownFailed &&
    slot.ttft === null &&
    slot.speed === null &&
    slot.hitRate === null &&
    !slot.checks &&
    !slot.quarantined &&
    !slot.anomalies.length
  );
}

export function packSlots(slots: UptimeSlot[]): WireSlot[] {
  return slots.map((slot) => (emptySlot(slot) ? `${slot.from}/${slot.to}` : slot));
}

export function unpackSlots(slots: WireSlot[]): UptimeSlot[] {
  return slots.map((slot) => {
    if (typeof slot !== 'string') return slot;
    const [from, to] = slot.split('/');
    return {
      from,
      to,
      state: 'none',
      tries: 0,
      failed: 0,
      canceled: 0,
      ownTries: 0,
      ownFailed: 0,
      ttft: null,
      speed: null,
      hitRate: null,
      checks: 0,
      passed: 0,
      mismatched: 0,
      quarantined: false,
      anomalies: [],
    };
  });
}

export function packPageState(state: PageState): WirePageState {
  return {
    ...state,
    providers: state.providers.map((provider) => ({
      ...provider,
      slots: packSlots(provider.slots),
      models: provider.models.map((model) => ({ ...model, slots: packSlots(model.slots) })),
    })),
  };
}

export function unpackPageState(state: WirePageState): PageState {
  return {
    ...state,
    providers: state.providers.map((provider) => ({
      ...provider,
      slots: unpackSlots(provider.slots),
      models: provider.models.map((model) => ({ ...model, slots: unpackSlots(model.slots) })),
    })),
  };
}

/** Shapes the page reads from /api/lines. Kept free of Node imports. */

import type { Incident } from './incidents';

export interface LineCheck {
  at: string;
  line: string;
  ok: boolean;
  decision: string;
  prediction: string;
  family: string;
  samples: number;
  durationMs: number;
  /** The reference model this check was judged against; missing in checks before it was kept. */
  expected?: string;
  probability?: number | null;
  candidates?: { model: string; score: number; probability: number | null }[];
  error?: string;
}

export interface LineIncidentView {
  kind: 'model' | 'provider';
  reason: string;
  detail?: string;
  createdAt: string;
  retryAt: string;
  attempts: number;
  decision?: string;
  prediction?: string;
  owned: boolean;
}

export interface LineView {
  line: string;
  provider: string;
  model: string;
  active: boolean;
  judgeable: boolean;
  /** The reference model the fingerprint is compared with. */
  claims: string | null;
  lastSeen: string | null;
  lastStatus: number | null;
  ttftMs: number | null;
  speed: number | null;
  cacheHitRate: number | null;
  failureRate: number;
  samples: number;
  anomaly: string | null;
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
 * One segment of the uptime strip: `up` passed, `degraded` had a failed probe,
 * a kept-on mismatch or a short quarantine, `down` was mostly quarantined, and
 * `none` predates the line's first verdict.
 */
export type SlotState = 'up' | 'degraded' | 'down' | 'none';

export interface UptimeSlot {
  from: string;
  to: string;
  state: SlotState;
  /** Probes that finished inside the slot. */
  checks: number;
}

/**
 * Folds several lines' strips into one: a slot is down only when every line
 * with data was down, degraded when any of them had trouble.
 */
export function mergeSlots(strips: UptimeSlot[][]): UptimeSlot[] {
  const known = strips.filter((strip) => strip.length);
  if (!known.length) return [];
  return known[0].map((first, index) => {
    const slots = known.map((strip) => strip[index]).filter(Boolean);
    const states = slots.map((slot) => slot.state).filter((state) => state !== 'none');
    const state: SlotState = !states.length
      ? 'none'
      : states.every((value) => value === 'down')
        ? 'down'
        : states.some((value) => value !== 'up')
          ? 'degraded'
          : 'up';
    return {
      from: first.from,
      to: first.to,
      state,
      checks: slots.reduce((sum, slot) => sum + slot.checks, 0),
    };
  });
}

export interface LineSettingView {
  /** The reference model chosen by hand; null follows the model's name. */
  expected: string | null;
  always: boolean;
  enforce: boolean;
}

export interface ModelView extends LineView {
  /** Ticked in the provider's model list in Magpie. */
  picked: boolean;
  /** What the model's name matches in the reference bank, whatever the user picked. */
  autoClaims: string | null;
  expectedSource: 'manual' | 'auto' | null;
  settings: LineSettingView;
  /** Share of the last seven days the line was not quarantined; null before its first check. */
  uptime: number | null;
  /** The last seven days in two-hour slots, oldest first. */
  slots: UptimeSlot[];
  since: string | null;
  checks: LineCheck[];
  queued: boolean;
  checking: boolean;
}

export interface ProviderView {
  id: string;
  name: string;
  off: boolean;
  /** Lines in the log of a provider Magpie no longer has. */
  missing: boolean;
  uptime: number | null;
  slots: UptimeSlot[];
  models: ModelView[];
}

export interface Overview {
  enabled: boolean;
  reason?: string;
  adminReady: boolean;
  bankReady: boolean;
  lastTailAt: string | null;
  lastTailError?: string;
  providersError?: string;
  references: ReferenceModel[];
  providers: ProviderView[];
  /** The latest checks of every line, newest first: this plugin's own history. */
  recent: LineCheck[];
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

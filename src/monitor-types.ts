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

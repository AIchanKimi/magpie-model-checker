import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type AnomalyKind = 'swap' | 'cache' | 'ttft' | 'speed';

/**
 * One line's two hours, kept for good: what the usage log said of its tries
 * (Magpie's reading of them) and the anomalies the monitor saw. The usage
 * numbers can be rebuilt from Magpie's log; the anomalies only exist here.
 */
export const observationKeys = [
  'total',
  'complete',
  'compared',
  'mismatch',
  'signed',
  'missing',
  'repeated',
  'buffered',
  'bufferReports',
  'claudeFormat',
  'geminiFormat',
  'codexFormat',
  'familyConflict',
  'routeFallback',
  'modelFallback',
  'fallback',
  'retries',
  'replay',
  'binding',
  'headerConflicts',
  'metadataConflicts',
  'embeddedConflict',
  'cut',
  'overloaded',
  'account',
  'context',
] as const;
export type ObservedCounts = Record<(typeof observationKeys)[number], number>;
export interface SlotRecord {
  observed?: ObservedCounts;
  observedThrough?: number;
  tries: number;
  failed: number;
  canceled: number;
  /** This plugin's own probe tries, counted apart. */
  ownTries: number;
  ownFailed: number;
  /** Medians of the tries that count for them, and how many did. */
  ttft: number | null;
  ttftN: number;
  speed: number | null;
  speedN: number;
  prompt: number;
  cacheRead: number;
  swaps: number;
  anomalies?: Partial<Record<AnomalyKind, string>>;
  /** When the slot's first anomaly was seen: the check it asks for comes after it. */
  anomalyAt?: string;
}

interface MonthFile {
  version: 1;
  /** line → slot start (ISO) → record */
  lines: Record<string, Record<string, SlotRecord>>;
}

const monthOf = (start: number) => new Date(start + 8 * 3_600_000).toISOString().slice(0, 7);

const same = (a: SlotRecord | undefined, b: SlotRecord) =>
  Boolean(a) && JSON.stringify(a) === JSON.stringify(b);

/** Slot records in one JSON file a month (Shanghai months): monitor/slots/2026-12.json. */
export class SlotStore {
  private months = new Map<string, Map<string, Map<number, SlotRecord>>>();
  private dirty = new Set<string>();
  private writing = Promise.resolve();

  constructor(readonly dir: string) {}

  async load() {
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    for (const name of names.filter((item) => /^\d{4}-\d{2}\.json$/.test(item))) {
      try {
        const data = JSON.parse(await readFile(join(this.dir, name), 'utf8')) as MonthFile;
        const month = new Map<string, Map<number, SlotRecord>>();
        for (const [line, slots] of Object.entries(data.lines || {})) {
          const byStart = new Map<number, SlotRecord>();
          for (const [start, record] of Object.entries(slots || {})) {
            const at = Date.parse(start);
            if (Number.isFinite(at) && record && typeof record === 'object')
              byStart.set(at, record);
          }
          month.set(line, byStart);
        }
        this.months.set(name.slice(0, 7), month);
      } catch {
        /* A damaged month is rebuilt from the usage log where it can be. */
      }
    }
  }

  get(line: string, start: number): SlotRecord | undefined {
    return this.months.get(monthOf(start))?.get(line)?.get(start);
  }

  latestObserved(line: string) {
    let latest = 0;
    for (const month of this.months.values()) {
      const slots = month.get(line);
      if (!slots) continue;
      for (const [start, record] of slots)
        if (record.observed?.total && start > latest) latest = start;
    }
    return latest;
  }

  lines() {
    const out = new Set<string>();
    for (const month of this.months.values()) for (const line of month.keys()) out.add(line);
    return [...out];
  }

  /** Puts the usage numbers of a slot, keeping the anomalies it already has. */
  put(line: string, start: number, record: Omit<SlotRecord, 'anomalies'>) {
    const before = this.get(line, start);
    const next: SlotRecord = {
      ...record,
      ...(before?.observed
        ? { observed: before.observed, observedThrough: before.observedThrough }
        : {}),
      ...(before?.anomalies ? { anomalies: before.anomalies } : {}),
      ...(before?.anomalyAt ? { anomalyAt: before.anomalyAt } : {}),
    };
    if (same(before, next)) return;
    this.set(line, start, next);
  }

  addObserved(line: string, start: number, through: number, counts: ObservedCounts) {
    const prev = this.get(line, start) ?? emptyRecord();
    if ((prev.observedThrough ?? -1) >= through) return;
    const observed = { ...counts };
    for (const key of Object.keys(observed) as (keyof ObservedCounts)[])
      observed[key] += prev.observed?.[key] ?? 0;
    this.set(line, start, { ...prev, observed, observedThrough: through });
  }

  /** Notes an anomaly in a slot; the first message of each kind stays. Whether it was new. */
  addAnomaly(line: string, start: number, kind: AnomalyKind, message: string, at: number) {
    const before = this.get(line, start);
    if (before?.anomalies?.[kind]) return false;
    this.set(line, start, {
      ...(before || emptyRecord()),
      anomalies: { ...(before?.anomalies || {}), [kind]: message },
      anomalyAt: before?.anomalyAt || new Date(at).toISOString(),
    });
    return true;
  }

  private set(line: string, start: number, record: SlotRecord) {
    const key = monthOf(start);
    let month = this.months.get(key);
    if (!month) this.months.set(key, (month = new Map()));
    let slots = month.get(line);
    if (!slots) month.set(line, (slots = new Map()));
    slots.set(start, record);
    this.dirty.add(key);
  }

  flush() {
    const months = [...this.dirty];
    this.dirty.clear();
    for (const key of months) {
      const month = this.months.get(key);
      if (!month) continue;
      const data: MonthFile = { version: 1, lines: {} };
      for (const [line, slots] of month) {
        const entries = [...slots.entries()].sort((a, b) => a[0] - b[0]);
        data.lines[line] = Object.fromEntries(
          entries.map(([start, record]) => [new Date(start).toISOString(), record]),
        );
      }
      const contents = JSON.stringify(data);
      const path = join(this.dir, `${key}.json`);
      this.writing = this.writing
        .catch(() => {})
        .then(async () => {
          await mkdir(this.dir, { recursive: true, mode: 0o700 });
          const temp = `${path}.${process.pid}.tmp`;
          await writeFile(temp, contents, { mode: 0o600 });
          await rename(temp, path);
        });
    }
    return this.writing.catch(() => {});
  }
}

export const emptyRecord = (): SlotRecord => ({
  tries: 0,
  failed: 0,
  canceled: 0,
  ownTries: 0,
  ownFailed: 0,
  ttft: null,
  ttftN: 0,
  speed: null,
  speedN: 0,
  prompt: 0,
  cacheRead: 0,
  swaps: 0,
});

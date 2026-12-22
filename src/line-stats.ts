import { lineKey, refOf } from './lines';
import type { UsageRow } from './usage-tail';
import {
  isMagpieProbe,
  median,
  swapCandidate,
  tierOf,
  trySample,
  type TrySample,
} from './usage-metrics';

export const SLOT_MS = 2 * 3_600_000;
/** Slots start on Shanghai's 00:00, 02:00, 04:00 … whatever the host's zone. */
const SLOT_OFFSET_MS = 8 * 3_600_000;
export const slotStart = (at: number) =>
  Math.floor((at + SLOT_OFFSET_MS) / SLOT_MS) * SLOT_MS - SLOT_OFFSET_MS;

const SAMPLE_KEEP_MS = 8 * 24 * 3_600_000;
const SLOT_VALUES_MAX = 2000;
/** A prompt this big is one a cache should hold when the vendor keeps one. */
export const BIG_PROMPT = 4096;

/**
 * A cold miss: a request in a conversation whose last one read most of its
 * prompt from the cache, sent soon after it with no shorter a prompt, that
 * read almost none. A cache the conversation kept is gone, which a new
 * upstream does.
 */
export const COLD = {
  /** The last request of the conversation ended this recently. */
  gapMs: 5 * 60_000,
  /** …had a prompt this big… */
  minPrompt: 8000,
  /** …read this share of it from the cache… */
  warm: 0.5,
  /** …and this one, its prompt no shorter than this share of that one… */
  kept: 0.9,
  /** …read under this share. */
  cold: 0.05,
};

export interface Sample {
  /** When the request started: Magpie's `t`, which files it under a slot. */
  at: number;
  /** When it ended (`t` + `ms`), when the log line is written: windows count by this. */
  end: number;
  /** A try of this plugin's own fingerprint probe. */
  own: boolean;
  status: number | null;
  try: TrySample;
  swap: boolean;
  served?: string;
  /** The conversation it belongs to, "" when the agent sent none. */
  session: string;
  /** The service tier (tierOf), "" when no field names one. */
  tier: string;
  /** A cold miss in its conversation (COLD). */
  cold: boolean;
  /** Output tokens the row counted. */
  out: number;
  reasoning?: number;
  /** Magpie's error text for a failed try, cut short. */
  err?: string;
  /** A failure while this machine was offline: counted nowhere. */
  forgiven?: boolean;
}

/** One line's tries inside one slot, as the strip and the charts read them. */
export interface SlotAgg {
  tries: number;
  failed: number;
  canceled: number;
  ownTries: number;
  ownFailed: number;
  ttft: number[];
  speed: number[];
  prompt: number;
  cacheRead: number;
  swaps: number;
}

export interface WindowStats {
  tries: number;
  failed: number;
  canceled: number;
  ttft: number | null;
  ttftN: number;
  speed: number | null;
  speedN: number;
  reasoning: number | null;
  hitRate: number | null;
  /** Tries with a prompt of BIG_PROMPT tokens or more, and their hit rate. */
  bigN: number;
  bigHitRate: number | null;
  swaps: Sample[];
}

interface LineEntry {
  provider: string;
  ref: string;
  model: string;
  samples: Sample[];
  /** Each conversation's latest request, for cold misses. */
  sessions: Map<string, Sample>;
  slots: Map<number, SlotAgg>;
  lastSeen: number;
  lastStatus: number | null;
}

const emptySlot = (): SlotAgg => ({
  tries: 0,
  failed: 0,
  canceled: 0,
  ownTries: 0,
  ownFailed: 0,
  ttft: [],
  speed: [],
  prompt: 0,
  cacheRead: 0,
  swaps: 0,
});

/**
 * Every line's tries from the usage log: per-request samples for the last
 * eight days (the baseline and the current window), and per-slot totals for
 * all of the log. Each try is read the way Magpie reads it (usage-metrics).
 */
export class LineStats {
  private lines = new Map<string, LineEntry>();
  /** Slots changed since the last drain, as `line\nstart`. */
  private touched = new Set<string>();

  /**
   * Takes one usage row; returns its line and sample, or nothing for a row
   * that is no line's. A row that names no key or account (Magpie's older
   * rows, and tries turned away before any key was picked) is no line's.
   */
  ingest(
    row: UsageRow,
    own: boolean,
    now = Date.now(),
  ): { line: string; sample: Sample } | undefined {
    if (typeof row.provider !== 'string' || typeof row.model !== 'string') return;
    if (isMagpieProbe(row)) return;
    const provider = row.provider.trim();
    const model = row.model.trim();
    const ref = refOf(row);
    if (!provider || !model || !ref || provider.includes('/') || ref.includes('/')) return;
    const parsed = row.t ? Date.parse(row.t) : now;
    const at = Number.isFinite(parsed) ? parsed : now;
    const key = lineKey(provider, ref, model);
    let line = this.lines.get(key);
    if (!line) {
      line = {
        provider,
        ref,
        model,
        samples: [],
        sessions: new Map(),
        slots: new Map(),
        lastSeen: 0,
        lastStatus: null,
      };
      this.lines.set(key, line);
    }
    const took = Number(row.ms);
    const sample: Sample = {
      at,
      end: at + (Number.isFinite(took) && took > 0 ? took : 0),
      own,
      status: Number.isFinite(Number(row.status)) ? Number(row.status) : null,
      try: trySample(row),
      swap: !own && swapCandidate(row),
      ...(row.served ? { served: row.served } : {}),
      session: typeof row.session === 'string' ? row.session : '',
      tier: tierOf(row),
      cold: false,
      reasoning:
        typeof row.reasoning === 'number' &&
        Number.isFinite(row.reasoning) &&
        row.reasoning >= 0 &&
        !row.handed_on
          ? row.reasoning
          : undefined,
      out: Number.isFinite(Number(row.out)) ? Number(row.out) : 0,
    };
    if (sample.try.failed && typeof row.err === 'string' && row.err)
      sample.err = row.err.slice(0, 300);
    if (!own && sample.session && sample.try.counted && !sample.try.failed) {
      const before = line.sessions.get(sample.session);
      if (!before || before.at <= at) {
        sample.cold = Boolean(before && coldMiss(before, sample));
        line.sessions.set(sample.session, sample);
      }
    }
    if (!own && at >= line.lastSeen) {
      line.lastSeen = at;
      line.lastStatus = sample.status;
    }
    if (at >= now - SAMPLE_KEEP_MS) {
      const samples = line.samples;
      if (!samples.length || samples[samples.length - 1].at <= at) samples.push(sample);
      else
        samples.splice(
          samples.findIndex((item) => item.at > at),
          0,
          sample,
        );
    }
    const start = slotStart(at);
    let slot = line.slots.get(start);
    if (!slot) line.slots.set(start, (slot = emptySlot()));
    const sampled = sample.try;
    if (sampled.canceled) slot.canceled++;
    else if (sampled.counted) {
      if (own) {
        slot.ownTries++;
        if (sampled.failed) slot.ownFailed++;
      } else {
        slot.tries++;
        if (sampled.failed) slot.failed++;
      }
    }
    if (!own) {
      if (sampled.ttft !== null && slot.ttft.length < SLOT_VALUES_MAX) slot.ttft.push(sampled.ttft);
      if (sampled.speed !== null && slot.speed.length < SLOT_VALUES_MAX)
        slot.speed.push(sampled.speed);
      slot.prompt += sampled.prompt;
      slot.cacheRead += sampled.cacheRead;
      if (sample.swap) slot.swaps++;
    }
    this.touched.add(`${key}\n${start}`);
    return { line: key, sample };
  }

  /**
   * Failures that ended inside a span this machine was offline: not the
   * line's fault, so they leave the slot totals and every window. Returns
   * how many were forgiven.
   */
  forgive(from: number, to: number) {
    let count = 0;
    for (const [key, line] of this.lines)
      for (const sample of line.samples) {
        if (sample.forgiven || !sample.try.failed || sample.end < from || sample.end > to) continue;
        sample.forgiven = true;
        count++;
        const start = slotStart(sample.at);
        const slot = line.slots.get(start);
        if (slot) {
          if (sample.own) {
            slot.ownTries = Math.max(0, slot.ownTries - 1);
            slot.ownFailed = Math.max(0, slot.ownFailed - 1);
          } else {
            slot.tries = Math.max(0, slot.tries - 1);
            slot.failed = Math.max(0, slot.failed - 1);
          }
          this.touched.add(`${key}\n${start}`);
        }
      }
    return count;
  }

  /** Drops per-request samples past the baseline's reach; slot totals stay. */
  prune(now = Date.now()) {
    const oldest = now - SAMPLE_KEEP_MS;
    for (const line of this.lines.values()) {
      for (const [session, sample] of line.sessions)
        if (sample.end < now - COLD.gapMs) line.sessions.delete(session);
      const index = line.samples.findIndex((sample) => sample.at >= oldest);
      if (index > 0) line.samples.splice(0, index);
      else if (index < 0) line.samples = [];
    }
  }

  /** The slots changed since the last call. */
  drainTouched(): { line: string; start: number }[] {
    const out = [...this.touched].map((item) => {
      const at = item.lastIndexOf('\n');
      return { line: item.slice(0, at), start: Number(item.slice(at + 1)) };
    });
    this.touched.clear();
    return out;
  }

  has(line: string) {
    return this.lines.has(line);
  }

  keys() {
    return [...this.lines.keys()];
  }

  lastSeen(line: string) {
    return this.lines.get(line)?.lastSeen || 0;
  }

  lastStatus(line: string) {
    return this.lines.get(line)?.lastStatus ?? null;
  }

  activeLines(now: number, windowMs: number) {
    return [...this.lines.entries()]
      .filter(([, entry]) => entry.lastSeen >= now - windowMs)
      .map(([line]) => line);
  }

  /** A line's kept requests, by start time: read only. */
  samples(line: string): readonly Sample[] {
    return this.lines.get(line)?.samples || [];
  }

  slot(line: string, start: number): SlotAgg | undefined {
    return this.lines.get(line)?.slots.get(start);
  }

  /**
   * The tries that ended inside a span. A request is written to the log when
   * it ends, so a span counted by end is complete once it has passed, and a
   * request across its edge falls in the next one instead of in neither.
   * Own probes are left out unless asked for: the
   * anomaly baseline wants the agents' traffic alone, since a probe is a
   * short fixed prompt that never reads a cache. Asked for, they count in
   * every figure, as Magpie's usage page counts them.
   */
  window(
    line: string,
    from: number,
    to: number,
    options: { own?: boolean; tier?: string; skip?: (at: number) => boolean } = {},
  ): WindowStats {
    const ttft: number[] = [];
    const speed: number[] = [];
    const reasoning: number[] = [];
    const swaps: Sample[] = [];
    let tries = 0;
    let failedCount = 0;
    let canceledCount = 0;
    let prompt = 0;
    let cacheRead = 0;
    let bigN = 0;
    let bigPrompt = 0;
    let bigRead = 0;
    for (const sample of this.lines.get(line)?.samples || []) {
      if (sample.end < from || sample.end >= to) continue;
      if (sample.own && !options.own) continue;
      if (options.tier !== undefined && sample.tier !== options.tier) continue;
      if (options.skip?.(sample.at)) continue;
      if (sample.forgiven) continue;
      const item = sample.try;
      if (item.canceled) canceledCount++;
      else if (item.counted) {
        tries++;
        if (item.failed) failedCount++;
        else if (!sample.own && sample.reasoning !== undefined) reasoning.push(sample.reasoning);
      }
      if (item.ttft !== null) ttft.push(item.ttft);
      if (item.speed !== null) speed.push(item.speed);
      prompt += item.prompt;
      cacheRead += item.cacheRead;
      if (item.prompt >= BIG_PROMPT) {
        bigN++;
        bigPrompt += item.prompt;
        bigRead += item.cacheRead;
      }
      if (sample.swap) swaps.push(sample);
    }
    return {
      tries,
      failed: failedCount,
      canceled: canceledCount,
      ttft: median(ttft),
      ttftN: ttft.length,
      speed: median(speed),
      speedN: speed.length,
      reasoning: median(reasoning),
      hitRate: prompt > 0 ? cacheRead / prompt : null,
      bigN,
      bigHitRate: bigPrompt > 0 ? bigRead / bigPrompt : null,
      swaps,
    };
  }
}

function coldMiss(before: Sample, sample: Sample) {
  const last = before.try;
  const now = sample.try;
  return (
    sample.at - before.end <= COLD.gapMs &&
    last.prompt >= COLD.minPrompt &&
    last.cacheRead >= last.prompt * COLD.warm &&
    now.prompt >= last.prompt * COLD.kept &&
    now.cacheRead < now.prompt * COLD.cold
  );
}

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * When a quarantined line stops being retested and stays off for good.
 * Both rules read two-hour slots of the last seven days, each by its last
 * verdict: a bad slot ended on a mismatch, a judged one on any verdict. A
 * line set to always watch is never off for good.
 */
export interface Policy {
  subscriptionProbes?: boolean;
  /** Off for good after this many judged slots in a row were bad (a day of retests by default). */
  streak: { on: boolean; count: number };
  /**
   * Off for good when bad slots are this share of the judged ones, once the
   * judged slots cover `coverage` of the seven days' slots.
   */
  share: { on: boolean; share: number; coverage: number };
}

export const DEFAULT_POLICY: Policy = {
  streak: { on: true, count: 6 },
  share: { on: true, share: 0.5, coverage: 0.5 },
};

const clamp = (value: unknown, low: number, high: number, fallback: number) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(high, Math.max(low, number)) : fallback;
};

export function cleanPolicy(raw: unknown, base: Policy = DEFAULT_POLICY): Policy {
  const input = (raw && typeof raw === 'object' ? raw : {}) as {
    subscriptionProbes?: boolean;
    streak?: Partial<Policy['streak']>;
    share?: Partial<Policy['share']>;
  };
  return {
    ...((
      typeof input.subscriptionProbes === 'boolean'
        ? input.subscriptionProbes
        : base.subscriptionProbes
    )
      ? { subscriptionProbes: true }
      : {}),
    streak: {
      on: typeof input.streak?.on === 'boolean' ? input.streak.on : base.streak.on,
      count: Math.round(clamp(input.streak?.count, 1, 84, base.streak.count)),
    },
    share: {
      on: typeof input.share?.on === 'boolean' ? input.share.on : base.share.on,
      share: clamp(input.share?.share, 0.05, 1, base.share.share),
      coverage: clamp(input.share?.coverage, 0.05, 1, base.share.coverage),
    },
  };
}

/** What the user decided for one provider/key/model line. */
export interface LineSetting {
  /**
   * The reference models its fingerprint may match. Written once from the
   * model's name when the line is first seen, then the user's to change;
   * an empty list is a line the user left without a fingerprint.
   */
  expected?: string[];
  /** Check on every slot even while no agent uses the line. */
  always?: boolean;
  /** False: a mismatch only notifies, nothing is quarantined. */
  enforce?: boolean;
  /** Archived by hand: out of the main list, no check of its own accord. */
  archived?: boolean;
  /**
   * Kept by hand: stays in the main list though it would be archived by itself
   * (its provider off or gone, not used for a week, or not a chat model).
   */
  kept?: boolean;
  /**
   * Names a reply called itself by (squashed, served.ts) that a fingerprint
   * check passed after: the line's own way of naming its model, not a swap.
   */
  served?: string[];
}

export type MonitoringMode = 'inherit' | 'full' | 'passive' | 'archived';

export interface ProviderSetting {
  full?: boolean;
  passive?: boolean;
  archived?: boolean;
}

interface Stored {
  version: 3;
  lines: Record<string, LineSetting>;
  providers: Record<string, ProviderSetting>;
  policy: Policy;
}

export class LineSettings {
  private lines = new Map<string, LineSetting>();
  private providers = new Map<string, ProviderSetting>();
  private rules: Policy = DEFAULT_POLICY;
  private writing = Promise.resolve();

  constructor(readonly dir: string) {}

  private get path() {
    return join(this.dir, 'settings.json');
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as {
        lines?: Record<string, LineSetting & { expected?: unknown }>;
        providers?: Record<string, ProviderSetting>;
        policy?: unknown;
      };
      this.rules = cleanPolicy(data.policy);
      for (const [line, setting] of Object.entries(data.lines || {}))
        if (setting && typeof setting === 'object') {
          const next = clean(setting);
          if (Object.keys(next).length) this.lines.set(line, next);
        }
      for (const [id, setting] of Object.entries(data.providers || {}))
        if (setting?.full === true || setting?.archived === true || setting?.passive === true)
          this.providers.set(id, {
            archived: setting.archived === true,
            full: setting.full === true,
            passive: setting.passive === true,
          });
    } catch {
      /* No settings yet. */
    }
  }

  get(line: string): LineSetting {
    return this.lines.get(line) || {};
  }

  entries() {
    return [...this.lines.entries()];
  }

  provider(id: string): ProviderSetting {
    return this.providers.get(id) || {};
  }

  async set(line: string, patch: Partial<LineSetting>) {
    const next = clean({ ...this.get(line), ...patch });
    if (Object.keys(next).length) this.lines.set(line, next);
    else this.lines.delete(line);
    await this.save();
    return next;
  }

  /** Several lines' patches in one write. */
  async setMany(patches: [string, Partial<LineSetting>][]) {
    for (const [line, patch] of patches) {
      const next = clean({ ...this.get(line), ...patch });
      if (Object.keys(next).length) this.lines.set(line, next);
      else this.lines.delete(line);
    }
    await this.save();
  }

  policy(): Policy {
    return this.rules;
  }

  async setPolicy(patch: unknown) {
    const input = (patch && typeof patch === 'object' ? patch : {}) as Partial<Policy>;
    this.rules = cleanPolicy(
      {
        subscriptionProbes: input.subscriptionProbes,
        streak: { ...this.rules.streak, ...(input.streak || {}) },
        share: { ...this.rules.share, ...(input.share || {}) },
      },
      this.rules,
    );
    await this.save();
    return this.rules;
  }

  async setProvider(id: string, patch: ProviderSetting) {
    const next = { ...this.provider(id), ...patch };
    if (next.full || next.archived || next.passive) this.providers.set(id, next);
    else this.providers.delete(id);
    await this.save();
    return this.provider(id);
  }

  private save() {
    const data: Stored = {
      version: 3,
      lines: Object.fromEntries(this.lines),
      providers: Object.fromEntries(this.providers),
      policy: this.rules,
    };
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        const temporary = `${this.path}.${process.pid}.tmp`;
        await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
        await rename(temporary, this.path);
      });
    return this.writing;
  }
}

function clean(setting: LineSetting & { expected?: unknown }): LineSetting {
  const out: LineSetting = {};
  // Version 1 kept one hand-picked model as a string.
  const expected =
    typeof setting.expected === 'string'
      ? [setting.expected]
      : Array.isArray(setting.expected)
        ? setting.expected
        : undefined;
  if (expected)
    out.expected = [
      ...new Set(
        expected
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ];
  if (setting.always === true) out.always = true;
  if (setting.enforce === false) out.enforce = false;
  if (setting.archived === true) out.archived = true;
  else if (setting.kept === true) out.kept = true;
  if (Array.isArray(setting.served)) {
    const served = [
      ...new Set(
        setting.served.filter((item): item is string => typeof item === 'string' && item !== ''),
      ),
    ];
    if (served.length) out.served = served;
  }
  return out;
}

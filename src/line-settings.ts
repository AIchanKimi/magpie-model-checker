import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** What the user decided for one provider/model line. */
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

export interface ProviderSetting {
  archived?: boolean;
}

interface Stored {
  version: 2;
  lines: Record<string, LineSetting>;
  providers: Record<string, ProviderSetting>;
}

export class LineSettings {
  private lines = new Map<string, LineSetting>();
  private providers = new Map<string, ProviderSetting>();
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
      };
      for (const [line, setting] of Object.entries(data.lines || {}))
        if (setting && typeof setting === 'object') {
          const next = clean(setting);
          if (Object.keys(next).length) this.lines.set(line, next);
        }
      for (const [id, setting] of Object.entries(data.providers || {}))
        if (setting?.archived === true) this.providers.set(id, { archived: true });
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

  async setProvider(id: string, patch: ProviderSetting) {
    const next = { ...this.provider(id), ...patch };
    if (next.archived) this.providers.set(id, { archived: true });
    else this.providers.delete(id);
    await this.save();
    return this.provider(id);
  }

  private save() {
    const data: Stored = {
      version: 2,
      lines: Object.fromEntries(this.lines),
      providers: Object.fromEntries(this.providers),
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

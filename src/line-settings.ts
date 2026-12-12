import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** What the user decided for one provider/model line. */
export interface LineSetting {
  /** The reference model its fingerprint must match; unset follows its name. */
  expected?: string;
  /** Recheck on the schedule even while no agent uses the line. */
  always?: boolean;
  /** False: a mismatch only notifies, nothing is quarantined. */
  enforce?: boolean;
  /** The first fingerprint check: where its uptime starts counting. */
  since?: string;
}

interface Stored {
  version: 1;
  lines: Record<string, LineSetting>;
}

export class LineSettings {
  private lines = new Map<string, LineSetting>();
  private writing = Promise.resolve();

  constructor(readonly dir: string) {}

  private get path() {
    return join(this.dir, 'settings.json');
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as Partial<Stored>;
      for (const [line, setting] of Object.entries(data.lines || {}))
        if (setting && typeof setting === 'object') this.lines.set(line, clean(setting));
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

  async set(line: string, patch: Partial<LineSetting>) {
    const next = clean({ ...this.get(line), ...patch });
    if (Object.keys(next).length) this.lines.set(line, next);
    else this.lines.delete(line);
    await this.save();
    return next;
  }

  /** Records the first check of a line once; later checks change nothing. */
  async touch(line: string, at: string) {
    if (this.get(line).since) return;
    await this.set(line, { since: at });
  }

  private save() {
    const data: Stored = { version: 1, lines: Object.fromEntries(this.lines) };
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

function clean(setting: LineSetting): LineSetting {
  const out: LineSetting = {};
  if (typeof setting.expected === 'string' && setting.expected.trim())
    out.expected = setting.expected.trim();
  if (setting.always === true) out.always = true;
  if (setting.enforce === false) out.enforce = false;
  if (typeof setting.since === 'string' && setting.since) out.since = setting.since;
  return out;
}

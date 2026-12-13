import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AllowSnapshot } from './lines';

export interface CheckAttempt {
  at: string;
  ok: boolean;
  decision?: string;
  prediction?: string;
  error?: string;
}

export interface Incident {
  id: string;
  line: string;
  provider: string;
  /** The key's id or the account's login: the one key this incident narrowed. */
  ref: string;
  model: string;
  /**
   * model: the model left out of the key's allow list; key: the key (or
   * account) off, the model being all it served; provider: the provider
   * off, the key being its only one and serving nothing else.
   */
  kind: 'model' | 'key' | 'provider';
  reason: string;
  detail?: string;
  decision?: string;
  prediction?: string;
  createdAt: string;
  updatedAt: string;
  retryAt: string;
  cooldownMs: number;
  /** The key's allow list before the incident: what a pass writes back. */
  snapshot: AllowSnapshot;
  /** The picker's list, kept for the writes that restore or narrow a line. */
  offered: string[];
  /** An account's agent, for login/on and login/off. */
  agent?: string;
  /** The model is put back on the key for a retest right now: a crash leaves it to be narrowed again. */
  lifted?: boolean;
  /**
   * Off for good by the permanent-quarantine policy: no retest of its own
   * accord. Cleared by a release by hand, or by turning always-watch on.
   */
  permanent?: { at: string; reason: string };
  active: boolean;
  restoredAt?: string;
  groupRefs: string[];
  attempts: CheckAttempt[];
}

interface Stored {
  version: 1;
  active: Incident[];
  recent: Incident[];
}

/** Quarantine state that survives a plugin service restart. */
export class IncidentStore {
  private active = new Map<string, Incident>();
  private recent: Incident[] = [];
  private writing = Promise.resolve();

  constructor(readonly dir: string) {}

  private get path() {
    return join(this.dir, 'incidents.json');
  }

  async load() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as Partial<Stored>;
      for (const incident of data.active || [])
        if (incident && incident.line && incident.active !== false)
          this.active.set(incident.line, incident);
      this.recent = data.recent || [];
    } catch {
      /* A missing or damaged file starts empty; it never invents incidents. */
    }
  }

  get(line: string) {
    return this.active.get(line);
  }

  listActive() {
    return [...this.active.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Every released incident, newest first: kept for good, as the strip's black slots read them. */
  listRecent() {
    return this.recent;
  }

  isQuarantined(line: string) {
    return this.active.has(line);
  }

  async upsert(incident: Incident) {
    incident.updatedAt = new Date().toISOString();
    this.active.set(incident.line, incident);
    await this.save();
  }

  async release(line: string) {
    const incident = this.active.get(line);
    if (!incident) return undefined;
    incident.active = false;
    incident.restoredAt = new Date().toISOString();
    incident.updatedAt = incident.restoredAt;
    this.active.delete(line);
    this.recent = [incident, ...this.recent.filter((item) => item.id !== incident.id)];
    await this.save();
    return incident;
  }

  async save() {
    const data: Stored = {
      version: 1,
      active: this.listActive(),
      recent: this.recent,
    };
    const contents = JSON.stringify(data);
    const path = this.path;
    const next = this.writing.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const temp = `${path}.tmp`;
      await writeFile(temp, contents, { mode: 0o600 });
      await rename(temp, path);
    });
    this.writing = next.catch(() => {});
    return next;
  }

  async flush() {
    await this.writing;
  }
}

import { appendFile, mkdir, readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { LineCheck } from './monitor-types';

const monthOf = (at: string) => new Date(Date.parse(at) + 8 * 3_600_000).toISOString().slice(0, 7);

/** Checks before multi-fingerprint lines kept the judged-against model as a string. */
function normalize(raw: unknown): LineCheck | null {
  const check = raw as LineCheck & { expected?: unknown };
  if (!check || typeof check.line !== 'string' || typeof check.at !== 'string') return null;
  if (!Number.isFinite(Date.parse(check.at))) return null;
  if (typeof check.expected === 'string') check.expected = [check.expected];
  else if (check.expected !== undefined && !Array.isArray(check.expected)) delete check.expected;
  return check;
}

/**
 * Every check this plugin ran, kept for good: one JSONL file a Shanghai month
 * under monitor/checks/, read whole into memory (a check is a few hundred
 * bytes; a year of them is a few megabytes).
 */
export class CheckLog {
  /** Newest first. */
  private all: LineCheck[] = [];
  private byLine = new Map<string, LineCheck[]>();
  private writing = Promise.resolve();

  constructor(readonly monitorDir: string) {}

  private get dir() {
    return join(this.monitorDir, 'checks');
  }

  async load() {
    await this.migrate();
    let names: string[] = [];
    try {
      names = (await readdir(this.dir)).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name));
    } catch {
      return;
    }
    const checks: LineCheck[] = [];
    for (const name of names.sort()) {
      const text = await readFile(join(this.dir, name), 'utf8').catch(() => '');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const check = normalize(JSON.parse(line));
          if (check) checks.push(check);
        } catch {
          /* A torn line never stops the rest. */
        }
      }
    }
    checks.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const seen = new Set<string>();
    this.all = checks.filter((check) => {
      const key = `${check.line}\n${check.at}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    this.byLine.clear();
    for (const check of this.all) {
      const list = this.byLine.get(check.line);
      if (list) list.push(check);
      else this.byLine.set(check.line, [check]);
    }
  }

  /** Version 0.3 kept one rotating checks.jsonl; move it into the month files once. */
  private async migrate() {
    const legacy = ['checks.jsonl.1', 'checks.jsonl'].map((name) => join(this.monitorDir, name));
    const found: LineCheck[] = [];
    const moved: string[] = [];
    for (const path of legacy) {
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch {
        continue;
      }
      moved.push(path);
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const check = normalize(JSON.parse(line));
          if (check) found.push(check);
        } catch {
          /* skip */
        }
      }
    }
    if (!moved.length) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const months = new Map<string, string[]>();
    for (const check of found) {
      const month = monthOf(check.at);
      if (!months.has(month)) months.set(month, []);
      months.get(month)!.push(JSON.stringify(check));
    }
    for (const [month, lines] of months)
      await appendFile(join(this.dir, `${month}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });
    for (const path of moved) await rename(path, `${path}.migrated`);
  }

  add(check: LineCheck) {
    this.all.unshift(check);
    const list = this.byLine.get(check.line);
    if (list) list.unshift(check);
    else this.byLine.set(check.line, [check]);
    const path = join(this.dir, `${monthOf(check.at)}.jsonl`);
    const text = JSON.stringify(check) + '\n';
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await appendFile(path, text, { mode: 0o600 });
      });
    return this.writing.catch(() => {});
  }

  latest(line: string): LineCheck | undefined {
    return this.byLine.get(line)?.[0];
  }

  /** A line's checks at or after `from` (and before `to`), oldest first. */
  between(line: string, from: number, to = Number.POSITIVE_INFINITY): LineCheck[] {
    const out: LineCheck[] = [];
    for (const check of this.byLine.get(line) || []) {
      const at = Date.parse(check.at);
      if (at < from) break;
      if (at < to) out.push(check);
    }
    return out.reverse();
  }

  lines() {
    return [...this.byLine.keys()];
  }

  /**
   * Newest first, `limit` to a page. `until` pins the list to the checks at or
   * before a time, so the pages past the first hold still while new checks
   * land; `newer` counts those. `before` reads on from a check instead.
   */
  page(
    options: {
      line?: string;
      before?: string;
      until?: string;
      page?: number;
      limit?: number;
    } = {},
  ) {
    const all = options.line ? this.byLine.get(options.line) || [] : this.all;
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 20)));
    const until = options.until ? Date.parse(options.until) : Number.NaN;
    let newer = 0;
    if (Number.isFinite(until)) {
      newer = all.findIndex((check) => Date.parse(check.at) <= until);
      if (newer < 0) newer = all.length;
    }
    const list = newer ? all.slice(newer) : all;
    const pages = Math.max(1, Math.ceil(list.length / limit));
    const before = options.before ? Date.parse(options.before) : Number.NaN;
    let start: number;
    let page: number;
    if (Number.isFinite(before)) {
      start = list.findIndex((check) => Date.parse(check.at) < before);
      if (start < 0) start = list.length;
      page = Math.floor(start / limit) + 1;
    } else {
      page = Math.max(1, Math.min(pages, Math.floor(options.page || 1)));
      start = (page - 1) * limit;
    }
    const checks = list.slice(start, start + limit);
    return {
      checks,
      more: start + limit < list.length,
      total: list.length,
      page,
      pages,
      pageSize: limit,
      newer,
    };
  }

  flush() {
    return this.writing.catch(() => {});
  }
}

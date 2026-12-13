import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Whether this machine reaches the internet at all: any HTTP answer from
 * one of these is online; only transport failures from all of them is
 * offline. Being offline is no provider's fault: probes and retests wait,
 * and the failures of the span count nowhere.
 */
export const ONLINE_CHECKS = [
  'https://www.baidu.com/',
  'https://www.apple.com/library/test/success.html',
];

export async function reachable(urls = ONLINE_CHECKS, timeoutMs = 4000): Promise<boolean> {
  for (const url of urls) {
    try {
      await fetch(url, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      return true;
    } catch {
      /* Try the next one. */
    }
  }
  return false;
}

/** Spans kept this long; the strip shows seven days. */
const KEEP_MS = 8 * 24 * 3_600_000;
/** A failure this long before the first offline reading is taken as the same outage. */
export const OFFLINE_LEAD_MS = 60_000;

/** Offline spans, read on a timer and kept in monitor/offline.json. */
export class Connectivity {
  /** Closed spans and, last, the open one (to = 0) while offline. */
  private spans: { from: number; to: number }[] = [];
  private writing = Promise.resolve();

  constructor(
    readonly dir: string,
    private readonly check: () => Promise<boolean> = () => reachable(),
  ) {}

  private get path() {
    return join(this.dir, 'offline.json');
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as {
        spans?: { from: number; to: number }[];
      };
      this.spans = (data.spans || []).filter(
        (span) => Number.isFinite(span?.from) && Number.isFinite(span?.to),
      );
    } catch {
      /* None yet. */
    }
  }

  get online() {
    const last = this.spans[this.spans.length - 1];
    return !last || last.to !== 0;
  }

  /** Reads the network once. Returns the span that just closed, if one did, and whether it changed. */
  async poll(
    now = Date.now(),
  ): Promise<{ changed: boolean; closed?: { from: number; to: number } }> {
    const up = await this.check().catch(() => false);
    const last = this.spans[this.spans.length - 1];
    if (!up && this.online) {
      this.spans.push({ from: now - OFFLINE_LEAD_MS, to: 0 });
      await this.save(now);
      return { changed: true };
    }
    if (up && last && last.to === 0) {
      last.to = now;
      await this.save(now);
      return { changed: true, closed: { ...last } };
    }
    return { changed: false };
  }

  /** Every span, an open one ending now. */
  list(now = Date.now()) {
    return this.spans.map((span) => ({ from: span.from, to: span.to || now }));
  }

  covers(at: number, now = Date.now()) {
    return this.list(now).some((span) => at >= span.from && at <= span.to);
  }

  private save(now: number) {
    this.spans = this.spans.filter((span) => !span.to || span.to >= now - KEEP_MS);
    const contents = JSON.stringify({ spans: this.spans });
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        const temp = `${this.path}.${process.pid}.tmp`;
        await writeFile(temp, contents, { mode: 0o600 });
        await rename(temp, this.path);
      });
    return this.writing;
  }
}

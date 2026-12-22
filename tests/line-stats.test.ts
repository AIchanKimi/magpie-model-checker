import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineStats, slotStart } from '../src/line-stats';
import { emptyRecord, SlotStore } from '../src/slot-store';

const HOUR = 3_600_000;
const BASE = Date.parse('2026-12-10T04:00:00.000Z');
const row = (at: number, extra: Record<string, unknown> = {}) => ({
  t: new Date(at).toISOString(),
  provider: 'acme',
  providerKeyId: 'K1',
  model: 'm1',
  status: 200,
  out: 500,
  ttft_ms: 1000,
  ms: 6000,
  ...extra,
});

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  dirs = [];
});

describe('line stats', () => {
  test('reasoning metrics work without an archive and ignore missing, failed, forwarded and probe samples', () => {
    const stats = new LineStats();
    const now = BASE + HOUR;
    for (const extra of [
      { reasoning: 0 },
      { reasoning: 12 },
      { reasoning: 100, status: 500 },
      { reasoning: 800, handed_on: true },
      {},
    ])
      stats.ingest(row(now - 10000, extra), false, now);
    stats.ingest(row(now - 10000, { reasoning: 1000 }), true, now);
    expect(stats.window('acme/K1/m1', BASE, now, { own: true }).reasoning).toBe(6);
  });

  test('slots start on Shanghai’s even hours', () => {
    expect(new Date(slotStart(BASE + 90 * 60_000)).toISOString()).toBe('2026-12-10T04:00:00.000Z');
    expect(new Date(slotStart(Date.parse('2026-12-10T15:59:00.000Z'))).toISOString()).toBe(
      '2026-12-10T14:00:00.000Z',
    );
  });

  test('own probes count apart; a window leaves them out unless asked', () => {
    const stats = new LineStats();
    const now = BASE + HOUR;
    stats.ingest(row(now - 60_000), false, now);
    stats.ingest(row(now - 50_000, { status: 500, err: 'x', out: 0 }), true, now);
    stats.ingest(row(now - 40_000, { source: 'probe' }), false, now);
    const slot = stats.slot('acme/K1/m1', BASE)!;
    expect([slot.tries, slot.failed, slot.ownTries, slot.ownFailed]).toEqual([1, 0, 1, 1]);
    expect(stats.window('acme/K1/m1', now - HOUR, now).tries).toBe(1);
    expect(stats.window('acme/K1/m1', now - HOUR, now, { own: true })).toMatchObject({
      tries: 2,
      failed: 1,
    });
    stats.ingest(row(now - 30_000, { ttft_ms: 900 }), true, now);
    expect(stats.window('acme/K1/m1', now - HOUR, now).ttftN).toBe(1);
    expect(stats.window('acme/K1/m1', now - HOUR, now, { own: true }).ttftN).toBe(2);
    expect(stats.lastSeen('acme/K1/m1')).toBe(now - 60_000);
    expect(stats.drainTouched()).toEqual([{ line: 'acme/K1/m1', start: BASE }]);
    expect(stats.drainTouched()).toEqual([]);
  });

  test('a window counts a request by when it ended, a slot by when it started', () => {
    const stats = new LineStats();
    const edge = BASE + HOUR;
    stats.ingest(row(edge - 60_000, { ms: 120_000 }), false, edge + HOUR);
    expect(stats.window('acme/K1/m1', edge - 15 * 60_000, edge).tries).toBe(0);
    expect(stats.window('acme/K1/m1', edge, edge + 15 * 60_000).tries).toBe(1);
    expect(stats.slot('acme/K1/m1', BASE)?.tries).toBe(1);
  });

  test('rows that name no key or account are not counted', () => {
    const stats = new LineStats();
    stats.ingest(row(BASE, { providerKeyId: undefined }), false, BASE);
    expect([...stats.keys()]).toEqual([]);
    expect(stats.slot('acme/K1/m1', BASE)).toBeUndefined();
  });

  test('an account row is its own line, by login lowercased', () => {
    const stats = new LineStats();
    stats.ingest(
      row(BASE, { providerKeyId: undefined, providerAccount: 'Bob@X.com' }),
      false,
      BASE,
    );
    expect(stats.slot('acme/bob@x.com/m1', BASE)?.tries).toBe(1);
  });

  test('failures that ended while offline are forgiven, once', () => {
    const stats = new LineStats();
    stats.ingest(row(BASE + 60_000, { status: 502, err: 'bad gateway', out: 0 }), false, BASE);
    stats.ingest(row(BASE + 120_000), false, BASE);
    expect(stats.slot('acme/K1/m1', BASE)).toMatchObject({ tries: 2, failed: 1 });
    expect(stats.forgive(BASE, BASE + HOUR)).toBe(1);
    expect(stats.forgive(BASE, BASE + HOUR)).toBe(0);
    expect(stats.slot('acme/K1/m1', BASE)).toMatchObject({ tries: 1, failed: 0 });
    expect(stats.window('acme/K1/m1', BASE, BASE + HOUR).failed).toBe(0);
  });

  test('samples older than eight days are dropped, slot totals stay', () => {
    const stats = new LineStats();
    const now = BASE + 9 * 24 * HOUR;
    stats.ingest(row(BASE), false, BASE);
    stats.prune(now);
    expect(stats.window('acme/K1/m1', 0, now).tries).toBe(0);
    expect(stats.slot('acme/K1/m1', BASE)?.tries).toBe(1);
  });
});

describe('slot store', () => {
  test('keeps anomalies through usage updates and across a reload, a file a month', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-slots-'));
    dirs.push(dir);
    const store = new SlotStore(dir);
    expect(store.addAnomaly('acme/K1/m1', BASE, 'ttft', 'slow', BASE + 60_000)).toBe(true);
    expect(store.addAnomaly('acme/K1/m1', BASE, 'ttft', 'slower', BASE + 120_000)).toBe(false);
    store.put('acme/K1/m1', BASE, { ...emptyRecord(), tries: 5 });
    store.put('acme/K1/m1', Date.parse('2026-11-30T15:00:00.000Z'), { ...emptyRecord(), tries: 1 });
    await store.flush();
    expect((await readdir(dir)).sort()).toEqual(['2026-11.json', '2026-12.json']);
    const again = new SlotStore(dir);
    await again.load();
    expect(again.get('acme/K1/m1', BASE)).toMatchObject({
      tries: 5,
      anomalies: { ttft: 'slow' },
      anomalyAt: new Date(BASE + 60_000).toISOString(),
    });
    expect(again.lines()).toEqual(['acme/K1/m1']);
  });
});

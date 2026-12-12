import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Detector } from '../vendor/lmfpd-sdk/index.js';
import { LineMonitor, QUARTER_GRACE_MS, QUARTER_MS, type MonitorOptions } from '../src/monitor';
import { LineSettings } from '../src/line-settings';
import { slotStart, type LineStats } from '../src/line-stats';
import type { AdminProvider } from '../src/magpie-admin';
import { mergeSlots, slotPercent, type UptimeSlot } from '../src/monitor-types';

type Call = { path: string; body: any; query?: string };
let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const HOUR = 3_600_000;
/** 2026-12-10 12:00 in Shanghai: a slot boundary. */
const BASE = Date.parse('2026-12-10T04:00:00.000Z');

type Internals = {
  poll: () => Promise<void>;
  tick: () => Promise<void>;
  slots: { addAnomaly: (...args: unknown[]) => boolean };
};
const inner = (monitor: LineMonitor) => monitor as unknown as Internals;

async function until(test: () => boolean) {
  for (let i = 0; i < 300 && !test(); i++) await Bun.sleep(10);
}

async function fixture(
  providers: AdminProvider[],
  extra: Partial<MonitorOptions> = {},
  setup?: (dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-monitor-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const manifest = Buffer.from(JSON.stringify({ models: ['m1', 'm1-1017', 'm2', 'm3'] }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(manifest.length, 0);
  await writeFile(join(dir, 'reference.bin'), Buffer.concat([header, manifest]));
  await setup?.(dir);
  const calls: Call[] = [];
  const notifications: string[] = [];
  let swapped = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : undefined;
      calls.push({ path: url.pathname, body, query: url.search });
      if (url.pathname === '/v1/models')
        return Response.json({
          data: [{ id: 'acme/m1', native_endpoints: ['/v1/responses'] }],
        });
      if (url.pathname === '/v1/magpie/admin/providers') return Response.json({ providers });
      if (url.pathname === '/v1/magpie/admin/routing-groups') return Response.json({ groups: [] });
      if (url.pathname.startsWith('/v1/magpie/admin/provider/')) return Response.json({ ok: true });
      if (url.pathname === '/v1/magpie/usage/requests')
        return Response.json({
          provider_speeds: [
            {
              provider: url.searchParams.get('provider'),
              model: url.searchParams.get('model'),
              ...(swapped ? { swapped } : {}),
            },
          ],
        });
      return new Response('not found', { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  let prediction = 'm1';
  let probability: number | null = 0.9;
  let fails = false;
  let probes = 0;
  const detector = {
    builtAt: 'test',
    detect: async () => {
      probes++;
      if (fails) throw new Error('network down');
      return {
        analysis: {
          decision: 'scored',
          prediction,
          prediction_name: prediction,
          probability,
          family_prediction: 'f',
          family_prediction_name: 'F',
        },
        samples: [{ state: 'complete' }, { state: 'complete' }, { state: 'complete' }],
      };
    },
  } as unknown as Detector;
  const monitor = new LineMonitor(
    {
      gateway: `http://127.0.0.1:${server.port}`,
      apiKey: 'api',
      adminKey: 'admin',
      dataDir: dir,
      usagePath: join(dir, 'usage.jsonl'),
      notify: async (title, message) => {
        notifications.push(`${title}: ${message}`);
        return true;
      },
      ...extra,
    },
    { detector: async () => detector },
  );
  await monitor.init();
  cleanups.push(() => monitor.stop());
  const usage: unknown[] = [];
  return {
    dir,
    monitor,
    calls,
    notifications,
    probes: () => probes,
    predict: (next: string, chance: number | null = 0.9) => {
      prediction = next;
      probability = chance;
    },
    breakProbe: (broken = true) => {
      fails = broken;
    },
    swap: (count: number) => {
      swapped = count;
    },
    /** Appends usage rows and reads them in. */
    use: async (...rows: Record<string, unknown>[]) => {
      usage.push(...rows);
      await writeFile(
        join(dir, 'usage.jsonl'),
        usage.map((row) => JSON.stringify(row)).join('\n') + '\n',
      );
      await inner(monitor).poll();
    },
  };
}

const row = (at: number, extra: Record<string, unknown> = {}) => ({
  t: new Date(at).toISOString(),
  agent: 'codex',
  provider: 'acme',
  model: 'm1',
  status: 200,
  in: 100,
  out: 500,
  ttft_ms: 1000,
  ms: 6000,
  ...extra,
});

const acme = (models = [{ id: 'm1', on: true }, { id: 'm2' }]): AdminProvider[] => [
  { id: 'acme', models, keyList: [{ id: 'K1', on: true }] },
];

describe('line monitor', () => {
  test('narrows the key and restores it after a manual release', async () => {
    const { monitor, calls, notifications, predict } = await fixture(acme());
    predict('m2');
    const check = await monitor.check('acme/m1');
    expect(check.ok).toBe(false);
    expect(check.expected).toEqual(['m1']);

    const write = calls.find((call) => call.path.endsWith('/accountmodels'));
    expect(write?.body).toEqual({
      id: 'acme',
      account: 'K1',
      allow: ['m2'],
      offered: ['m1', 'm2'],
    });
    expect(monitor.snapshot().incidents.length).toBe(1);
    expect(notifications[0]).toContain('模型指纹警告');

    const release = await monitor.release('acme/m1');
    expect(release.ok).toBe(true);
    const restore = calls.filter((call) => call.path.endsWith('/accountmodels')).at(-1);
    expect(restore?.body).toEqual({ id: 'acme', account: 'K1', allow: [], offered: ['m1', 'm2'] });
    expect(monitor.snapshot().incidents.length).toBe(0);
  });

  test("tells the probe's own usage rows apart, by its time and then by its key", async () => {
    const { monitor, use } = await fixture(acme());
    expect((await monitor.check('acme/m1')).ok).toBe(true);
    const now = Date.now();
    // Logged as they end, just before now.
    const quick = { ttft_ms: 100, ms: 300 };
    await use(
      row(now - 500, { ...quick, agent: 'magpie', callerKeyId: 'probe-key' }),
      row(now - 500, { ...quick, agent: 'codex' }),
      // Long after the probe, but under the key it used.
      row(now + 10 * 60_000, { agent: 'magpie', callerKeyId: 'probe-key' }),
    );
    await Bun.sleep(2);
    const line = monitor.snapshot().lines.find((item) => item.line === 'acme/m1');
    const stats = (monitor as unknown as { stats: LineStats }).stats;
    expect(stats.window('acme/m1', now - HOUR, now + HOUR).tries).toBe(1);
    expect(line?.week.tries).toBe(2);
    const slot = (await monitor.overview()).providers[0].models[0].slots.at(-1)!;
    expect(slot.tries).toBe(1);
    expect(slot.ownTries).toBeGreaterThanOrEqual(1);
  });

  test('turns the provider off until a little past the next slot when the model is all a key serves', async () => {
    const clock = BASE + 30 * 60_000;
    const { monitor, calls, predict } = await fixture(
      [
        {
          id: 'acme',
          models: [{ id: 'm1' }],
          keyList: [{ id: 'K1', on: true }],
          accountModels: { k1: ['m1'] },
        },
      ],
      { now: () => clock },
    );
    predict('m2');
    await monitor.check('acme/m1');
    const off = calls.find((call) => call.path.endsWith('/provider/off'));
    expect(off?.body).toEqual({ id: 'acme', hours: 1.75 });
    const incident = monitor.snapshot().incidents[0];
    expect(incident?.kind).toBe('provider');
    expect(incident?.retryAt).toBe(new Date(BASE + 2 * HOUR).toISOString());
  });

  test('lifts its own quarantine for the retest and releases after a pass', async () => {
    const { monitor, calls, notifications, predict } = await fixture(acme());
    predict('m2');
    await monitor.check('acme/m1');
    expect(monitor.snapshot().incidents.length).toBe(1);
    predict('m1');
    const retest = await monitor.check('acme/m1');
    expect(retest.ok).toBe(true);
    expect(monitor.snapshot().incidents.length).toBe(0);
    const restores = calls.filter((call) => call.path.endsWith('/accountmodels'));
    expect(restores.at(-1)?.body.allow).toEqual([]);
    expect(notifications.at(-1)).toContain('线路已恢复');
  });

  test('a probe error is retried at once, three tries a slot, and changes nothing', async () => {
    const { monitor, calls, notifications, breakProbe, probes } = await fixture(acme());
    breakProbe();
    const check = await monitor.check('acme/m1');
    expect(check.decision).toBe('error');
    await until(() => probes() >= 3 && !monitor.snapshot().lines.length);
    await Bun.sleep(30);
    expect(probes()).toBe(3);
    expect(monitor.checks({ line: 'acme/m1' }).checks.map((item) => item.decision)).toEqual([
      'error',
      'error',
      'error',
    ]);
    expect(monitor.snapshot().incidents.length).toBe(0);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(false);
    expect(notifications).toEqual([]);
  });

  test('an unsure verdict is retried and the last try of the slot stands', async () => {
    const { monitor, predict, probes } = await fixture(acme());
    predict('m2', 0.4);
    const first = await monitor.check('acme/m1');
    expect(first.decision).toBe('uncertain');
    expect(monitor.snapshot().incidents).toEqual([]);
    await until(() => probes() >= 3 && monitor.snapshot().incidents.length > 0);
    const history = monitor.checks({ line: 'acme/m1' }).checks.map((item) => item.decision);
    expect(history).toEqual(['scored', 'uncertain', 'uncertain']);
    expect(monitor.snapshot().incidents.length).toBe(1);
  });

  test('the name’s fingerprint is written in at first sight; a line may accept several', async () => {
    const { dir, monitor, calls, predict, use } = await fixture(
      acme([{ id: 'm1-max', on: true }, { id: 'm2' }]),
    );
    await use(row(Date.now(), { model: 'm1-max' }));
    const auto = (await monitor.overview()).providers[0].models[0];
    expect(auto.expected).toEqual(['m1']);
    expect(auto.autoClaims).toBe('m1');
    const saved = JSON.parse(await readFile(join(dir, 'monitor', 'settings.json'), 'utf8'));
    expect(saved.lines['acme/m1-max'].expected).toEqual(['m1']);

    predict('m3');
    await monitor.configure('acme/m1-max', { expected: ['M3'] });
    expect((await monitor.overview()).providers[0].models[0].expected).toEqual(['m3']);
    // Picking a fingerprint judges the line again against it at once.
    await until(() => monitor.checks({}).checks.length > 0);
    const recheck = monitor.checks({}).checks[0];
    expect(recheck?.ok).toBe(true);
    expect(recheck?.expected).toEqual(['m3']);
    expect(recheck?.trigger).toBe('config');

    predict('m1');
    expect((await monitor.check('acme/m1-max')).ok).toBe(false);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(true);
    await monitor.configure('acme/m1-max', { expected: ['m1', 'm3'] });
    await until(() => monitor.snapshot().incidents.length === 0);
    expect(monitor.checks({}).checks[0].ok).toBe(true);

    await monitor.configure('acme/m1-max', { expected: [] });
    const none = (await monitor.overview()).providers[0].models[0];
    expect(none.expected).toEqual([]);
    expect(none.judgeable).toBe(false);
    await monitor.configure('acme/m1-max', { expected: null });
    expect((await monitor.overview()).providers[0].models[0].expected).toEqual(['m1']);
  });

  test('offers the version a mismatch pointed to, without adopting it', async () => {
    const { monitor, predict } = await fixture(acme());
    predict('m1-1017');
    await monitor.check('acme/m1');
    const line = (await monitor.overview()).providers[0].models[0];
    expect(line.suggestion).toBe('m1-1017');
    expect(line.expected).toEqual(['m1']);
    predict('m3');
    await monitor.check('acme/m1');
    expect((await monitor.overview()).providers[0].models[0].suggestion).toBeNull();
  });

  test('hides, with a reason, lines it cannot or need not watch', async () => {
    const clock = BASE + HOUR;
    const { monitor, use } = await fixture(
      [
        {
          id: 'judge',
          decide: 'https://judge.example/v1',
          models: [{ id: 'decision-model-preview', on: true }],
        },
        {
          id: 'acme',
          chat: 'https://acme.example/v1',
          decide: 'https://acme.example/v1beta',
          models: [
            { id: 'm1', on: true },
            { id: 'm2', on: true },
            { id: 'm3', on: true },
          ],
        },
        { id: 'sleepy', off: true, models: [{ id: 'm1', on: true }] },
      ],
      { now: () => clock },
    );
    await use(
      row(clock - 60_000),
      row(clock - 60_000, { provider: 'judge', model: 'decision-model-preview' }),
      row(clock - 9 * 24 * HOUR, { model: 'm3' }),
      row(clock - 60_000, { provider: 'gone', model: 'm1' }),
    );
    await monitor.configure('acme/m2', { hidden: true });
    const overview = await monitor.overview();
    const reasons = Object.fromEntries(
      overview.providers.flatMap((provider) =>
        provider.models.map((model) => [model.line, model.hidden]),
      ),
    );
    expect(reasons).toEqual({
      'judge/decision-model-preview': 'undetectable',
      'acme/m1': null,
      'acme/m2': 'manual',
      'acme/m3': 'inactive',
      'sleepy/m1': 'off',
      'gone/m1': 'missing',
    });
    await monitor.configureProvider('acme', { hidden: true });
    const hidden = (await monitor.overview()).providers.find((item) => item.id === 'acme')!;
    expect(hidden.hidden).toBe(true);
    expect(hidden.models.find((model) => model.line === 'acme/m1')?.hidden).toBe('provider');

    // Shown by hand, a line stays in the list whatever would hide it by itself.
    await monitor.configureProvider('acme', { hidden: false });
    await monitor.configure('acme/m3', { hidden: false });
    await monitor.configure('acme/m2', { hidden: false });
    await monitor.configureProvider('sleepy', { hidden: false, all: true });
    const shown = async () =>
      Object.fromEntries(
        (await monitor.overview()).providers.flatMap((provider) =>
          provider.models.map((model) => [model.line, model.hidden]),
        ),
      );
    expect(await shown()).toMatchObject({
      'acme/m2': null,
      'acme/m3': null,
      'sleepy/m1': null,
    });
    // m2 was hidden by hand, and unused besides: showing it covers both.
    expect(monitor.settingsOf('acme/m2')).toMatchObject({ shown: true });
    expect(monitor.settingsOf('acme/m2').hidden).toBeUndefined();
    expect(monitor.settingsOf('acme/m3')).toMatchObject({ shown: true });
    await monitor.configure('acme/m3', { hidden: true });
    expect(monitor.settingsOf('acme/m3')).toMatchObject({ hidden: true });
    expect(monitor.settingsOf('acme/m3').shown).toBeUndefined();
    // A line in use is shown without being pinned.
    await monitor.configure('acme/m1', { hidden: true });
    await monitor.configure('acme/m1', { hidden: false });
    expect(monitor.settingsOf('acme/m1').shown).toBeUndefined();
    await monitor.configureProvider('sleepy', { hidden: true });
    expect((await shown())['sleepy/m1']).toBe('provider');
  });

  test('refuses a fingerprint the reference bank does not have', async () => {
    const { monitor } = await fixture([{ id: 'acme', models: [{ id: 'm1', on: true }] }]);
    await expect(monitor.configure('acme/m1', { expected: ['nope'] })).rejects.toThrow(
      '参考库没有',
    );
    await expect(monitor.configure('no-slash', { always: true })).rejects.toThrow('线路格式无效');
  });

  test('a line set not to quarantine only notifies', async () => {
    const { monitor, calls, notifications, predict } = await fixture(acme());
    await monitor.configure('acme/m1', { enforce: false });
    predict('m2');
    const check = await monitor.check('acme/m1');
    expect(check.ok).toBe(false);
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(calls.some((call) => call.path.startsWith('/v1/magpie/admin/provider/'))).toBe(false);
    expect(notifications).toEqual([expect.stringContaining('未隔离')]);
  });

  test('a request is queued and answered at once', async () => {
    const { monitor } = await fixture(acme());
    expect(monitor.request(['acme/m1', 'acme/unknown', 'bad'])).toEqual({ queued: 1 });
    await until(() => monitor.checks({}).checks.length > 0);
    expect(monitor.checks({}).checks[0]?.line).toBe('acme/m1');
    expect(monitor.checks({}).checks[0]?.trigger).toBe('manual');
  });
});

describe('line monitor anomalies', () => {
  const baseline = (now: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: 40 }, (_, index) => row(now - (2 + index) * HOUR, extra));
  /** `count` rows spread over the quarter ending at `end`. */
  const quarter = (end: number, count: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: count }, (_, index) =>
      row(end - (index + 1) * Math.floor(QUARTER_MS / (count + 1)) - 10_000, extra),
    );

  test('a slow first token two quarters running, a collapsed cache and a confirmed swap', async () => {
    const now = BASE + HOUR;
    const { monitor, use, swap, calls } = await fixture(acme(), { now: () => now });
    const big = { in: 1000, cache_read: 9000 };
    const slow = { ttft_ms: 4000, ms: 9000, in: 10000, cache_read: 0 };
    await use(
      ...baseline(now, big),
      ...quarter(now, 12, slow),
      ...quarter(now - QUARTER_MS, 12, slow),
    );
    const kinds = async () => (await monitor.anomaliesOf('acme/m1', now)).map(([kind]) => kind);
    expect(await kinds()).toEqual(['cache', 'ttft']);

    await use(row(now - 30_000, { served: 'm2-turbo' }));
    expect(await kinds()).toEqual(['cache', 'ttft']);
    expect(calls.some((call) => call.path === '/v1/magpie/usage/requests')).toBe(true);
    swap(1);
    // The ledger's answer is kept a few minutes.
    expect(
      (await monitor.anomaliesOf('acme/m1', now + 11 * 60_000)).map(([kind]) => kind),
    ).toContain('swap');
  });

  test('one slow quarter is not enough, nor a speed off both ways', async () => {
    const now = BASE + HOUR;
    const { monitor, use } = await fixture(acme(), { now: () => now });
    await use(
      ...baseline(now),
      ...quarter(now, 12, { ttft_ms: 4000, ms: 9000, out: 100 }),
      ...quarter(now - QUARTER_MS, 12, { out: 2000 }),
    );
    expect(monitor.quarterAnomalies('acme/m1', now)).toEqual([]);
  });

  test('a speed off the same way two quarters running', async () => {
    const now = BASE + HOUR;
    const { monitor, use } = await fixture(acme(), { now: () => now });
    await use(
      ...baseline(now),
      ...quarter(now, 12, { out: 200 }),
      ...quarter(now - QUARTER_MS, 12, { out: 200 }),
    );
    const found = monitor.quarterAnomalies('acme/m1', now);
    expect(found.map(([kind]) => kind)).toEqual(['speed']);
    expect(found[0][1]).toContain('连续两刻钟低于');
  });

  test('a quarter short of samples is read as the half hour', async () => {
    const now = BASE + HOUR;
    const { monitor, use } = await fixture(acme(), { now: () => now });
    const slow = { ttft_ms: 4000, ms: 9000 };
    // 6 a quarter: the last quarter reads as its half hour, the one before has none to add.
    await use(...baseline(now), ...quarter(now, 6, slow), ...quarter(now - QUARTER_MS, 6, slow));
    expect(monitor.quarterAnomalies('acme/m1', now)).toEqual([]);
    await use(...quarter(now - 2 * QUARTER_MS, 6, slow));
    expect(monitor.quarterAnomalies('acme/m1', now).map(([kind]) => kind)).toEqual(['ttft']);
  });

  test('a steady line raises nothing', async () => {
    const now = BASE + HOUR;
    const { monitor, use } = await fixture(acme(), { now: () => now });
    await use(...baseline(now), ...quarter(now, 12), ...quarter(now - QUARTER_MS, 12));
    expect(await monitor.anomaliesOf('acme/m1', now)).toEqual([]);
  });

  test('each quarter is judged once, after it ends', async () => {
    let clock = BASE + HOUR + QUARTER_GRACE_MS + 1000;
    const { monitor, use } = await fixture(acme(), { now: () => clock });
    const end = BASE + HOUR;
    const spy = spyOn(monitor, 'quarterAnomalies');
    await use(...baseline(end), ...quarter(end, 12));
    await inner(monitor).tick();
    await inner(monitor).tick();
    expect(spy.mock.calls.map((call) => call[1])).toEqual([end]);
    clock = end + QUARTER_MS + QUARTER_GRACE_MS;
    await inner(monitor).tick();
    expect(spy.mock.calls.map((call) => call[1])).toEqual([end, end + QUARTER_MS]);
  });
});

describe('line monitor schedule', () => {
  test('one check a slot: on use, after an anomaly, and a quarantined line’s retest', async () => {
    let clock = BASE + 10 * 60_000;
    const { monitor, use, predict } = await fixture(acme(), { now: () => clock });
    const tick = async (minutes = 0) => {
      clock += minutes * 60_000;
      await inner(monitor).tick();
      await Bun.sleep(30);
    };
    const count = () => monitor.checks({ limit: 200 }).checks.length;

    await use(row(clock - 60_000));
    await tick();
    expect(count()).toBe(1);
    expect(monitor.checks({}).checks[0].trigger).toBe('periodic');
    await tick(1);
    await tick(1);
    expect(count()).toBe(1);

    inner(monitor).slots.addAnomaly('acme/m1', slotStart(clock), 'ttft', 'slow', clock);
    await tick(1);
    expect(count()).toBe(2);
    expect(monitor.checks({}).checks[0].trigger).toBe('anomaly');
    await tick(1);
    expect(count()).toBe(2);

    // The next slot, unused: nothing.
    await tick(120);
    expect(count()).toBe(2);

    predict('m2');
    await monitor.check('acme/m1');
    expect(monitor.snapshot().incidents.length).toBe(1);
    await tick(1);
    expect(count()).toBe(3);
    await tick(120);
    expect(count()).toBe(4);
    expect(monitor.checks({}).checks[0].trigger).toBe('retest');
    await tick(5);
    expect(count()).toBe(4);
  });
});

describe('line monitor persistence', () => {
  test('moves the old check log into month files and keeps every check', async () => {
    const legacy = [
      {
        line: 'acme/m1',
        at: '2026-11-30T17:00:00.000Z',
        ok: true,
        decision: 'scored',
        expected: 'm1',
      },
      { line: 'acme/m1', at: '2026-12-01T01:00:00.000Z', ok: false, decision: 'error' },
    ];
    const { dir, monitor } = await fixture(acme(), {}, async (dir) => {
      await mkdir(join(dir, 'monitor'), { recursive: true });
      await writeFile(
        join(dir, 'monitor', 'checks.jsonl'),
        legacy.map((item) => JSON.stringify(item)).join('\n') + '\n',
      );
      await writeFile(
        join(dir, 'monitor', 'settings.json'),
        JSON.stringify({
          version: 1,
          lines: { 'acme/m1': { expected: 'm3', since: '2026-12-01T00:00:00.000Z' } },
        }),
      );
    });
    expect((await readdir(join(dir, 'monitor', 'checks'))).sort()).toEqual(['2026-12.jsonl']);
    expect((await readdir(join(dir, 'monitor'))).includes('checks.jsonl.migrated')).toBe(true);
    const page = monitor.checks({ line: 'acme/m1', limit: 1 });
    expect(page.checks[0].decision).toBe('error');
    expect(page.more).toBe(true);
    const older = monitor.checks({ line: 'acme/m1', before: page.checks[0].at });
    expect(older.checks[0].expected).toEqual(['m1']);
    expect(older.more).toBe(false);
    expect((await monitor.overview()).providers[0].models[0].expected).toEqual(['m3']);

    await monitor.check('acme/m1');
    await monitor.stop();
    const again = new LineMonitor(
      {
        gateway: 'http://127.0.0.1:9',
        apiKey: 'api',
        adminKey: 'admin',
        dataDir: dir,
        usagePath: join(dir, 'usage.jsonl'),
        notify: async () => true,
      },
      { detector: async () => undefined },
    );
    await again.init();
    cleanups.push(() => again.stop());
    expect(again.checks({ line: 'acme/m1' }).total).toBe(3);
  });

  test('settings keep lists, hidden lines and providers, and drop empty entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-settings-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const settings = new LineSettings(dir);
    await settings.set('acme/m1', {
      expected: ['m1', 'm1', 'm1-1017'],
      always: true,
      enforce: true,
    });
    await settings.set('acme/m2', { always: true });
    await settings.set('acme/m2', { always: false });
    await settings.set('acme/m3', { hidden: true, expected: [] });
    await settings.setProvider('acme', { hidden: true });
    const again = new LineSettings(dir);
    await again.load();
    expect(again.get('acme/m1')).toEqual({ expected: ['m1', 'm1-1017'], always: true });
    expect(again.get('acme/m3')).toEqual({ expected: [], hidden: true });
    expect(again.entries().map(([line]) => line)).toEqual(['acme/m1', 'acme/m3']);
    expect(again.provider('acme').hidden).toBe(true);
  });
});

describe('uptime strip', () => {
  const at = (hours: number) => BASE + hours * HOUR;
  const iso = (hours: number) => new Date(at(hours)).toISOString();

  test('black for a mismatch or quarantine, red for failures, yellow for anomalies, gray without data', async () => {
    const now = at(13);
    const incident = {
      id: 'i1',
      line: 'acme/m1',
      provider: 'acme',
      model: 'm1',
      kind: 'model',
      reason: 'mismatch',
      createdAt: iso(8.5),
      updatedAt: iso(9),
      retryAt: iso(9),
      cooldownMs: 0,
      snapshots: [],
      offered: [],
      owned: true,
      active: false,
      restoredAt: iso(9),
      groupRefs: [],
      attempts: [],
    };
    const { monitor, use } = await fixture(acme(), { now: () => now }, async (dir) => {
      await mkdir(join(dir, 'monitor'), { recursive: true });
      await writeFile(
        join(dir, 'monitor', 'checks.jsonl'),
        [
          { line: 'acme/m1', at: iso(0.5), ok: true, decision: 'scored' },
          { line: 'acme/m1', at: iso(6.5), ok: false, decision: 'scored', prediction: 'm2' },
          { line: 'acme/m1', at: iso(10.5), ok: false, decision: 'error' },
        ]
          .map((item) => JSON.stringify(item))
          .join('\n') + '\n',
      );
      await writeFile(
        join(dir, 'monitor', 'incidents.json'),
        JSON.stringify({ version: 1, active: [], recent: [incident] }),
      );
    });
    const fail = { status: 500, err: 'boom', out: 0 };
    await use(
      // 12:00 green (the passing check), 14:00 red, 16:00 yellow by failures
      row(at(2.1), fail),
      row(at(2.2), fail),
      row(at(2.3), fail),
      row(at(2.4)),
      ...Array.from({ length: 18 }, (_, index) => row(at(4) + index * 60_000)),
      row(at(4.5), fail),
      row(at(4.6), fail),
      // 22:00 an anomaly, 00:00 a probe error alone
      row(at(10.2)),
    );
    inner(monitor).slots.addAnomaly('acme/m1', at(10), 'ttft', 'slow', at(10.2));
    await inner(monitor).tick();
    const slots = (await monitor.overview()).providers[0].models[0].slots;
    expect(slots).toHaveLength(84);
    expect(slots.at(-1)?.from).toBe(iso(12));
    const state = (hours: number) => slots.find((slot) => slot.from === iso(hours))?.state;
    expect([0, 2, 4, 6, 8, 10, 12, -2].map(state)).toEqual([
      'up',
      'down',
      'degraded',
      'mismatch',
      'mismatch',
      'degraded',
      'none',
      'none',
    ]);
    const red = slots.find((slot) => slot.from === iso(2))!;
    expect([red.tries, red.failed]).toEqual([4, 3]);
    expect(slots.find((slot) => slot.from === iso(10))?.anomalies).toEqual(['slow']);
    expect(slotPercent(slots)).toBeCloseTo(3 / 6);
  });

  test('a group takes each slot’s worst line', () => {
    const slot = (state: UptimeSlot['state'], tries = 0): UptimeSlot => ({
      from: 'a',
      to: 'b',
      state,
      tries,
      failed: 0,
      canceled: 0,
      ownTries: 0,
      ownFailed: 0,
      ttft: null,
      speed: null,
      hitRate: null,
      checks: 0,
      passed: 0,
      mismatched: 0,
      quarantined: false,
      anomalies: [],
    });
    const merged = mergeSlots([
      [slot('mismatch', 1), slot('up', 2), slot('none'), slot('up')],
      [slot('up', 2), slot('degraded'), slot('none'), slot('down')],
    ]);
    expect(merged.map((item) => item.state)).toEqual(['mismatch', 'degraded', 'none', 'down']);
    expect(merged[0].tries).toBe(3);
    expect(mergeSlots([])).toEqual([]);
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Detector } from '../vendor/lmfpd-sdk/index.js';
import { LineMonitor, countsForUptime, type MonitorOptions } from '../src/monitor';
import { LineSettings } from '../src/line-settings';
import type { AdminProvider } from '../src/magpie-admin';
import { mergeSlots, type UptimeSlot } from '../src/monitor-types';

type Call = { path: string; body: any };
let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function fixture(providers: AdminProvider[], extra: Partial<MonitorOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-monitor-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true });
  const manifest = Buffer.from(JSON.stringify({ models: ['m1', 'm2', 'm3'] }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(manifest.length, 0);
  await writeFile(join(dir, 'reference.bin'), Buffer.concat([header, manifest]));
  const calls: Call[] = [];
  const notifications: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : undefined;
      calls.push({ path: url.pathname, body });
      if (url.pathname === '/v1/models')
        return Response.json({
          data: [{ id: 'acme/m1', native_endpoints: ['/v1/responses'] }],
        });
      if (url.pathname === '/v1/magpie/admin/providers') return Response.json({ providers });
      if (url.pathname === '/v1/magpie/admin/routing-groups') return Response.json({ groups: [] });
      if (url.pathname.startsWith('/v1/magpie/admin/provider/')) return Response.json({ ok: true });
      return new Response('not found', { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  let prediction = 'm1';
  let fails = false;
  const detector = {
    builtAt: 'test',
    detect: async () => {
      if (fails) throw new Error('network down');
      return {
        analysis: {
          decision: 'scored',
          prediction,
          prediction_name: prediction.split('/')[1],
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
  return {
    dir,
    monitor,
    calls,
    notifications,
    predict: (next: string) => {
      prediction = next;
    },
    breakProbe: () => {
      fails = true;
    },
  };
}

describe('line monitor', () => {
  test('narrows the key and restores it after a manual release', async () => {
    const { monitor, calls, notifications, predict } = await fixture([
      {
        id: 'acme',
        models: [{ id: 'm1' }, { id: 'm2' }],
        keyList: [{ id: 'K1', on: true }],
      },
    ]);
    predict('m2');
    const check = await monitor.check('acme/m1', true);
    expect(check.ok).toBe(false);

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

  test("keeps the probe's own usage rows out of the line's metrics", async () => {
    const { dir, monitor } = await fixture([
      { id: 'acme', models: [{ id: 'm1' }], keyList: [{ id: 'K1', on: true }] },
    ]);
    const check = await monitor.check('acme/m1', true);
    expect(check.ok).toBe(true);
    const at = new Date().toISOString();
    const row = {
      t: at,
      provider: 'acme',
      model: 'm1',
      status: 200,
      ttft_ms: 100,
      ms: 1000,
      out: 100,
    };
    await writeFile(
      join(dir, 'usage.jsonl'),
      [
        { ...row, agent: 'magpie' },
        { ...row, agent: 'magpie' },
        { ...row, agent: 'codex' },
      ]
        .map((item) => JSON.stringify(item))
        .join('\n') + '\n',
    );
    await (monitor as unknown as { poll: () => Promise<void> }).poll();
    expect(monitor.snapshot().lines.find((line) => line.line === 'acme/m1')?.samples).toBe(1);
  });

  test('turns the provider off when the model is the only one a key serves', async () => {
    const { monitor, calls, predict } = await fixture([
      {
        id: 'acme',
        models: [{ id: 'm1' }],
        keyList: [{ id: 'K1', on: true }],
        accountModels: { k1: ['m1'] },
      },
    ]);
    predict('m2');
    await monitor.check('acme/m1', true);
    const off = calls.find((call) => call.path.endsWith('/provider/off'));
    expect(off?.body).toEqual({ id: 'acme', hours: 0.75 });
    const incident = monitor.snapshot().incidents[0];
    expect(incident?.kind).toBe('provider');
    expect(incident?.snapshots).toEqual([]);
  });

  test('treats a different prediction as a failure', async () => {
    const { monitor, calls, predict } = await fixture([
      { id: 'acme', models: [{ id: 'm1' }, { id: 'm2' }], keyList: [{ id: 'K1', on: true }] },
    ]);
    predict('m2');
    await monitor.check('acme/m1', true);
    expect(monitor.snapshot().incidents[0]?.prediction).toBe('m2');
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(true);
  });

  test('lifts its own quarantine for the retest and releases after a pass', async () => {
    const { monitor, calls, notifications, predict } = await fixture([
      { id: 'acme', models: [{ id: 'm1' }, { id: 'm2' }], keyList: [{ id: 'K1', on: true }] },
    ]);
    predict('m2');
    await monitor.check('acme/m1', true);
    expect(monitor.snapshot().incidents.length).toBe(1);
    predict('m1');
    const retest = await monitor.check('acme/m1', true);
    expect(retest.ok).toBe(true);
    expect(monitor.snapshot().incidents.length).toBe(0);
    const restores = calls.filter((call) => call.path.endsWith('/accountmodels'));
    expect(restores.at(-1)?.body.allow).toEqual([]);
    expect(notifications.at(-1)).toContain('线路已恢复');
  });

  test('a probe error keeps the line and only moves the retry', async () => {
    const { monitor, calls, notifications, breakProbe } = await fixture([
      { id: 'acme', models: [{ id: 'm1' }, { id: 'm2' }], keyList: [{ id: 'K1', on: true }] },
    ]);
    breakProbe();
    const check = await monitor.check('acme/m1', true);
    expect(check.ok).toBe(false);
    expect(check.decision).toBe('error');
    expect(monitor.snapshot().incidents.length).toBe(0);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(false);
    expect(notifications).toEqual([]);
  });

  test('a hand-picked fingerprint replaces the one the name points to', async () => {
    const { monitor, calls, predict } = await fixture([
      {
        id: 'acme',
        models: [{ id: 'm1-max', on: true }, { id: 'm2' }],
        keyList: [{ id: 'K1', on: true }],
      },
    ]);
    const auto = (await monitor.overview()).providers[0].models[0];
    expect(auto.autoClaims).toBe('m1');
    expect(auto.claims).toBe('m1');
    expect(auto.expectedSource).toBe('auto');

    predict('m3');
    await monitor.configure('acme/m1-max', { expected: 'M3' });
    const manual = (await monitor.overview()).providers[0].models[0];
    expect(manual.claims).toBe('m3');
    expect(manual.autoClaims).toBe('m1');
    expect(manual.expectedSource).toBe('manual');

    // Picking a fingerprint judges the line again against it at once.
    for (let i = 0; i < 100 && !monitor.snapshot().checks.length; i++) await Bun.sleep(10);
    const recheck = monitor.snapshot().checks[0];
    expect(recheck?.ok).toBe(true);
    expect(recheck?.expected).toBe('m3');
    expect(recheck?.prediction).toBe('m3');

    await monitor.configure('acme/m1-max', { always: true });
    await Bun.sleep(20);
    expect(monitor.snapshot().checks).toHaveLength(1);

    predict('m1');
    expect((await monitor.check('acme/m1-max', true)).ok).toBe(false);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(true);

    await monitor.configure('acme/m1-max', { expected: null });
    expect((await monitor.overview()).providers[0].models[0].claims).toBe('m1');
  });

  test('leaves out decision-only providers, Magpie’s internal routing judge', async () => {
    const { monitor, dir } = await fixture([
      {
        id: 'judge',
        decide: 'https://judge.example/v1',
        models: [{ id: 'decision-model-preview', on: true }],
      },
      {
        id: 'acme',
        chat: 'https://acme.example/v1',
        decide: 'https://acme.example/v1beta',
        models: [{ id: 'm1', on: true }],
      },
    ]);
    await writeFile(
      join(dir, 'usage.jsonl'),
      JSON.stringify({
        t: new Date().toISOString(),
        provider: 'judge',
        model: 'decision-model-preview',
        ms: 100,
        status: 200,
      }) + '\n',
    );
    await (monitor as unknown as { poll: () => Promise<void> }).poll();
    expect(monitor.snapshot().lines.map((line) => line.line)).toContain(
      'judge/decision-model-preview',
    );
    const overview = await monitor.overview();
    expect(overview.providers.map((provider) => provider.id)).toEqual(['acme']);
  });

  test('refuses a fingerprint the reference bank does not have', async () => {
    const { monitor } = await fixture([{ id: 'acme', models: [{ id: 'm1', on: true }] }]);
    await expect(monitor.configure('acme/m1', { expected: 'nope' })).rejects.toThrow('参考库没有');
    await expect(monitor.configure('no-slash', { always: true })).rejects.toThrow('线路格式无效');
  });

  test('a line set not to quarantine only notifies', async () => {
    const { monitor, calls, notifications, predict } = await fixture([
      { id: 'acme', models: [{ id: 'm1' }, { id: 'm2' }], keyList: [{ id: 'K1', on: true }] },
    ]);
    await monitor.configure('acme/m1', { enforce: false });
    predict('m2');
    const check = await monitor.check('acme/m1', true);
    expect(check.ok).toBe(false);
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(calls.some((call) => call.path.startsWith('/v1/magpie/admin/provider/'))).toBe(false);
    expect(notifications).toEqual([expect.stringContaining('未隔离')]);
  });

  test('the overview lists ticked models, configured lines, uptime and its own history', async () => {
    const { monitor, predict } = await fixture([
      {
        id: 'acme',
        name: 'Acme',
        models: [
          { id: 'm1', on: true },
          { id: 'm2', on: false },
        ],
        keyList: [{ id: 'K1', on: true }],
      },
      { id: 'idle', name: 'Idle', models: [{ id: 'm1', on: false }] },
    ]);
    await monitor.configure('acme/m3', { always: true });
    let overview = await monitor.overview();
    expect(overview.providers.map((provider) => provider.id)).toEqual(['acme']);
    const acme = overview.providers[0];
    expect(acme.name).toBe('Acme');
    expect(acme.models.map((model) => [model.line, model.picked])).toEqual([
      ['acme/m1', true],
      ['acme/m3', false],
    ]);
    expect(acme.models.find((model) => model.line === 'acme/m3')?.settings.always).toBe(true);
    expect(acme.uptime).toBeNull();
    expect(overview.references.map((reference) => reference.id)).toEqual(['m1', 'm2', 'm3']);

    await monitor.check('acme/m1', true);
    await Bun.sleep(5);
    overview = await monitor.overview();
    expect(overview.providers[0].models[0].uptime).toBe(1);
    expect(overview.recent[0]?.line).toBe('acme/m1');
    expect(overview.providers[0].models[0].checks).toHaveLength(1);

    predict('m2');
    await monitor.check('acme/m1', true);
    await Bun.sleep(5);
    overview = await monitor.overview();
    const line = overview.providers[0].models[0];
    expect(line.incident).not.toBeNull();
    expect(line.uptime!).toBeLessThan(1);
    expect(overview.providers[0].uptime).toBe(line.uptime);
    expect(line.slots).toHaveLength(84);
    expect(line.slots.at(-1)?.state).not.toBe('none');
    expect(line.slots[0].state).toBe('none');
    expect(overview.providers[0].slots).toHaveLength(84);
  });

  test('a request is queued and answered at once', async () => {
    const { monitor } = await fixture([
      { id: 'acme', models: [{ id: 'm1', on: true }], keyList: [{ id: 'K1', on: true }] },
    ]);
    expect(monitor.request(['acme/m1', 'acme/unknown', 'bad'])).toEqual({ queued: 1 });
    for (let i = 0; i < 100 && !monitor.snapshot().checks.length; i++) await Bun.sleep(10);
    expect(monitor.snapshot().checks[0]?.line).toBe('acme/m1');
  });

  test('only a verdict starts a line’s uptime', async () => {
    const { monitor, breakProbe } = await fixture([
      { id: 'acme', models: [{ id: 'm1', on: true }], keyList: [{ id: 'K1', on: true }] },
    ]);
    breakProbe();
    await monitor.check('acme/m1', true);
    expect((await monitor.overview()).providers[0].models[0].since).toBeNull();
    expect(countsForUptime({ decision: 'error' })).toBe(false);
    expect(countsForUptime({ decision: 'unknown_model' })).toBe(false);
    expect(countsForUptime({ decision: 'scored' })).toBe(true);
    expect(countsForUptime({ decision: 'not_model' })).toBe(true);
  });
});

describe('line monitor schedule', () => {
  test('a lasting anomaly asks for one check, then waits for the periodic one', async () => {
    let clock = Date.parse('2026-12-12T06:00:00.000Z');
    const { monitor } = await fixture(
      [{ id: 'acme', models: [{ id: 'm1', on: true }], keyList: [{ id: 'K1', on: true }] }],
      { now: () => clock, periodicMs: 60 * 60_000 },
    );
    let odd = true;
    const health = (monitor as unknown as { health: Record<string, unknown> }).health;
    health.activeLines = () => ['acme/m1'];
    health.anomalies = () => (odd ? [{ kind: 'ttft', message: 'slow' }] : []);
    const tick = (monitor as unknown as { tick: () => Promise<void> }).tick.bind(monitor);
    const run = async (minutes: number) => {
      clock += minutes * 60_000;
      await tick();
      await Bun.sleep(15);
    };
    const count = () => monitor.snapshot().checks.length;

    await run(0);
    expect(count()).toBe(1);
    for (let i = 0; i < 7; i++) await run(3);
    expect(count()).toBe(1);

    odd = false;
    await run(3);
    await run(3);
    odd = true;
    await run(1);
    expect(count()).toBe(1);

    odd = false;
    await run(11);
    odd = true;
    await run(1);
    expect(count()).toBe(2);
    await run(3);
    expect(count()).toBe(2);
  });
});

describe('line monitor restart', () => {
  test('keeps each line on its latest check and its schedule', async () => {
    const first = await fixture([
      { id: 'acme', models: [{ id: 'm1', on: true }], keyList: [{ id: 'K1', on: true }] },
    ]);
    await first.monitor.check('acme/m1', true);
    first.predict('m2');
    await Bun.sleep(5);
    const latest = await first.monitor.check('acme/m1', true);
    await first.monitor.stop();
    const again = new LineMonitor(
      {
        gateway: 'http://127.0.0.1:9',
        apiKey: 'api',
        adminKey: 'admin',
        dataDir: first.dir,
        usagePath: join(first.dir, 'usage.jsonl'),
        notify: async () => true,
      },
      { detector: async () => undefined },
    );
    await again.init();
    cleanups.push(() => again.stop());
    expect(again.snapshot().lines.find((line) => line.line === 'acme/m1')?.check?.at).toBe(
      latest.at,
    );
    const lastCheckAt = (again as unknown as { lastCheckAt: Map<string, number> }).lastCheckAt;
    expect(lastCheckAt.get('acme/m1')).toBe(Date.parse(latest.at));
  });
});

describe('line settings', () => {
  test('persist, keep the first check time, and drop empty entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-settings-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const settings = new LineSettings(dir);
    await settings.set('acme/m1', { expected: 'm1', always: true, enforce: true });
    await settings.touch('acme/m1', '2026-12-01T00:00:00.000Z');
    await settings.touch('acme/m1', '2026-12-02T00:00:00.000Z');
    await settings.set('acme/m2', { always: true });
    await settings.set('acme/m2', { always: false });
    const again = new LineSettings(dir);
    await again.load();
    expect(again.get('acme/m1')).toEqual({
      expected: 'm1',
      always: true,
      since: '2026-12-01T00:00:00.000Z',
    });
    expect(again.entries().map(([line]) => line)).toEqual(['acme/m1']);
  });
});

describe('uptime slots', () => {
  const hour = 3_600_000;
  // 2026-12-10 12:00 in Shanghai: a slot boundary.
  const base = Date.parse('2026-12-10T04:00:00.000Z');
  const at = (hours: number) => new Date(base + hours * hour).toISOString();

  test('mark quarantine as down, short trouble as degraded, and time before the first verdict as none', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-slots-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const monitorDir = join(dir, 'monitor');
    await mkdir(monitorDir, { recursive: true });
    const check = (hours: number, decision: string, ok: boolean) =>
      JSON.stringify({ line: 'acme/m1', at: at(hours), ok, decision, claims: 'm1' });
    await writeFile(
      join(monitorDir, 'checks.jsonl'),
      [
        check(-1, 'error', false),
        check(0.5, 'scored', true),
        check(2.5, 'error', false),
        check(4.5, 'scored', false),
        check(8.5, 'scored', true),
      ].join('\n') + '\n',
    );
    await writeFile(
      join(monitorDir, 'settings.json'),
      JSON.stringify({ version: 1, lines: { 'acme/m1': { since: at(0.5) } } }),
    );
    const incident = (from: number, to: number) => ({
      id: `i${from}`,
      line: 'acme/m1',
      provider: 'acme',
      model: 'm1',
      kind: 'model',
      reason: 'mismatch',
      createdAt: at(from),
      updatedAt: at(to),
      retryAt: at(to),
      cooldownMs: 0,
      snapshots: [],
      offered: [],
      owned: true,
      active: false,
      restoredAt: at(to),
      groupRefs: [],
      attempts: [],
    });
    await writeFile(
      join(monitorDir, 'incidents.json'),
      JSON.stringify({
        version: 1,
        active: [],
        recent: [incident(4.5, 8.5), incident(10, 10.25)],
      }),
    );
    const now = base + 11 * hour;
    const monitor = new LineMonitor(
      {
        gateway: 'http://127.0.0.1:9',
        apiKey: 'api',
        adminKey: 'admin',
        dataDir: dir,
        usagePath: join(dir, 'usage.jsonl'),
        notify: async () => true,
        now: () => now,
      },
      { detector: async () => undefined },
    );
    await monitor.init();
    cleanups.push(() => monitor.stop());
    const slots = (await monitor.overview()).providers[0].models[0].slots;
    expect(slots).toHaveLength(84);
    const byStart = new Map(slots.map((slot) => [slot.from, slot]));
    expect(slots.at(-1)?.from).toBe(at(10));
    expect(slots.at(-1)?.to).toBe(at(12));
    expect(byStart.get(at(-2))?.state).toBe('none');
    expect(byStart.get(at(-2))?.checks).toBe(1);
    expect(byStart.get(at(0))?.state).toBe('up');
    expect(byStart.get(at(2))?.state).toBe('degraded');
    expect(byStart.get(at(4))?.state).toBe('down');
    expect(byStart.get(at(6))?.state).toBe('down');
    expect(byStart.get(at(8))?.state).toBe('degraded');
    expect(byStart.get(at(10))?.state).toBe('degraded');
  });

  test('merge into one strip: down only when every line with data was down', () => {
    const slot = (state: UptimeSlot['state'], checks = 0): UptimeSlot => ({
      from: 'a',
      to: 'b',
      state,
      checks,
    });
    const merged = mergeSlots([
      [slot('down', 1), slot('down'), slot('up'), slot('none'), slot('up')],
      [slot('down', 2), slot('none'), slot('degraded'), slot('none'), slot('up')],
    ]);
    expect(merged.map((item) => item.state)).toEqual(['down', 'down', 'degraded', 'none', 'up']);
    expect(merged[0].checks).toBe(3);
    expect(mergeSlots([])).toEqual([]);
  });
});

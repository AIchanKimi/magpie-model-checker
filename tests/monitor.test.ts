import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Detector } from '../vendor/lmfpd-sdk/index.js';
import { LineMonitor } from '../src/monitor';
import type { AdminProvider } from '../src/magpie-admin';

type Call = { path: string; body: any };
let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function fixture(providers: AdminProvider[]) {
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
});

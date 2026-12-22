import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Detector } from 'lmfpd-sdk';
import {
  LineMonitor,
  failureSummary,
  permanentReason,
  restOf,
  SHORT_GRACE_MS,
  SHORT_MS,
  type MonitorOptions,
} from '../src/monitor';
import { LineSettings } from '../src/line-settings';
import { slotStart, type LineStats } from '../src/line-stats';
import type { AdminProvider } from '../src/magpie-admin';
import {
  mergeSlots,
  packSlots,
  slotPercent,
  slotState,
  unpackSlots,
  type UptimeSlot,
} from '../src/monitor-types';

type Call = { path: string; body: any; query?: string; pin?: string };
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
  let replyStatus = 200;
  let afterProbe: (() => void) | null = null;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : undefined;
      calls.push({
        path: url.pathname,
        body,
        query: url.search,
        ...(req.headers.get('x-magpie-account')
          ? { pin: req.headers.get('x-magpie-account')! }
          : {}),
      });
      if (url.pathname === '/v1/magpie/accounts')
        return Response.json({
          object: 'list',
          data: providers.flatMap((provider) => {
            const all = (provider.models || []).map((model) => model.id);
            const allow = (ref: string) => {
              const list = provider.accountModels?.[ref.toLowerCase()];
              return list && list.length ? all.filter((id) => list.includes(id)) : all;
            };
            return [
              ...(provider.keyList || []).map((key) => ({
                provider: provider.id,
                id: key.id,
                pin: `${provider.id}/${key.id}`,
                kind: 'key',
                label: key.name || key.id,
                on: !provider.off && key.on !== false,
                models: allow(key.id),
              })),
              ...(provider.account?.logins || []).map((login) => ({
                provider: provider.id,
                id: `id-${login.user}`,
                pin: `${provider.id}/id-${login.user}`,
                kind: 'account',
                label: login.user,
                user: login.user,
                on: !provider.off && login.on !== false,
                models: allow(login.user || ''),
              })),
            ];
          }),
        });
      if (url.pathname === '/v1/magpie/admin/keys/off') {
        const provider = providers.find((item) => item.id === body?.id);
        if ((provider?.keyList || []).filter((key) => key.on !== false).length < 2)
          return Response.json(
            { error: "that's the only key in use; turn another on first" },
            { status: 500 },
          );
      }
      if (
        url.pathname.startsWith('/v1/magpie/admin/keys/') ||
        url.pathname.startsWith('/v1/magpie/admin/login/')
      )
        return Response.json({ ok: true });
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
      if (url.pathname === '/v1/chat/completions')
        return new Response('{"stop_reason":"max_tokens"}', {
          status: replyStatus,
          headers: {
            'content-type': 'application/json',
            'x-magpie-provider': 'acme',
            'x-magpie-model': 'acme/m1',
          },
        });
      return new Response('not found', { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  let prediction = 'm1';
  let probability: number | null = 0.9;
  let ranked: { model: string; score: number; probability: number }[] | null = null;
  let fails = false;
  let truncated = false;
  let partial = false;
  let probes = 0;
  let probeRows: Record<string, unknown>[] = [];
  const usage: unknown[] = [];
  const writeUsage = () =>
    writeFile(
      join(dir, 'usage.jsonl'),
      usage.map((item) => JSON.stringify(item)).join('\n') + '\n',
    );
  const detector = {
    builtAt: 'test',
    detect: async (config: any) => {
      probes++;
      if (afterProbe && probes > 1) {
        afterProbe();
        afterProbe = null;
      }
      if (probeRows.length) {
        usage.push(
          ...probeRows.map((extra) => ({
            t: new Date().toISOString(),
            agent: 'magpie',
            callerKeyId: 'probe-key',
            provider: 'acme',
            providerKeyId: 'K1',
            model: 'm1',
            status: 200,
            out: 200,
            ttft_ms: 100,
            ms: 400,
            ...extra,
          })),
        );
        await writeUsage();
      }
      if (fails) throw new Error('network down');
      if (truncated) {
        await Promise.all(
          [1, 2, 3].map((index) =>
            fetch(`${config.baseUrl}/chat/completions`, {
              method: 'POST',
              headers: { authorization: `Bearer ${config.apiKey}` },
              body: '{}',
            }).then((reply) => reply.text()),
          ),
        );
        return {
          error: 'No valid samples. This round cannot be scored.',
          samples: [
            { state: 'truncated', count: 140, expected_count: 153 },
            { state: 'truncated', count: 141, expected_count: 153 },
            { state: 'truncated', count: 139, expected_count: 153 },
          ],
        };
      }
      return {
        analysis: {
          decision: partial ? 'partial' : 'scored',
          prediction,
          prediction_name: prediction,
          probability,
          family_prediction: 'f',
          family_prediction_name: 'F',
          ...(ranked ? { results: ranked } : {}),
        },
        samples: [
          { state: partial ? 'failed' : 'complete' },
          { state: 'complete' },
          { state: 'complete' },
        ],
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
      online: async () => true,
      probeSettleMs: 2,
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
    probes: () => probes,
    predict: (next: string, chance: number | null = 0.9) => {
      prediction = next;
      probability = chance;
    },
    rank: (models: [string, number][]) => {
      ranked = models.map(([model, chance]) => ({ model, score: chance, probability: chance }));
    },
    breakProbe: (broken = true) => {
      fails = broken;
    },
    partialProbe: () => {
      partial = true;
    },
    truncateProbe: (value = true) => {
      truncated = value;
    },
    /** Usage rows Magpie logs for the probe's own requests, written while it runs. */
    logProbe: (...rows: Record<string, unknown>[]) => {
      probeRows = rows;
    },
    swap: (count: number) => {
      swapped = count;
    },
    /** What Magpie answers the probe's requests with. */
    reply: (status: number) => {
      replyStatus = status;
    },
    /** Runs once, as the second probe starts. */
    beforeSecondProbe: (step: () => void) => {
      afterProbe = step;
    },
    /** Appends usage rows and reads them in. */
    use: async (...rows: Record<string, unknown>[]) => {
      usage.push(...rows);
      await writeUsage();
      await inner(monitor).poll();
    },
  };
}

const row = (at: number, extra: Record<string, unknown> = {}) => ({
  t: new Date(at).toISOString(),
  agent: 'codex',
  provider: 'acme',
  providerKeyId: 'K1',
  model: 'm1',
  status: 200,
  in: 100,
  out: 500,
  ttft_ms: 1000,
  ms: 6000,
  ...extra,
});

const acme = (
  models: AdminProvider['models'] = [{ id: 'm1', on: true }, { id: 'm2' }],
): AdminProvider[] => [{ id: 'acme', models, keyList: [{ id: 'K1', on: true }] }];

// The manual checks below exercise enforcement on an in-use line. Idle
// lines in the archive only allow a one-round diagnostic.
async function activeFixture(...args: Parameters<typeof fixture>) {
  const result = await fixture(...args);
  await result.use(row((args[1]?.now?.() ?? Date.now()) - 10000));
  return result;
}

describe('line monitor', () => {
  test('narrows the key and restores it after a manual release', async () => {
    const { monitor, calls, notifications, predict } = await activeFixture(acme());
    predict('m2');
    const check = await monitor.check('acme/K1/m1');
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

    const release = await monitor.release('acme/K1/m1');
    expect(release.ok).toBe(true);
    const restore = calls.filter((call) => call.path.endsWith('/accountmodels')).at(-1);
    expect(restore?.body).toEqual({ id: 'acme', account: 'K1', allow: [], offered: ['m1', 'm2'] });
    expect(monitor.snapshot().incidents.length).toBe(0);
  });

  test('an unscorable 2xx round leaves the line alone', async () => {
    const { monitor, calls, notifications, truncateProbe } = await activeFixture(acme());
    truncateProbe();
    const check = await monitor.check('acme/K1/m1');
    expect(check.decision).toBe('unscorable');
    expect(check.ok).toBe(false);
    expect(check.requests?.map((request) => request.status)).toEqual([200, 200, 200]);
    expect(check.sampleStates?.every((sample) => sample.state === 'truncated')).toBe(true);
    expect(monitor.snapshot().incidents.length).toBe(0);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(false);
    expect(notifications).toEqual([]);
    expect(monitor.checks({}).total).toBe(1);
  });

  test("tells the probe's own usage rows apart, by its time and then by its key", async () => {
    const { monitor, use } = await fixture(acme());
    expect((await monitor.check('acme/K1/m1')).ok).toBe(true);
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
    const line = monitor.snapshot().lines.find((item) => item.line === 'acme/K1/m1');
    const stats = (monitor as unknown as { stats: LineStats }).stats;
    expect(stats.window('acme/K1/m1', now - HOUR, now + HOUR).tries).toBe(1);
    expect(line?.week.tries).toBe(2);
    const slot = (await monitor.overview()).providers[0].models[0].slots.at(-1)!;
    expect(slot.tries).toBe(1);
    expect(slot.ownTries).toBeGreaterThanOrEqual(1);
  });

  test('turns the key off until a little past the next slot when the model is all it serves', async () => {
    const clock = BASE + 30 * 60_000;
    const { monitor, calls, predict } = await activeFixture(
      [
        {
          id: 'acme',
          models: [{ id: 'm1' }, { id: 'm2' }],
          keyList: [
            { id: 'K1', on: true },
            { id: 'K2', on: true },
          ],
          accountModels: { k1: ['m1'] },
        },
      ],
      { now: () => clock },
    );
    predict('m2');
    await monitor.check('acme/K1/m1');
    const off = calls.find((call) => call.path.endsWith('/keys/off'));
    expect(off?.body).toEqual({ id: 'acme', ref: 'K1', hours: 1.75 });
    expect(calls.some((call) => call.path.endsWith('/provider/off'))).toBe(false);
    const incident = monitor.snapshot().incidents[0];
    expect(incident?.kind).toBe('key');
    expect(incident?.retryAt).toBe(new Date(BASE + 2 * HOUR).toISOString());
    // The retest turns that key alone back on, pinned to it.
    predict('m1');
    await monitor.check('acme/K1/m1');
    expect(calls.filter((call) => call.path.endsWith('/keys/on')).map((call) => call.body)).toEqual(
      [{ id: 'acme', ref: 'K1' }],
    );
    expect(monitor.snapshot().incidents).toEqual([]);
  });

  test('turns the provider off only when the key is its only one and serves just the model', async () => {
    const { monitor, calls, predict } = await activeFixture([
      {
        id: 'acme',
        models: [{ id: 'm1' }],
        keyList: [{ id: 'K1', on: true }],
        accountModels: { k1: ['m1'] },
      },
    ]);
    predict('m2');
    await monitor.check('acme/K1/m1');
    expect(calls.some((call) => call.path.endsWith('/provider/off'))).toBe(true);
    expect(monitor.snapshot().incidents[0]?.kind).toBe('provider');
  });

  test('pins every probe request to the line’s key', async () => {
    const { monitor, calls, truncateProbe } = await fixture(acme());
    truncateProbe();
    await monitor.check('acme/K1/m1');
    const sent = calls.filter((call) => call.path === '/v1/chat/completions');
    expect(sent.length).toBe(3);
    expect(sent.every((call) => call.pin === 'acme/K1')).toBe(true);
  });

  test('a probe Magpie sent through another key reaches no verdict', async () => {
    const { monitor, calls, predict, logProbe, use } = await fixture(acme());
    await use(row(Date.now() - HOUR, { providerKeyId: 'K2' }));
    logProbe({ providerKeyId: 'K2' }, { providerKeyId: 'K2' }, { providerKeyId: 'K2' });
    predict('m2');
    const check = await monitor.check('acme/K1/m1');
    expect(check.decision).toBe('route_mismatch');
    expect(check.error).toContain('K2');
    expect(monitor.snapshot().incidents.length).toBe(0);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(false);
  });

  test('a probe whose requests failed upstream reaches no verdict, and keeps the replies', async () => {
    const { monitor, calls, predict, logProbe } = await fixture(acme());
    logProbe({ status: 502, err: 'bad gateway', out: 0 }, {}, {});
    predict('m2');
    const check = await monitor.check('acme/K1/m1');
    expect(check.decision).toBe('error');
    expect(check.error).toContain('502');
    expect(check.tries?.map((item) => item.status).sort()).toEqual([200, 200, 502]);
    expect(monitor.snapshot().incidents.length).toBe(0);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(false);
  });

  test('upstream failure is unreachable without an identity verdict', async () => {
    const { monitor, notifications, predict, logProbe } = await activeFixture(acme());
    const fail = { status: 503, err: 'No available channel for model m1', out: 0, ms: 0 };
    logProbe(fail, fail, fail);
    predict('m2');
    const first = await monitor.check('acme/K1/m1');
    expect(first.decision).toBe('error');
    expect(first.down).toBe(true);
    await until(() => monitor.checks({}).total === 3);
    const history = monitor.checks({ line: 'acme/K1/m1' }).checks.map((item) => item.decision);
    expect(history).toEqual(['unreachable', 'error', 'error']);
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(notifications).toEqual([]);
    const model = (await monitor.overview()).providers[0].models[0];
    expect(model.slots.at(-1)?.state).not.toBe('mismatch');
  });

  test('a failed round, then Magpie resting the key, is unreachable at once', async () => {
    const providers = acme();
    const { monitor, predict, logProbe, truncateProbe, reply, beforeSecondProbe } =
      await activeFixture(providers);
    const fail = { status: 503, err: 'No available channel for model m1', out: 0, ms: 0 };
    logProbe(fail, fail, fail);
    predict('m2');
    // Magpie rests the key after that failure and answers the next round itself.
    beforeSecondProbe(() => {
      logProbe();
      truncateProbe();
      reply(429);
      providers[0].keyList![0].rest = {
        why: 'other',
        status: 503,
        until: new Date(Date.now() + HOUR).toISOString(),
        by: 'backoff',
        error: 'No available channel for model m1',
      };
    });
    await monitor.check('acme/K1/m1');
    await until(() => monitor.checks({}).total === 2);
    expect(monitor.snapshot().incidents).toEqual([]);
    const history = monitor.checks({ line: 'acme/K1/m1' }).checks.map((item) => item.decision);
    expect(history).toEqual(['unreachable', 'error']);
  });

  test('a key Magpie rests is not probed: no verdict, and not retried in the slot', async () => {
    const providers = acme();
    const { monitor, probes } = await fixture(providers);
    providers[0].keyList![0].rest = {
      why: 'rate',
      status: 429,
      until: new Date(Date.now() + HOUR).toISOString(),
    };
    const check = await monitor.check('acme/K1/m1');
    expect(check.decision).toBe('resting');
    await Bun.sleep(200);
    expect(probes()).toBe(0);
    expect(monitor.snapshot().incidents).toEqual([]);
  });

  test('a key resting for credit is not probed, and nothing is counted', async () => {
    const providers = acme();
    const { monitor, probes } = await fixture(providers);
    providers[0].keyList![0].rest = {
      why: 'credit',
      status: 402,
      until: new Date(Date.now() + HOUR).toISOString(),
      error: '余额不足',
    };
    const check = await monitor.check('acme/K1/m1');
    expect(check.decision).toBe('no_credit');
    expect(check.error).toContain('余额不足');
    await Bun.sleep(200);
    expect(probes()).toBe(0);
    expect(monitor.checks({ line: 'acme/K1/m1' }).checks).toEqual([]);
    expect(monitor.snapshot().incidents).toEqual([]);
    const model = (await monitor.overview()).providers[0].models[0];
    expect(model.rest?.why).toBe('credit');
    expect(model.slots.at(-1)?.state).not.toBe('mismatch');
  });

  test('a rest on another model of the key, or one already over, does not stop the probe', async () => {
    const providers = acme();
    const { monitor, probes } = await fixture(providers);
    providers[0].keyList![0].rest = {
      why: 'quota',
      status: 429,
      until: new Date(Date.now() + HOUR).toISOString(),
      model: 'other',
    };
    expect((await monitor.check('acme/K1/m1')).ok).toBe(true);
    providers[0].keyList![0].rest = {
      why: 'quota',
      status: 429,
      until: new Date(Date.now() - 1000).toISOString(),
    };
    expect((await monitor.check('acme/K1/m1')).ok).toBe(true);
    expect(probes()).toBe(2);
  });

  test('offline, nothing is probed and the check says so', async () => {
    const { monitor, probes } = await fixture(acme(), { online: async () => false });
    await monitor.readNetwork();
    expect(monitor.online).toBe(false);
    const check = await monitor.check('acme/K1/m1');
    expect(check.decision).toBe('offline');
    expect(probes()).toBe(0);
  });

  test('the policy puts a line off for good; always watch takes it back', async () => {
    const { monitor, calls, notifications, predict } = await activeFixture(acme());
    await monitor.setPolicy({ streak: { on: true, count: 1 } });
    predict('m2');
    await monitor.check('acme/K1/m1');
    const [incident] = monitor.snapshot().incidents;
    expect(incident.permanent?.reason).toContain('连续 1 个');
    expect(incident.retryAt).toBe('');
    expect(notifications.some((item) => item.includes('永久隔离'))).toBe(true);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(true);
    await monitor.configure('acme/K1/m1', { always: true });
    const [after] = monitor.snapshot().incidents;
    expect(after.permanent).toBeUndefined();
    expect(after.retryAt).not.toBe('');
  });

  test('a line set to always watch is never off for good', async () => {
    const { monitor, predict } = await fixture(acme());
    await monitor.setPolicy({ streak: { on: true, count: 1 } });
    await monitor.configure('acme/K1/m1', { always: true });
    predict('m2');
    await monitor.check('acme/K1/m1');
    expect(monitor.snapshot().incidents[0].permanent).toBeUndefined();
  });

  test('lifts its own quarantine for the retest and releases after a pass', async () => {
    const { monitor, calls, notifications, predict } = await activeFixture(acme());
    predict('m2');
    await monitor.check('acme/K1/m1');
    expect(monitor.snapshot().incidents.length).toBe(1);
    predict('m1');
    const retest = await monitor.check('acme/K1/m1');
    expect(retest.ok).toBe(true);
    expect(monitor.snapshot().incidents.length).toBe(0);
    const restores = calls.filter((call) => call.path.endsWith('/accountmodels'));
    expect(restores.at(-1)?.body.allow).toEqual([]);
    expect(notifications.at(-1)).toContain('线路已恢复');
  });

  test('a probe error is retried at once, three tries a slot, and changes nothing', async () => {
    const { monitor, calls, notifications, breakProbe, probes } = await activeFixture(acme());
    breakProbe();
    const check = await monitor.check('acme/K1/m1');
    expect(check.decision).toBe('error');
    await until(() => monitor.checks({}).total === 3);
    expect(probes()).toBe(3);
    expect(monitor.checks({ line: 'acme/K1/m1' }).checks.map((item) => item.decision)).toEqual([
      'error',
      'error',
      'error',
    ]);
    expect(monitor.snapshot().incidents.length).toBe(0);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(false);
    expect(notifications).toEqual([]);
  });

  test('three low-confidence rounds are still inconclusive', async () => {
    const { monitor, predict, probes } = await activeFixture(acme());
    predict('m2', 0.4);
    const first = await monitor.check('acme/K1/m1');
    expect(first.decision).toBe('uncertain');
    expect(monitor.snapshot().incidents).toEqual([]);
    await until(() => probes() >= 3 && monitor.checks({}).total === 3);
    const history = monitor.checks({ line: 'acme/K1/m1' }).checks.map((item) => item.decision);
    expect(history).toEqual(['uncertain', 'uncertain', 'uncertain']);
    expect(monitor.snapshot().incidents.length).toBe(0);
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
    expect(saved.lines['acme/K1/m1-max'].expected).toEqual(['m1']);

    predict('m3');
    await monitor.configure('acme/K1/m1-max', { expected: ['M3'] });
    expect((await monitor.overview()).providers[0].models[0].expected).toEqual(['m3']);
    // Picking a fingerprint judges the line again against it at once.
    await until(() => monitor.checks({}).checks.length > 0);
    const recheck = monitor.checks({}).checks[0];
    expect(recheck?.ok).toBe(true);
    expect(recheck?.expected).toEqual(['m3']);
    expect(recheck?.trigger).toBe('config');

    predict('m1');
    expect((await monitor.check('acme/K1/m1-max')).ok).toBe(false);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(true);
    await monitor.configure('acme/K1/m1-max', { expected: ['m1', 'm3'] });
    await until(() => monitor.snapshot().incidents.length === 0);
    expect(monitor.checks({}).checks[0].ok).toBe(true);

    await monitor.configure('acme/K1/m1-max', { expected: [] });
    const none = (await monitor.overview()).providers[0].models[0];
    expect(none.expected).toEqual([]);
    expect(none.judgeable).toBe(false);
    await monitor.configure('acme/K1/m1-max', { expected: null });
    expect((await monitor.overview()).providers[0].models[0].expected).toEqual(['m1']);
  });

  test('offers the version a mismatch pointed to, without adopting it', async () => {
    const { monitor, predict } = await fixture(acme());
    predict('m1-1017');
    await monitor.check('acme/K1/m1');
    const line = (await monitor.overview()).providers[0].models[0];
    expect(line.suggestion).toBe('m1-1017');
    expect(line.expected).toEqual(['m1']);
    predict('m3');
    await monitor.check('acme/K1/m1');
    expect((await monitor.overview()).providers[0].models[0].suggestion).toBeNull();
  });

  test('archives, with a reason, lines it cannot or need not watch', async () => {
    const clock = BASE + HOUR;
    const { monitor, use } = await fixture(
      [
        {
          id: 'judge',
          decide: 'https://judge.example/v1',
          models: [{ id: 'decision-model-preview', on: true }],
          keyList: [{ id: 'K1', on: true }],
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
          keyList: [{ id: 'K1', on: true }],
        },
        {
          id: 'sleepy',
          off: true,
          models: [{ id: 'm1', on: true }],
          keyList: [{ id: 'K1', on: true }],
        },
        {
          id: 'duo',
          models: [{ id: 'm1', on: true }],
          keyList: [
            { id: 'K1', on: true },
            { id: 'K2', on: false },
          ],
        },
      ],
      { now: () => clock },
    );
    await use(
      row(clock - 60_000),
      row(clock - 60_000, { provider: 'judge', model: 'decision-model-preview' }),
      row(clock - 9 * 24 * HOUR, { model: 'm3' }),
      row(clock - 60_000, { provider: 'gone', model: 'm1' }),
      row(clock - 60_000, { providerKeyId: 'OLD' }),
      row(clock - 60_000, { provider: 'duo' }),
      row(clock - 60_000, { provider: 'duo', providerKeyId: 'K2' }),
      // No key named: no line's.
      row(clock - 60_000, { providerKeyId: undefined }),
    );
    await monitor.configure('acme/K1/m2', { archived: true });
    const overview = await monitor.overview();
    const reasons = Object.fromEntries(
      overview.providers.flatMap((provider) =>
        provider.models.map((model) => [model.line, model.archived]),
      ),
    );
    expect(reasons).toEqual({
      'judge/K1/decision-model-preview': 'undetectable',
      'acme/K1/m1': null,
      'acme/K1/m2': 'manual',
      'acme/K1/m3': 'inactive',
      'acme/OLD/m1': 'missing',
      'sleepy/K1/m1': 'off',
      'gone/K1/m1': 'missing',
      'duo/K1/m1': null,
      'duo/K2/m1': 'off',
    });
    expect(overview.providers.find((item) => item.id === 'duo')!.keys).toEqual([
      { ref: 'K1', label: 'K1', kind: 'key', on: true, missing: false },
      { ref: 'K2', label: 'K2', kind: 'key', on: false, missing: false },
    ]);
    // Each tab asks for its own lines; the counts cover them all.
    const lines = async (scope: 'main' | 'archive' | 'none') =>
      (await monitor.overview(scope)).providers.flatMap((provider) =>
        provider.models.map((model) => model.line),
      );
    expect((await lines('main')).sort()).toEqual(['acme/K1/m1', 'duo/K1/m1']);
    expect((await lines('archive')).sort()).toEqual([
      'acme/K1/m2',
      'acme/K1/m3',
      'acme/OLD/m1',
      'duo/K2/m1',
      'gone/K1/m1',
      'judge/K1/decision-model-preview',
      'sleepy/K1/m1',
    ]);
    expect(await lines('none')).toEqual([]);
    expect((await monitor.overview('none')).summary).toEqual({
      providers: 2,
      lines: 2,
      active: 2,
      quarantined: 0,
      archived: 7,
    });
    const archive = (await monitor.overview('archive')).providers.find(
      (item) => item.id === 'acme',
    )!;
    expect(archive.slots).toHaveLength(84);
    await monitor.configureProvider('acme', { archived: true });
    const archived = (await monitor.overview()).providers.find((item) => item.id === 'acme')!;
    expect(archived.archived).toBe(true);
    expect(archived.models.find((model) => model.line === 'acme/K1/m1')?.archived).toBe('provider');

    // Kept by hand, a line stays in the list whatever would archive it by itself.
    await monitor.configureProvider('acme', { archived: false });
    await monitor.configure('acme/K1/m3', { archived: false });
    await monitor.configure('acme/K1/m2', { archived: false });
    await monitor.configureProvider('sleepy', { archived: false, all: true });
    const kept = async () =>
      Object.fromEntries(
        (await monitor.overview()).providers.flatMap((provider) =>
          provider.models.map((model) => [model.line, model.archived]),
        ),
      );
    expect(await kept()).toMatchObject({
      'acme/K1/m2': null,
      'acme/K1/m3': null,
      'sleepy/K1/m1': null,
    });
    // m2 was archived by hand, and unused besides: keeping it covers both.
    expect(monitor.settingsOf('acme/K1/m2')).toMatchObject({ kept: true });
    expect(monitor.settingsOf('acme/K1/m2').archived).toBeUndefined();
    expect(monitor.settingsOf('acme/K1/m3')).toMatchObject({ kept: true });
    await monitor.configure('acme/K1/m3', { archived: true });
    expect(monitor.settingsOf('acme/K1/m3')).toMatchObject({ archived: true });
    expect(monitor.settingsOf('acme/K1/m3').kept).toBeUndefined();
    // A line in use returns without being pinned.
    await monitor.configure('acme/K1/m1', { archived: true });
    await monitor.configure('acme/K1/m1', { archived: false });
    expect(monitor.settingsOf('acme/K1/m1').kept).toBeUndefined();
    await monitor.configureProvider('sleepy', { archived: true });
    expect((await kept())['sleepy/K1/m1']).toBe('provider');
    // Watching an archived line always brings it back to the main list.
    await monitor.configure('acme/K1/m2', { always: true, archived: false });
    expect((await kept())['acme/K1/m2']).toBeNull();
  });

  test('refuses a fingerprint the reference bank does not have', async () => {
    const { monitor } = await fixture([{ id: 'acme', models: [{ id: 'm1', on: true }] }]);
    await expect(monitor.configure('acme/K1/m1', { expected: ['nope'] })).rejects.toThrow(
      '参考库没有',
    );
    await expect(monitor.configure('no-slash', { always: true })).rejects.toThrow('线路格式无效');
  });

  test('a line set not to quarantine only notifies', async () => {
    const { monitor, calls, notifications, predict } = await activeFixture(acme());
    await monitor.configure('acme/K1/m1', { enforce: false });
    predict('m2');
    const check = await monitor.check('acme/K1/m1');
    expect(check.ok).toBe(false);
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(calls.some((call) => call.path.startsWith('/v1/magpie/admin/provider/'))).toBe(false);
    expect(notifications).toEqual([expect.stringContaining('未隔离')]);
  });

  test('a request is queued and answered at once', async () => {
    const { monitor } = await fixture(acme());
    expect(monitor.request(['acme/K1/m1', 'acme/K1/unknown', 'bad'])).toEqual({ queued: 1 });
    await until(() => monitor.checks({}).checks.length > 0);
    expect(monitor.checks({}).checks[0]?.line).toBe('acme/K1/m1');
    expect(monitor.checks({}).checks[0]?.trigger).toBe('manual');
  });
});

describe('line monitor anomalies', () => {
  const MIN = 60_000;
  /** End of the window judged: a five-minute boundary. */
  const END = BASE + HOUR;
  /** `count` rows ending inside the window that ends at `to`, sent `ms` before. */
  const windowRows = (to: number, count: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: count }, (_, index) => {
      const ms = Number(extra.ms ?? 6000);
      return row(to - (index + 1) * 50_000 - ms, extra);
    });
  /** 40 rows, one a minute, ending before `to`: speeds 90–110 tok/s, first tokens 900–1100 ms. */
  const stretch = (to: number, extra: Record<string, unknown> = {}, provider = 'acme') =>
    Array.from({ length: 40 }, (_, index) => {
      const ttft = 900 + (index % 5) * 50;
      const out = 450 + (index % 5) * 25;
      return row(to - (index + 1) * MIN - 6000, {
        provider,
        ttft_ms: ttft,
        ms: ttft + 5000,
        out,
        ...extra,
      });
    });
  const kinds = (found: [string, string][]) => found.map(([kind]) => kind);

  async function passed(
    extra: Partial<MonitorOptions> = {},
    providers = acme(),
  ): Promise<Awaited<ReturnType<typeof fixture>> & { setClock: (at: number) => void }> {
    let clock = END - 10 * MIN;
    const made = await fixture(providers, { now: () => clock, ...extra });
    return { ...made, setClock: (at: number) => (clock = at) };
  }

  test('a window whose median speed or first token leaves its stretch’s percentiles', async () => {
    const { monitor, use, setClock } = await passed();
    await use(...stretch(END - 10 * MIN));
    expect((await monitor.check('acme/K1/m1')).ok).toBe(true);
    setClock(END + 30_000);
    await use(...windowRows(END, 4, { out: 200, ttft_ms: 5000, ms: 10000 }));
    const found = monitor.windowAnomalies('acme/K1/m1', END, END + 30_000);
    expect(kinds(found)).toEqual(['speed', 'ttft']);
    expect(found[0][1]).toContain('低于参考段 p5–p95');
    const view = monitor.snapshot().lines.find((line) => line.line === 'acme/K1/m1')!;
    expect(view.reference?.speedN).toBe(40);
    expect(view.reference?.to).toBe(new Date(END - 10 * MIN).toISOString());
  });

  test('a window inside its stretch’s spread, or short of samples, raises nothing', async () => {
    const { monitor, use, setClock } = await passed();
    await use(...stretch(END - 10 * MIN));
    await monitor.check('acme/K1/m1');
    setClock(END + 30_000);
    await use(...windowRows(END, 4, { out: 480, ttft_ms: 1000, ms: 6000 }));
    expect(monitor.windowAnomalies('acme/K1/m1', END, END + 30_000)).toEqual([]);
    await use(...windowRows(END + 5 * MIN, 2, { out: 100, ttft_ms: 9000, ms: 12000 }));
    expect(monitor.windowAnomalies('acme/K1/m1', END + 5 * MIN, END + 5 * MIN)).toEqual([]);
  });

  test('the stretch is the requests before the last pass, not past a mismatch', async () => {
    const { monitor, use, setClock, predict } = await passed();
    await monitor.configure('acme/K1/m1', { enforce: false });
    // 300 tok/s before a mismatch, 100 after it, then a pass.
    await use(...stretch(END - 60 * MIN, { out: 1500 }));
    setClock(END - 55 * MIN);
    predict('m2');
    await monitor.check('acme/K1/m1');
    predict('m1');
    await use(...stretch(END - 10 * MIN).filter((item) => Date.parse(item.t) > END - 54 * MIN));
    setClock(END - 10 * MIN);
    await monitor.check('acme/K1/m1');
    setClock(END + 30_000);
    await use(...windowRows(END, 4, { out: 1500 }));
    expect(kinds(monitor.windowAnomalies('acme/K1/m1', END, END + 30_000))).toEqual(['speed']);
  });

  test('tiers are judged apart', async () => {
    const { monitor, use, setClock } = await passed();
    await use(...stretch(END - 10 * MIN, { tier_served: 'priority', out: 1500 }));
    await monitor.check('acme/K1/m1');
    setClock(END + 30_000);
    // No stretch at the default tier, so a slow default window says nothing.
    await use(...windowRows(END, 4, { out: 500 }));
    expect(monitor.windowAnomalies('acme/K1/m1', END, END + 30_000)).toEqual([]);
    await use(...windowRows(END, 4, { out: 500, tier_served: 'priority' }));
    const found = monitor.windowAnomalies('acme/K1/m1', END, END + 30_000);
    expect(kinds(found)).toEqual(['speed']);
    expect(found[0][1]).toContain('priority 档');
  });

  test('a short stretch takes in lines of the same fingerprint, unless their speed is far off', async () => {
    const providers: AdminProvider[] = [
      ...acme(),
      { id: 'beta', models: [{ id: 'm1', on: true }], keyList: [{ id: 'K1', on: true }] },
    ];
    const { monitor, use, setClock } = await passed({}, providers);
    await use(...stretch(END - 10 * MIN, {}, 'beta'));
    await monitor.check('beta/K1/m1');
    setClock(END + 30_000);
    await use(...windowRows(END, 4, { out: 200 }));
    const found = monitor.windowAnomalies('acme/K1/m1', END, END + 30_000);
    expect(kinds(found)).toEqual(['speed']);
    expect(found[0][1]).toContain('并入 beta/K1/m1');

    // A week of acme at three times beta's speed: beta no longer stands in.
    await use(
      ...Array.from({ length: 12 }, (_, index) =>
        row(END - 2 * 24 * HOUR - index * MIN, { out: 1500 }),
      ),
    );
    expect(monitor.windowAnomalies('acme/K1/m1', END, END + 30_000)).toEqual([]);
  });

  test('each window is judged once after it ends, and not if a check ran since it began', async () => {
    let clock = END + SHORT_GRACE_MS + 1000;
    const { monitor, use } = await fixture(acme(), { now: () => clock });
    const spy = spyOn(monitor, 'windowAnomalies');
    await use(row(END - 2 * MIN));
    await inner(monitor).tick();
    await inner(monitor).tick();
    // The first tick checked the line (mid cycle) inside the next window.
    expect(spy.mock.calls.map((call) => call[1])).toEqual([END]);
    await until(() => monitor.checks({}).checks.length > 0);
    clock = END + SHORT_MS + SHORT_GRACE_MS;
    await use(row(END + 3 * MIN));
    await inner(monitor).tick();
    expect(spy.mock.calls.map((call) => call[1])).toEqual([END]);
    clock = END + 2 * SHORT_MS + SHORT_GRACE_MS;
    await use(row(END + 8 * MIN));
    await inner(monitor).tick();
    expect(spy.mock.calls.map((call) => call[1])).toEqual([END, END + 2 * SHORT_MS]);
  });
});

describe('line monitor micro cycle', () => {
  test('a reply naming another model waits for evidence; a pass keeps the name', async () => {
    const { dir, monitor, use, notifications, calls } = await fixture(acme());
    await use(row(Date.now() - 1000, { served: 'm2' }));
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(notifications).toEqual([]);
    expect(calls.some((call) => call.path.endsWith('/accountmodels'))).toBe(false);
    await until(() => monitor.checks({}).checks.length > 0 && !monitor.snapshot().incidents.length);
    expect(monitor.checks({}).checks[0].trigger).toBe('anomaly');
    expect(monitor.snapshot().incidents).toEqual([]);
    const saved = JSON.parse(await readFile(join(dir, 'monitor', 'settings.json'), 'utf8'));
    expect(saved.lines['acme/K1/m1'].served).toEqual(['m2']);
    await use(row(Date.now() - 500, { served: 'm2' }));
    await Bun.sleep(30);
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(monitor.checks({}).checks.length).toBe(1);
  });

  test('a mismatch after the swap keeps the line quarantined on the fingerprint', async () => {
    const { monitor, use, predict, notifications } = await fixture(acme());
    predict('m2');
    await use(row(Date.now() - 1000, { served: 'm2' }));
    await until(() => monitor.checks({}).checks.length > 0);
    await Bun.sleep(20);
    const incident = monitor.snapshot().incidents[0];
    expect(incident?.decision).toBe('scored');
    expect(incident?.reason).toContain('指纹指向 m2');
    expect(notifications.filter((item) => item.includes('模型指纹警告'))).toHaveLength(1);
  });

  test('Magpie’s rules and the provider’s own names are no swap; old rows raise nothing', async () => {
    const { monitor, use, probes } = await fixture(
      acme([{ id: 'm1', name: 'Model One', on: true }]),
    );
    const now = Date.now();
    await use(
      row(now - 1000, { served: 'm1-2026-01-01' }),
      row(now - 1000, { served: 'model-one' }),
      row(now - 30 * 60_000, { served: 'm2' }),
    );
    await Bun.sleep(30);
    expect(monitor.snapshot().incidents).toEqual([]);
    // The line in use gets its mid-cycle check, and nothing for a swap.
    expect(monitor.checks({}).checks.map((check) => check.trigger)).toEqual(['periodic']);
    expect(probes()).toBe(1);
    expect(monitor.snapshot().lines[0].anomalies).toEqual([]);
  });

  test('an archived line is neither quarantined nor notified for a swap', async () => {
    const { monitor, use, notifications } = await fixture(acme());
    await monitor.configure('acme/K1/m1', { archived: true });
    await use(row(Date.now() - 1000, { served: 'm2' }));
    await inner(monitor).tick();
    await Bun.sleep(50);
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(notifications).toEqual([]);
    expect(monitor.checks({}).checks).toEqual([]);
  });

  test('a line set not to quarantine only notifies of a swap, and checks it', async () => {
    const { monitor, use, notifications } = await fixture(acme());
    await monitor.configure('acme/K1/m1', { enforce: false });
    await use(row(Date.now() - 1000, { served: 'm2' }));
    await until(() => monitor.checks({}).checks.length > 0);
    expect(notifications[0]).toContain('未隔离');
    expect(monitor.snapshot().incidents).toEqual([]);
  });

  test('two cold misses in a conversation check the line', async () => {
    const { monitor, use } = await fixture(acme());
    expect((await monitor.check('acme/K1/m1')).ok).toBe(true);
    const now = Date.now();
    const warm = { session: 's1', in: 1000, cache_read: 20000, ms: 3000 };
    const cold = { session: 's1', in: 22000, cache_read: 0, ms: 3000 };
    await use(row(now - 20_000, warm), row(now - 15_000, cold));
    await Bun.sleep(20);
    expect(monitor.checks({}).checks.length).toBe(1);
    // Another conversation's first request is cold by nature.
    await use(row(now - 12_000, { ...cold, session: 's2' }));
    await Bun.sleep(20);
    expect(monitor.checks({}).checks.length).toBe(1);
    await use(row(now - 10_000, { ...warm, in: 2000, cache_read: 22000 }), row(now - 5000, cold));
    await until(() => monitor.checks({}).checks.length > 1);
    expect(monitor.checks({}).checks[0].trigger).toBe('anomaly');
    const anomalies = monitor
      .snapshot()
      .lines.find((line) => line.line === 'acme/K1/m1')!.anomalies;
    expect(anomalies[0]).toContain('缓存连续冷掉 2 次');
  });
});

describe('line monitor schedule', () => {
  test('a line in use every twenty minutes, renewed by any check; an anomaly checks at once', async () => {
    let clock = BASE + 10 * 60_000;
    const { monitor, use } = await fixture(acme(), { now: () => clock });
    const tick = async (minutes = 0) => {
      clock += minutes * 60_000;
      await use(row(clock - 30_000));
      await inner(monitor).tick();
      await Bun.sleep(30);
    };
    const triggers = () => monitor.checks({ limit: 200 }).checks.map((check) => check.trigger);

    await tick();
    expect(triggers()).toEqual(['periodic']);
    await tick(10);
    await tick(9);
    expect(triggers()).toEqual(['periodic']);
    await tick(1);
    expect(triggers()).toEqual(['periodic', 'periodic']);

    await tick(5);
    inner(monitor).slots.addAnomaly('acme/K1/m1', slotStart(clock), 'ttft', 'slow', clock);
    await tick(1);
    expect(triggers()).toEqual(['anomaly', 'periodic', 'periodic']);
    // Twenty minutes from the anomaly's check, not from the last periodic one.
    await tick(15);
    expect(triggers()).toHaveLength(3);
    await tick(5);
    expect(triggers()).toEqual(['periodic', 'anomaly', 'periodic', 'periodic']);
  });

  test('the scheduler leaves a key alone while Magpie rests it', async () => {
    const clock = BASE + 10 * 60_000;
    const providers = acme();
    providers[0].keyList![0].rest = {
      why: 'credit',
      status: 402,
      until: new Date(clock + HOUR).toISOString(),
    };
    const { monitor, probes } = await fixture(providers, { now: () => clock });
    await monitor.configure('acme/K1/m1', { always: true });
    await inner(monitor).tick();
    await Bun.sleep(30);
    expect(probes()).toBe(0);
    expect(monitor.checks({ limit: 200 }).checks).toEqual([]);
  });

  test('a watched line out of use once a slot; a quarantined one retested once a slot', async () => {
    let clock = BASE + 10 * 60_000;
    const { monitor, predict } = await fixture(acme(), { now: () => clock });
    const tick = async (minutes = 0) => {
      clock += minutes * 60_000;
      await inner(monitor).tick();
      await Bun.sleep(30);
    };
    const count = () => monitor.checks({ limit: 200 }).checks.length;
    await monitor.configure('acme/K1/m1', { always: true });
    await tick();
    expect(count()).toBe(1);
    await tick(30);
    await tick(30);
    expect(count()).toBe(1);
    await tick(60);
    expect(count()).toBe(2);

    predict('m2');
    await monitor.check('acme/K1/m1');
    expect(monitor.snapshot().incidents.length).toBe(1);
    await tick(1);
    expect(count()).toBe(3);
    await tick(120);
    expect(count()).toBe(4);
    expect(monitor.checks({}).checks[0].trigger).toBe('retest');
    await tick(5);
    expect(count()).toBe(4);
  });

  test('an archived line, by hand or under a provider off, gets no check of its own; by hand it runs', async () => {
    let clock = BASE + 10 * 60_000;
    const off = acme();
    off[0].off = true;
    for (const [providers, hide] of [
      [acme(), true],
      [off, false],
    ] as const) {
      const { monitor, use } = await fixture(providers, { now: () => clock });
      if (hide) await monitor.configure('acme/K1/m1', { archived: true });
      const count = () => monitor.checks({ limit: 200 }).checks.length;
      for (let minute = 0; minute < 45; minute += 5) {
        clock += 5 * 60_000;
        await use(row(clock - 30_000));
        await inner(monitor).tick();
        await Bun.sleep(30);
      }
      expect(count()).toBe(0);
      monitor.request(['acme/K1/m1']);
      await Bun.sleep(50);
      expect(count()).toBe(1);
    }
  });
});

describe('line monitor persistence', () => {
  test('moves the old check log into month files and keeps every check', async () => {
    const legacy = [
      {
        line: 'acme/K1/m1',
        at: '2026-11-30T17:00:00.000Z',
        ok: true,
        decision: 'scored',
        expected: 'm1',
      },
      { line: 'acme/K1/m1', at: '2026-12-01T01:00:00.000Z', ok: false, decision: 'error' },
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
          lines: { 'acme/K1/m1': { expected: 'm3', since: '2026-12-01T00:00:00.000Z' } },
        }),
      );
    });
    expect((await readdir(join(dir, 'monitor', 'checks'))).sort()).toEqual(['2026-12.jsonl']);
    expect((await readdir(join(dir, 'monitor'))).includes('checks.jsonl.migrated')).toBe(true);
    const page = monitor.checks({ line: 'acme/K1/m1', limit: 1 });
    expect(page.checks[0].decision).toBe('error');
    expect(page.more).toBe(true);
    const older = monitor.checks({ line: 'acme/K1/m1', before: page.checks[0].at });
    expect(older.checks[0].expected).toEqual(['m1']);
    expect(older.more).toBe(false);
    expect((await monitor.overview()).providers[0].models[0].expected).toEqual(['m3']);

    await monitor.check('acme/K1/m1');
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
    expect(again.checks({ line: 'acme/K1/m1' }).total).toBe(3);
  });

  test('settings keep lists, archived lines and providers, and drop empty entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'magpie-settings-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const settings = new LineSettings(dir);
    await settings.set('acme/K1/m1', {
      expected: ['m1', 'm1', 'm1-1017'],
      always: true,
      enforce: true,
    });
    await settings.set('acme/K1/m2', { always: true });
    await settings.set('acme/K1/m2', { always: false });
    await settings.set('acme/K1/m3', { archived: true, expected: [] });
    await settings.setProvider('acme', { archived: true });
    const again = new LineSettings(dir);
    await again.load();
    expect(again.get('acme/K1/m1')).toEqual({ expected: ['m1', 'm1-1017'], always: true });
    expect(again.get('acme/K1/m3')).toEqual({ expected: [], archived: true });
    expect(again.entries().map(([line]) => line)).toEqual(['acme/K1/m1', 'acme/K1/m3']);
    expect(again.provider('acme').archived).toBe(true);
  });
});

describe('uptime strip', () => {
  const at = (hours: number) => BASE + hours * HOUR;
  const iso = (hours: number) => new Date(at(hours)).toISOString();

  test('black for a mismatch or quarantine, red/yellow by availability, gray without data', async () => {
    const now = at(13);
    const incident = {
      id: 'i1',
      line: 'acme/K1/m1',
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
          { line: 'acme/K1/m1', at: iso(0.5), ok: true, decision: 'scored' },
          { line: 'acme/K1/m1', at: iso(6.5), ok: false, decision: 'scored', prediction: 'm2' },
          { line: 'acme/K1/m1', at: iso(10.5), ok: false, decision: 'error' },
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
    inner(monitor).slots.addAnomaly('acme/K1/m1', at(10), 'ttft', 'slow', at(10.2));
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
    expect(slotPercent(slots)).toBeCloseTo(21 / 29);
    // On the wire an empty slot is its span alone, and comes back whole.
    const packed = packSlots(slots);
    expect(packed.filter((slot) => typeof slot === 'string').length).toBe(
      slots.filter((slot) => slot.state === 'none' && !slot.anomalies.length && !slot.tries).length,
    );
    expect(packed.at(-1)).toBe(`${iso(12)}/${slots.at(-1)!.to}`);
    expect(unpackSlots(packed)).toEqual(slots);
  });

  test('off for good: black until it went permanent, gray after, black again on a failed check by hand', async () => {
    const now = at(13);
    const incident = {
      id: 'i1',
      line: 'acme/K1/m1',
      provider: 'acme',
      model: 'm1',
      kind: 'model',
      reason: 'mismatch',
      createdAt: iso(0.5),
      updatedAt: iso(4.5),
      retryAt: '',
      cooldownMs: 0,
      snapshots: [],
      offered: [],
      owned: true,
      active: true,
      groupRefs: [],
      attempts: [],
      permanent: { at: iso(4.5), reason: '连续 3 个' },
    };
    const { monitor } = await fixture(acme(), { now: () => now }, async (dir) => {
      await mkdir(join(dir, 'monitor'), { recursive: true });
      await writeFile(
        join(dir, 'monitor', 'checks.jsonl'),
        JSON.stringify({
          line: 'acme/K1/m1',
          at: iso(10.5),
          ok: false,
          decision: 'scored',
          prediction: 'm2',
        }) + '\n',
      );
      await writeFile(
        join(dir, 'monitor', 'incidents.json'),
        JSON.stringify({ version: 1, active: [incident], recent: [] }),
      );
    });
    const slots = (await monitor.overview()).providers[0].models[0].slots;
    const state = (hours: number) => slots.find((slot) => slot.from === iso(hours))?.state;
    expect([0, 2, 4, 6, 8, 10, 12].map(state)).toEqual([
      'mismatch',
      'mismatch',
      'mismatch',
      'none',
      'none',
      'mismatch',
      'none',
    ]);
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

test('the first-run guide shows while Magpie refuses the admin key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-monitor-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () =>
      Response.json(
        { error: { message: 'this gateway key may not manage magpie' } },
        { status: 403 },
      ),
  });
  cleanups.push(() => server.stop(true));
  const options = {
    gateway: `http://127.0.0.1:${server.port}`,
    apiKey: 'api',
    dataDir: dir,
    usagePath: join(dir, 'usage.jsonl'),
    notify: async () => true,
  };
  const off = new LineMonitor({ ...options, adminKey: '' }, { detector: async () => undefined });
  expect((await off.overview('main')).setup).toBe('missing');
  const refused = new LineMonitor(
    { ...options, adminKey: 'plain' },
    { detector: async () => undefined },
  );
  const view = await refused.overview('main');
  expect(view.setup).toBe('rejected');
  expect(view.providersError).toContain('HTTP 403');
});

test('a close call between accepted fingerprints passes without a retry', async () => {
  const { monitor, predict, rank, probes } = await fixture(acme(), {}, async (dir) => {
    await mkdir(join(dir, 'monitor'), { recursive: true });
    await writeFile(
      join(dir, 'monitor', 'settings.json'),
      JSON.stringify({
        version: 1,
        lines: { 'acme/K1/m1': { expected: ['m1', 'm1-1017'], since: '2026-12-01T00:00:00.000Z' } },
      }),
    );
  });
  predict('m1', 0.54);
  rank([
    ['m1', 0.54],
    ['m1-1017', 0.45],
  ]);
  const check = await monitor.check('acme/K1/m1');
  expect(check.decision).toBe('scored');
  expect(check.ok).toBe(true);
  expect(probes()).toBe(1);
  expect(monitor.snapshot().incidents).toEqual([]);
});

const slot = (
  tries: number,
  failed: number,
  anomalies: string[] = [],
  ownTries = 0,
  ownFailed = 0,
) => ({
  tries,
  failed,
  canceled: 0,
  ownTries,
  ownFailed,
  ttft: null,
  speed: null,
  hitRate: null,
  checks: 0,
  passed: 0,
  mismatched: 0,
  unreachable: 0,
  quarantined: false,
  blocked: false,
  anomalies,
});

test('availability bands: 95% is green, 90% is yellow, below 90% is red', () => {
  expect(slotState(slot(100, 5))).toBe('up');
  expect(slotState(slot(100, 6))).toBe('degraded');
  expect(slotState(slot(100, 10))).toBe('degraded');
  expect(slotState(slot(100, 11))).toBe('down');
});

test('one failed try is only yellow; two can be red', () => {
  expect(slotState(slot(3, 1))).toBe('degraded');
  expect(slotState(slot(3, 2))).toBe('down');
});

test('an anomaly counts as one failed try in the slot', () => {
  expect(slotState(slot(2, 0, ['slow']))).toBe('degraded');
  expect(slotState(slot(2, 0, ['slow', 'ttft']))).toBe('down');
});

test('probe tries count with the line’s other requests', () => {
  expect(slotState(slot(100, 0, [], 3, 0))).toBe('up');
  expect(slotState(slot(100, 0, [], 3, 1))).toBe('up');
  expect(slotState(slot(20, 0, [], 3, 2))).toBe('degraded');
  expect(slotState(slot(20, 0, [], 3, 3))).toBe('down');
});

test('a slot whose only try failed is yellow', () => {
  expect(slotState(slot(1, 1))).toBe('degraded');
});

test('3 failures in a busy two-hour slot stay green', () => {
  expect(slotState(slot(175, 3))).toBe('up');
});

describe('permanent policy', () => {
  const at = (hour: number) => new Date(BASE + hour * HOUR).toISOString();
  const verdict = (hour: number, ok: boolean, decision = 'scored'): any => ({
    at: at(hour),
    line: 'acme/K1/m1',
    ok,
    decision,
    prediction: ok ? 'm1' : 'm2',
    expected: ['m1'],
  });
  const only = (rule: 'streak' | 'share', count: number, share = 0.5) => ({
    streak: { on: rule === 'streak', count },
    share: { on: rule === 'share', share, coverage: count / 84 },
  });

  test('a run of bad slots, each by its last verdict; a pass breaks it', () => {
    const policy = only('streak', 3);
    const run = [
      verdict(0, false),
      verdict(0.5, false),
      verdict(2, false),
      verdict(4, false, 'error'),
    ];
    expect(permanentReason(run, policy)).toBeNull();
    expect(permanentReason(run, policy, slotStart(BASE + 6 * HOUR))).toContain('连续 3 个');
    const broken = [verdict(0, false), verdict(2, true), verdict(4, false)];
    expect(permanentReason(broken, policy, slotStart(BASE + 6 * HOUR))).toBeNull();
    // A slot that ended on a pass is a good slot.
    const healed = [verdict(0, false), verdict(2, false), verdict(2.5, true), verdict(4, false)];
    expect(permanentReason(healed, policy, slotStart(BASE + 6 * HOUR))).toBeNull();
  });

  test('a share of judged slots, once there are enough, takes the lines that alternate', () => {
    const policy = only('share', 4);
    const three = [verdict(0, false), verdict(2, true), verdict(4, false)];
    expect(permanentReason(three, policy)).toBeNull();
    expect(permanentReason([...three, verdict(6, true)], policy)).toContain('50%');
    expect(permanentReason([...three, verdict(6, true), verdict(8, true)], policy)).toBeNull();
  });

  test('defaults: six slots in a row, or half once half the week is judged', async () => {
    const { monitor } = await fixture(acme());
    expect(monitor.policy()).toEqual({
      streak: { on: true, count: 6 },
      share: { on: true, share: 0.5, coverage: 0.5 },
    });
  });
});

test('a refusal the detector retried is named once, with a count', () => {
  const refusal = (id: string) => ({
    status: 503,
    err: `kele520: No available channel for model m1 under group codex (request id: ${id})`,
  });
  expect(failureSummary([refusal('a'), refusal('b'), refusal('c'), { status: 502 }])).toBe(
    '503 kele520: No available channel for model m1 under group codex ×3；502',
  );
});

test('restOf: the key’s rest, for the whole key or this model, until it ends', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const providers: AdminProvider[] = [
    {
      id: 'acme',
      keyList: [
        { id: 'K1', rest: { why: 'credit', status: 402, until: '2026-12-13T13:00:00Z' } },
        {
          id: 'K2',
          rest: { why: 'quota', status: 429, until: '2026-12-13T13:00:00Z', model: 'm2' },
        },
        { id: 'K3', rest: { why: 'rate', status: 429, until: '2026-12-13T11:00:00Z' } },
      ],
    },
  ];
  expect(restOf(providers, { provider: 'acme', ref: 'k1', model: 'm1' }, now)?.why).toBe('credit');
  expect(restOf(providers, { provider: 'acme', ref: 'K2', model: 'm1' }, now)).toBeNull();
  expect(restOf(providers, { provider: 'acme', ref: 'K2', model: 'm2' }, now)?.why).toBe('quota');
  expect(restOf(providers, { provider: 'acme', ref: 'K3', model: 'm1' }, now)).toBeNull();
  expect(restOf(null, { provider: 'acme', ref: 'K1', model: 'm1' }, now)).toBeNull();
});

test('unreachable slots cannot make a quarantine permanent', () => {
  const at = (hours: number) =>
    new Date(Date.parse('2026-12-13T00:00:00Z') + hours * HOUR).toISOString();
  const checks = [0, 2, 4].map((hours) => ({
    at: at(hours),
    line: 'acme/K1/m1',
    ok: false,
    decision: 'unreachable',
    prediction: '',
    family: '',
    samples: 0,
    durationMs: 0,
  }));
  const policy = {
    streak: { on: true, count: 3 },
    share: { on: false, share: 0.5, coverage: 0.5 },
  };
  expect(permanentReason(checks, policy)).toBeNull();
});

describe('monitoring modes', () => {
  const login = 'acme/alice/m1';
  const mixed = () => [
    { ...acme()[0], account: { logins: [{ agent: 'codex', user: 'Alice', on: true }] } },
  ];
  const accountRow = () =>
    row(Date.now() - 1000, { providerKeyId: undefined, providerAccount: 'Alice', served: 'm2' });
  test('provider policy reflects effective monitoring independently of the selected tab', async () => {
    const { monitor } = await fixture([
      { id: 'subscription', models: [{ id: 'm1', on: true }], account: mixed()[0].account },
      ...mixed(),
      { id: 'unknown', models: [] },
      { ...acme()[0], id: 'keys' },
    ]);
    const modes = async () =>
      Object.fromEntries(
        (await monitor.overview('none')).monitoring.map((p) => [
          p.id,
          p.mode === 'inherit' ? p.defaultMode : p.mode,
        ]),
      );
    expect(await modes()).toEqual({
      subscription: 'passive',
      acme: 'mixed',
      unknown: 'passive',
      keys: 'full',
    });
    await monitor.configureProvider('acme', { mode: 'passive' });
    await monitor.setPolicy({ subscriptionProbes: true });
    expect(await modes()).toEqual({
      subscription: 'full',
      acme: 'passive',
      unknown: 'passive',
      keys: 'full',
    });
    await monitor.configureProvider('subscription', { mode: 'archived' });
    expect((await modes()).subscription).toBe('archived');
  });
  test('logins default to passive even for anomalies, always watch and config; keys stay independent', async () => {
    const { monitor, use, probes, calls } = await fixture(mixed());
    await use(accountRow());
    await monitor.configure(login, { always: true, expected: ['m2'] });
    await inner(monitor).tick();
    await Bun.sleep(25);
    expect(probes()).toBe(0);
    expect(monitor.snapshot().incidents).toEqual([]);
    expect(calls.some((c) => c.body)).toBe(false);
    await use(row(Date.now() - 500));
    await inner(monitor).tick();
    await until(() => monitor.checks({}).total === 1);
    expect(monitor.checks({}).checks[0].line).toBe('acme/K1/m1');
    expect(
      (await monitor.overview()).providers[0].models.find((m) => m.line === login)?.automatic,
    ).toBe(false);
    await monitor.setPolicy({ subscriptionProbes: true });
    await inner(monitor).tick();
    await until(() => monitor.checks({}).total === 2);
    expect(probes()).toBe(2);
    await monitor.setPolicy({ subscriptionProbes: false });
    await inner(monitor).tick();
    expect(probes()).toBe(2);
  });
  test('explicit full monitoring overrides the login default until inheritance is restored', async () => {
    const { monitor, use, probes, dir } = await fixture(mixed());
    await use(accountRow());
    await monitor.configureProvider('acme', { mode: 'full' });
    await monitor.check(login, 'periodic');
    expect(probes()).toBe(1);
    const settings = new LineSettings(join(dir, 'monitor'));
    await settings.load();
    expect(settings.provider('acme').full).toBe(true);
    await monitor.configureProvider('acme', { mode: 'inherit' });
    expect((await monitor.check(login, 'periodic')).decision).toBe('skipped');
  });
  test('manual checks bypass every restriction for a single round only', async () => {
    const { monitor, breakProbe, use, probes, calls } = await fixture(mixed());
    breakProbe();
    await use(accountRow());
    for (const mode of ['inherit', 'passive', 'archived'] as const) {
      await monitor.configureProvider('acme', { mode });
      const before = probes();
      for (const trigger of ['anomaly', 'config', 'periodic', 'retest'] as const)
        expect((await monitor.check(login, trigger)).decision).toBe('skipped');
      monitor.request([login]);
      await until(() => monitor.checks({}).total === before + 1);
      await inner(monitor).tick();
      await Bun.sleep(30);
      expect(probes()).toBe(before + 1);
    }
    expect(calls.some((c) => c.body)).toBe(false);
  });
  test('provider passive wins over login opt-in and persists across archive and restart', async () => {
    const { monitor, dir, use, probes, predict } = await fixture(mixed());
    await monitor.setPolicy({ subscriptionProbes: true });
    await monitor.setPolicy({ streak: { count: 10 } });
    await monitor.configureProvider('acme', { mode: 'passive' });
    await monitor.configureProvider('acme', { archived: true });
    await monitor.configureProvider('acme', { archived: false });
    const settings = new LineSettings(join(dir, 'monitor'));
    await settings.load();
    expect(settings.policy().subscriptionProbes).toBe(true);
    expect(settings.provider('acme').passive).toBe(true);
    await use(accountRow(), row(Date.now() - 1000, { served: 'm2' }));
    await monitor.configure('acme/K1/m1', { expected: ['m2'] });
    await inner(monitor).tick();
    expect(probes()).toBe(0);
    expect((await monitor.overview('none')).monitoring[0]).toMatchObject({
      mode: 'passive',
      accounts: true,
      keys: true,
    });
    predict('m1');
    await monitor.check('acme/K1/m1');
    expect(probes()).toBe(1);
    expect(monitor.snapshot().incidents).toEqual([]);
  });
  test('auto-archived lines cannot trigger config checks or escalate manual checks', async () => {
    for (const off of [true, false]) {
      const { monitor, predict, probes, calls } = await fixture([{ ...acme()[0], off }]);
      const line = 'acme/K1/m1';
      expect((await monitor.overview()).providers[0].models[0].archived).toBe(
        off ? 'off' : 'inactive',
      );
      await monitor.configure(line, { expected: ['m2'] });
      expect((await monitor.check(line, 'config')).decision).toBe('skipped');
      predict('m1');
      await monitor.check(line);
      expect(probes()).toBe(1);
      expect(monitor.snapshot().incidents).toEqual([]);
      expect(calls.some((c) => c.body)).toBe(false);
    }
  });
  test('passive archive evidence reaches the right line without issuing model requests', async () => {
    const { monitor, dir, use, probes, calls } = await fixture(acme());
    await monitor.configureProvider('acme', { mode: 'passive' });
    const at = Date.now() - 10000;
    const time = new Date(at).toISOString();
    const day = join(dir, 'request-archive', time.slice(0, 10));
    await mkdir(day, { recursive: true });
    await writeFile(
      join(day, 'reply.json'),
      JSON.stringify({
        call: { time, provider: 'acme', route: 42, status: 200, usage: { response_id: 'resp-1' } },
        response: {
          body: JSON.stringify({
            status: 'completed',
            model: 'm2',
            safety_buffering: true,
            output: [{ type: 'message', text: 'PRIVATE_TEXT' }],
          }),
        },
      }),
    );
    await use(row(at, { route_id: 42, response_id: 'resp-1' }));
    await inner(monitor).tick();
    await until(() => monitor['archive'].status === 'ready');
    const overview = await monitor.overview('main');
    expect(overview.providers[0].models[0]).toMatchObject({
      automatic: false,
      passive: { total: 1, mismatch: 1, buffered: 1 },
    });
    expect(JSON.stringify(overview)).not.toContain('PRIVATE_TEXT');
    expect(probes()).toBe(0);
    expect(calls.some((c) => c.body)).toBe(false);
    await monitor.configureProvider('acme', { mode: 'archived' });
    expect((await monitor.overview('archive')).providers[0].models[0].passive).toBeUndefined();
  });

  test('pausing automatic retests preserves existing quarantines even on a manual pass', async () => {
    const { monitor, predict, probes } = await activeFixture(acme());
    const line = 'acme/K1/m1';
    predict('m2');
    await monitor.check(line);
    expect(monitor.snapshot().incidents).toHaveLength(1);
    await monitor.configureProvider('acme', { mode: 'passive' });
    expect((await monitor.check(line, 'retest')).decision).toBe('skipped');
    predict('m1');
    expect((await monitor.check(line)).ok).toBe(true);
    expect(probes()).toBe(2);
    expect(monitor.snapshot().incidents).toHaveLength(1);
    expect(monitor.snapshot().incidents[0].lifted).toBeFalsy();
    await monitor.release(line);
    expect(monitor.snapshot().incidents).toHaveLength(0);
  });

  test('a queued automatic check is discarded after the provider switches to passive', async () => {
    const { monitor, probes } = await activeFixture(acme());
    monitor.request(['acme/K1/m1'], 'periodic');
    await monitor.configureProvider('acme', { mode: 'passive' });
    await Bun.sleep(60);
    expect(probes()).toBe(0);
  });
  test('two samples plus a failed one keep the previous state even after a name anomaly', async () => {
    const { monitor, use, probes, partialProbe } = await fixture(acme());
    partialProbe();
    await use(row(Date.now() - 1000, { served: 'm2' }));
    await until(() => monitor.checks({}).total > 0);
    await inner(monitor).tick();
    expect(probes()).toBe(1);
    expect(monitor.checks({}).checks[0]).toMatchObject({ samples: 2, decision: 'partial' });
    expect(monitor.snapshot().incidents).toEqual([]);
  });
});

import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server';
import { cacheFixture } from './bank-fixture';

async function fixture(cached = false, downloadable = false, builtAt = 'test-snapshot') {
  const dir = await mkdtemp(join(tmpdir(), 'fingerprint-bank-test-'));
  const downloads: Request[] = [];
  let published = builtAt;
  let failChunks = false;
  let samples = 0;
  const source = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      downloads.push(req);
      if (downloadable) {
        const cache = cacheFixture(published);
        const bankLength = cache.readUInt32LE(0);
        if (new URL(req.url).pathname.endsWith('/bundle.json'))
          return new Response(cache.subarray(4, 4 + bankLength));
        if (failChunks) return new Response('Unavailable', { status: 503 });
        const bytes = cache.subarray(4 + bankLength);
        // A single-segment Zstandard frame containing one uncompressed block.
        const header = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, bytes.length, 0, 0, 0]);
        header.writeUIntLE((bytes.length << 3) | 1, 6, 3);
        return new Response(Buffer.concat([header, bytes]));
      }
      return new Response('Unavailable', { status: 503 });
    },
  });
  const gateway = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/v1/models') return Response.json({ data: [{ id: 'vendor/model' }] });
      if (req.method === 'POST') samples++;
      return Response.json(
        { error: { message: 'Test gateway does not sample' }, data: [] },
        { status: req.method === 'POST' ? 503 : 200 },
      );
    },
  });
  let service: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await mkdir(join(dir, 'ui'));
    await writeFile(join(dir, 'ui/index.html'), '<head></head>');
    if (cached) {
      await writeFile(join(dir, 'reference.bin'), cacheFixture(builtAt));
      await utimes(join(dir, 'reference.bin'), new Date(0), new Date(0));
    }
    service = await startServer({
      port: 0,
      dataDir: dir,
      uiDir: join(dir, 'ui'),
      gateway: `http://127.0.0.1:${gateway.port}`,
      apiKey: 'gateway-secret',
      bankSource: `http://127.0.0.1:${source.port}/`,
      bankCheck: false,
    });
    const base = `http://127.0.0.1:${service.port}`;
    const html = await (await fetch(base)).text();
    const token = JSON.parse(html.match(/window\.__FINGERPRINT__=(.*?)<\/script>/)![1]).token;
    return {
      base,
      downloads,
      publish(version: string, unavailable = false) {
        published = version;
        failChunks = unavailable;
      },
      cachedBytes: () => Bun.file(join(dir, 'reference.bin')).arrayBuffer(),
      samples: () => samples,
      api: (path: string, init: RequestInit = {}) =>
        fetch(`${base}/api/${path}`, {
          ...init,
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
        }),
      async close() {
        await service?.close();
        source.stop(true);
        gateway.stop(true);
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await service?.close();
    source.stop(true);
    gateway.stop(true);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

test('opening the page never fetches reference data', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 2; i++) {
      const state = await (await f.api('overview')).json();
      expect(state.bank.builtAt).toBeNull();
      expect(state.bank.state).toBe('missing');
    }
    expect((await fetch(`${f.base}/api/bank/check`, { method: 'POST' })).status).toBe(401);
    expect(f.downloads).toHaveLength(0);
    expect(f.samples()).toBe(0);
  } finally {
    await f.close();
  }
});

test('an old cache is reported as cached until something loads it', async () => {
  const f = await fixture(true);
  try {
    expect((await (await f.api('overview')).json()).bank.state).toBe('cached');
    expect(f.downloads).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('checks compare manifests, coalesce, and install only newer usable snapshots', async () => {
  const before = '2026-10-01T00:00:00Z';
  const after = '2026-11-01T00:00:00Z';
  const f = await fixture(true, true, before);
  const check = async () => {
    const result = await f.api('bank/check', { method: 'POST' });
    expect(result.status).toBe(200);
    return result.json();
  };
  try {
    const same = await Promise.all([check(), check()]);
    expect(same.map((r) => r.update.state)).toEqual(['current', 'current']);
    expect(f.downloads.map((r) => new URL(r.url).pathname)).toEqual(['/bundle.json']);

    f.publish(after, true);
    const failed = await check();
    expect(failed.update.state).toBe('failed');
    expect(failed.builtAt).toBe(before);
    expect(Buffer.from(await f.cachedBytes())).toEqual(cacheFixture(before));

    f.publish(after);
    const updated = await check();
    expect(updated.update.state).toBe('updated');
    expect(updated.builtAt).toBe(after);
    expect(updated.state).toBe('ready');
    expect(Buffer.from(await f.cachedBytes())).toEqual(cacheFixture(after));

    f.publish(before);
    const stale = await check();
    expect(stale.update.state).toBe('failed');
    expect(stale.builtAt).toBe(after);
    expect(Buffer.from(await f.cachedBytes())).toEqual(cacheFixture(after));
    expect(f.downloads.every((req) => !req.headers.has('authorization'))).toBe(true);
    expect(f.samples()).toBe(0);
  } finally {
    await f.close();
  }
});

test('a check initializes an empty cache without sending model requests', async () => {
  const f = await fixture(false, true);
  try {
    const response = await f.api('bank/check', { method: 'POST' });
    expect(response.status).toBe(200);
    expect((await response.json()).update.state).toBe('updated');
    expect(Buffer.from(await f.cachedBytes())).toEqual(cacheFixture());
    expect(f.downloads.map((req) => new URL(req.url).pathname)).toEqual([
      '/bundle.json',
      '/bundle.json',
      '/chunks/fixture.zst',
    ]);
    expect(f.samples()).toBe(0);
  } finally {
    await f.close();
  }
});

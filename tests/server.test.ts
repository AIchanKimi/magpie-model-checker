import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server';
let dir: string, base: string, token: string, service: Awaited<ReturnType<typeof startServer>>;
const api = (path: string, init: RequestInit = {}) =>
  fetch(`${base}/api/${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...init.headers,
    },
  });
// Bun 1.4.x refuses to put a Host header it can't reach on the wire (it answers
// 502 itself), so a rebinding test has to speak HTTP to the listener directly.
const rawStatus = (host: string) =>
  new Promise<number>((resolve, reject) => {
    const socket = connect(service.port!, '127.0.0.1', () => {
      socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => resolve(Number(data.split(' ')[1])));
    socket.on('error', reject);
  });
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'magpie-fingerprint-test-'));
  await mkdir(join(dir, 'ui'));
  await writeFile(join(dir, 'ui/index.html'), '<!doctype html><head></head><body>Test</body>');
  await mkdir(join(dir, 'ui/assets'));
  await writeFile(join(dir, 'ui/assets/app.js'), 'export {};');
  await writeFile(join(dir, 'outside.txt'), 'not served');
  service = await startServer({
    port: 0,
    dataDir: dir,
    uiDir: join(dir, 'ui'),
    gateway: 'http://127.0.0.1:9',
    bankCheck: false,
  });
  base = `http://127.0.0.1:${service.port}`;
  const html = await (await fetch(base)).text();
  token = JSON.parse(html.match(/window\.__FINGERPRINT__=(.*?)<\/script>/)![1]).token;
});
afterAll(async () => {
  await service?.close();
  await rm(dir, { recursive: true, force: true });
});
test('requires bearer token and rejects cross-site origins and rebinding hosts', async () => {
  expect((await fetch(`${base}/api/overview`)).status).toBe(401);
  expect((await fetch(base, { headers: { origin: 'https://attacker.example' } })).status).toBe(403);
  expect(await rawStatus('attacker.example')).toBe(403);
  expect((await api('overview', { headers: { origin: 'null' } })).status).toBe(200);
  expect(
    (
      await fetch(`${base}/api/overview`, { method: 'OPTIONS', headers: { origin: 'null' } })
    ).headers.get('access-control-allow-headers'),
  ).toContain('Authorization');
});
test('serves the overview and refuses line actions while monitoring is off', async () => {
  const state = await (await api('overview')).json();
  expect(state.enabled).toBe(false);
  expect(state.reason).toContain('Admin Key');
  expect(state.setup).toBe('missing');
  expect(state.providers).toEqual([]);
  expect(await (await api('lines/checks?line=acme/K1/m1')).json()).toEqual({
    checks: [],
    more: false,
    total: 0,
    page: 1,
    pages: 1,
    pageSize: 20,
    newer: 0,
  });
  expect(state.config).toEqual({
    port: 0,
    gateway: 'http://127.0.0.1:9',
    apiKey: false,
    adminKey: false,
  });
  expect(state.bank.state).toBe('missing');

  expect(await (await api('policy')).json()).toEqual({
    streak: { on: true, count: 6 },
    share: { on: true, share: 0.5, coverage: 0.5 },
  });

  const snapshot = await (await api('lines')).json();
  expect(snapshot.enabled).toBe(false);
  expect(Array.isArray(snapshot.lines)).toBe(true);

  for (const [path, body] of [
    ['lines/check', { line: 'acme/K1/m1' }],
    ['lines/check', { lines: ['acme/K1/m1'] }],
    ['lines/config', { line: 'acme/K1/m1', always: true }],
    ['providers/config', { id: 'acme', archived: true }],
    ['policy', { streak: { on: false } }],
  ] as const) {
    const response = await api(path, { method: 'POST', body: JSON.stringify(body) });
    expect(response.status).toBe(409);
  }
  expect((await api('lines/check', { method: 'POST', body: '{}' })).status).toBe(400);
  expect((await api('lines/config', { method: 'POST', body: '[]' })).status).toBe(400);

  const release = await api('lines/unquarantine', {
    method: 'POST',
    body: JSON.stringify({ line: 'acme/K1/m1' }),
  });
  expect(release.status).toBe(400);
  expect((await release.json()).ok).toBe(false);
  expect((await api('jobs')).status).toBe(404);
});
test('hands the page a launcher address only when it is a page URL', async () => {
  const bootOf = async (launcher: string) => {
    const html = await (await fetch(`${base}/?launcher=${encodeURIComponent(launcher)}`)).text();
    return JSON.parse(html.match(/window\.__FINGERPRINT__=(.*?)<\/script>/)![1]);
  };
  expect((await bootOf('wails://localhost/_magpie/plugin/abc/page/index.html')).launcher).toBe(
    'wails://localhost/_magpie/plugin/abc/page/index.html',
  );
  expect((await bootOf('javascript:alert(1)')).launcher).toBe('');
  expect((await bootOf('not a url')).launcher).toBe('');
});
test('allows the native WebKit sandbox to connect only to the validated listener', async () => {
  for (const host of [`127.0.0.1:${service.port}`, `localhost:${service.port}`]) {
    const page = await fetch(base, { headers: { host } });
    const policy = page.headers.get('content-security-policy')!;
    expect(policy.split(';').map((part) => part.trim())).toContain(
      `connect-src 'self' http://${host}`,
    );
    expect(policy).not.toContain('allow-same-origin');
  }
  const preflight = await fetch(`${base}/api/overview`, {
    method: 'OPTIONS',
    headers: {
      origin: 'null',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization',
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-origin')).toBe('null');
  expect((await api('overview', { headers: { origin: 'null' } })).status).toBe(200);
  expect(
    (await fetch(base, { headers: { host: 'attacker.example' } })).headers.has(
      'content-security-policy',
    ),
  ).toBe(false);
});
test("names its own origins in every fetch directive, since a sandboxed page matches nothing to 'self' in WebKitGTK", async () => {
  const directives = (policy: string) =>
    new Map(
      policy.split(';').map((part) => {
        const [name, ...sources] = part.trim().split(/\s+/);
        return [name, sources] as const;
      }),
    );
  const proxy = 'https://magpie.example:9443';
  for (const [host, query, want] of [
    [`127.0.0.1:${service.port}`, '', [`http://127.0.0.1:${service.port}`]],
    [`localhost:${service.port}`, '', [`http://localhost:${service.port}`]],
    [
      `127.0.0.1:${service.port}`,
      `?uiOrigin=${encodeURIComponent(proxy)}`,
      [`http://127.0.0.1:${service.port}`, proxy],
    ],
  ] as const) {
    const page = await fetch(`${base}/${query}`, { headers: { host } });
    const policy = directives(page.headers.get('content-security-policy')!);
    for (const name of ['default-src', 'script-src', 'style-src', 'img-src', 'connect-src'])
      for (const source of want) expect(policy.get(name)).toContain(source);
    expect(policy.get('script-src')).not.toContain("'unsafe-inline'");
    expect(policy.get('script-src')!.some((s) => s.startsWith("'nonce-"))).toBe(true);
  }
});
test('serves the interface assets on every system, and nothing outside them', async () => {
  const asset = await fetch(`${base}/assets/app.js`);
  expect(asset.status).toBe(200);
  expect(asset.headers.get('content-type')).toBe('text/javascript');
  expect(await asset.text()).toBe('export {};');
  for (const path of [
    '/assets/missing.js',
    '/%2e%2e/outside.txt',
    '/assets/%2e%2e/%2e%2e/outside.txt',
    '/..%5coutside.txt',
  ])
    expect((await fetch(`${base}${path}`)).status).toBe(404);
});
test('names the Magpie web proxy origin in sandbox CSP without accepting policy injection', async () => {
  const proxy = 'https://magpie.example:9443';
  const page = await fetch(`${base}/?uiOrigin=${encodeURIComponent(proxy)}`);
  expect(page.headers.get('content-security-policy')).toContain(
    `connect-src 'self' http://127.0.0.1:${service.port} ${proxy}`,
  );
  for (const invalid of [
    'not-an-origin',
    'http://*',
    'https://*.example.com',
    'https://example.com; script-src *',
    'https://example.com/path',
    'https://u:p@example.com',
    'data:text/html,hello',
    'https://example.com/?x=1',
  ]) {
    expect((await fetch(`${base}/?uiOrigin=${encodeURIComponent(invalid)}`)).status).toBe(400);
  }
  expect((await api('overview', { headers: { origin: proxy } })).status).toBe(403);
});
test('bounds chunked request bodies without trusting Content-Length', async () => {
  const body = new ReadableStream({
    start(out) {
      out.enqueue(new TextEncoder().encode('x'.repeat(20000)));
      out.close();
    },
  });
  const response = await api('lines/check', { method: 'POST', body });
  expect(response.status).toBe(413);
});

test('a second service cannot take the port of the running one', async () => {
  await expect(
    startServer({ port: service.port, dataDir: dir, uiDir: join(dir, 'ui'), bankCheck: false }),
  ).rejects.toThrow();
});

test('one key with the management API on also sends the probes', async () => {
  const { options } = await import('../src/config');
  expect(options({ adminKey: 'admin' }).apiKey).toBe('admin');
  expect(options({ adminKey: 'admin', apiKey: 'probe' }).apiKey).toBe('probe');
});

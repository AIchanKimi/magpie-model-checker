import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, mkdir, rename, unlink, access } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, extname } from 'node:path';
import { DEFAULT_DATA_URLS, loadDetector, type Detector } from 'lmfpd-sdk';
import { options, type Options } from './config';
import { boundedText, BodyTooLargeError } from './http';
import {
  BANK_CHECK_INTERVAL_MS,
  BANK_RETRY_INTERVAL_MS,
  probeReferenceSource,
  readBankManifest,
  verifyBankDownload,
  type RemoteBank,
} from './reference-bank';
import { handoverProof, serviceIdentity, VERSION } from './service-identity';
import { LineMonitor } from './monitor';
import {
  packPageState,
  type BankUpdate,
  type OverviewScope,
  type PageState,
} from './monitor-types';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(data, { status, headers });
const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const uuid = () => crypto.randomUUID();
const BANK_TICK_MS = 15 * 60 * 1000;

/** The Magpie page that launched this one, so a saved setting can go back
 * through it: loading it starts the plugin host again with the new options. */
function launcherUrl(value: string | null) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'wails:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

async function bodyOf<T>(req: Request): Promise<T> {
  const value = JSON.parse(await boundedText(req, 16384)) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Body must be a JSON object');
  return value as T;
}

const lineOf = (body: { line?: unknown }) =>
  typeof body.line === 'string' ? body.line.trim() : '';

export interface ServerHooks {
  /** A newer host of this plugin asked for the port; without it the service
   * just closes. */
  onHandover?: () => void;
}

export async function startServer(input: Options = {}, hooks: ServerHooks = {}) {
  const opt = options(input);
  const redact = (message: unknown) => {
    let text = errorText(message);
    for (const secret of [opt.apiKey, opt.adminKey])
      if (secret) text = text.replaceAll(secret, '[redacted]');
    return text.slice(0, 500);
  };
  const monitor = new LineMonitor(
    {
      gateway: opt.gateway,
      apiKey: opt.apiKey,
      adminKey: opt.adminKey,
      dataDir: opt.dataDir,
      usagePath: opt.usagePath,
      notify: opt.notify ? undefined : async () => false,
    },
    {
      detector: async () => await ensureDetector('cached'),
    },
  );
  const token = randomBytes(32).toString('hex');
  const cachePath = join(opt.dataDir, 'reference.bin');
  const localSource = opt.bankSource && !/^https?:\/\//i.test(opt.bankSource);
  const sources =
    opt.bankSource && !localSource ? [opt.bankSource.replace(/\/+$/, '') + '/'] : DEFAULT_DATA_URLS;
  let detector: Detector | undefined,
    bankError = '',
    loading: Promise<Detector | undefined> | undefined;
  let bankCheck: Promise<void> | undefined,
    nextBankCheckAt = 0,
    bankUpdate: BankUpdate = { state: 'idle' };
  let closed = false;
  let modelCount: number | undefined;
  let bankTimer: ReturnType<typeof setInterval> | undefined;

  async function ensureDetector(mode: 'cached' | 'load' | 'refresh' = 'load', remote?: RemoteBank) {
    if (detector && mode !== 'refresh') return detector;
    if (loading) {
      if (mode !== 'refresh') return loading;
      await loading;
      return ensureDetector(mode, remote);
    }
    loading = (async () => {
      try {
        await mkdir(opt.dataDir, { recursive: true, mode: 0o700 });
        const cache =
          mode === 'refresh' && !localSource
            ? join(opt.dataDir, `reference-refresh-${uuid()}.bin`)
            : cachePath;
        try {
          // With no remote sources the SDK only reads and validates its cache.
          const source = localSource
            ? opt.bankSource
            : mode === 'cached'
              ? []
              : remote?.source || sources;
          const next = await loadDetector({ source, cache, ttl: Infinity });
          if (remote) await verifyBankDownload(cache, remote, next.builtAt);
          const manifest = localSource
            ? undefined
            : await readBankManifest(cache).catch(() => undefined);
          if (closed) throw new Error('Plugin service stopped');
          if (cache !== cachePath) await rename(cache, cachePath);
          detector = next;
          modelCount = manifest?.modelCount;
        } finally {
          if (cache !== cachePath) await unlink(cache).catch(() => {});
        }
        bankError = '';
        return detector;
      } catch (e) {
        if (mode !== 'cached') bankError = redact(e);
        return undefined;
      } finally {
        loading = undefined;
      }
    })();
    return loading;
  }

  async function refreshBank(): Promise<'current' | 'updated'> {
    await ensureDetector('cached');
    const cached = detector && (await readBankManifest(cachePath).catch(() => undefined));
    const failures: string[] = [];
    for (const source of sources) {
      try {
        if (closed) throw new Error('Plugin service stopped');
        const remote = await probeReferenceSource(source);
        if (closed) throw new Error('Plugin service stopped');
        if (remote.version === cached?.version) return 'current';
        if (detector && Date.parse(remote.builtAt) < Date.parse(detector.builtAt))
          throw new Error('Source has an older reference snapshot');
        if (await ensureDetector('refresh', remote)) return 'updated';
        throw new Error(bankError || 'Reference data update failed');
      } catch (error) {
        failures.push(`${source} (${errorText(error)})`);
      }
    }
    throw new Error(`Could not update reference data from ${failures.join(', ')}`);
  }

  /** Daily on its own, or now when the page asks; a new snapshot reaches the monitor at once. */
  async function checkBankUpdate(force = false) {
    if (bankCheck) return bankCheck;
    if (!force && Date.now() < nextBankCheckAt) return;
    bankCheck = (async () => {
      try {
        if (localSource) {
          if (!(await ensureDetector(force ? 'refresh' : 'load')))
            throw new Error(bankError || 'Reference data is unavailable');
          bankUpdate = { state: 'local' };
        } else bankUpdate = { state: await refreshBank() };
        bankError = '';
        nextBankCheckAt = Date.now() + BANK_CHECK_INTERVAL_MS;
      } catch (error) {
        bankError = '';
        bankUpdate = { state: 'failed', error: redact(error) };
        nextBankCheckAt = Date.now() + BANK_RETRY_INTERVAL_MS;
      }
      if (!closed && detector) await monitor.reloadBank();
    })().finally(() => {
      bankCheck = undefined;
    });
    return bankCheck;
  }

  async function bankState(): Promise<PageState['bank']> {
    let state: 'missing' | 'cached' | 'ready' = 'ready';
    if (!detector) {
      const file = localSource ? join(opt.bankSource!, 'unified_bank.json') : cachePath;
      state = (await access(file).then(
        () => true,
        () => false,
      ))
        ? 'cached'
        : 'missing';
    }
    return {
      state,
      builtAt: detector?.builtAt || null,
      modelCount: detector ? (modelCount ?? null) : null,
      update: bankUpdate,
      checking: Boolean(bankCheck),
      ...(bankError ? { error: bankError } : {}),
    };
  }

  async function pageState(scope: OverviewScope = 'all'): Promise<PageState> {
    return {
      version: VERSION,
      ...(await monitor.overview(scope)),
      bank: await bankState(),
      config: {
        port: opt.port,
        gateway: opt.gateway,
        apiKey: Boolean(opt.apiKey),
        adminKey: Boolean(opt.adminKey),
      },
    };
  }

  const uiDir =
    opt.uiDir || resolve(import.meta.dir, import.meta.dir.endsWith('/src') ? '../dist/ui' : 'ui');
  let initialized = Promise.resolve();
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: '127.0.0.1',
    port: opt.port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const own = `127.0.0.1:${server.port}`;
      const host = req.headers.get('host');
      if (host !== own && host !== `localhost:${server.port}`)
        return new Response('Invalid host', { status: 403 });
      const origin = req.headers.get('origin');
      if (
        origin &&
        origin !== 'null' &&
        origin !== `http://${own}` &&
        origin !== `http://localhost:${server.port}`
      )
        return new Response('Invalid origin', { status: 403 });
      const cors: Record<string, string> = {
        'access-control-allow-origin': origin || '*',
        'access-control-allow-headers': 'Authorization, Content-Type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        vary: 'Origin',
        'cache-control': 'no-store',
      };
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (url.pathname === '/_fingerprint/health' && req.method === 'GET')
        return json(serviceIdentity(opt), 200, cors);
      if (url.pathname === '/_fingerprint/handover' && req.method === 'POST') {
        if (origin || !equal(req.headers.get('x-handover') || '', handoverProof(opt)))
          return json({ error: 'Forbidden' }, 403, cors);
        // Answer first; the port is let go right after.
        setTimeout(() => {
          if (hooks.onHandover) hooks.onHandover();
          else void handle.close();
        }, 0);
        return json({ ok: true }, 202, cors);
      }
      await initialized;
      const api = url.pathname.startsWith('/api/');
      if (api && !equal(req.headers.get('authorization')?.replace(/^Bearer /, '') || '', token))
        return json({ error: 'Unauthorized' }, 401, cors);
      try {
        if (api) {
          const path = url.pathname;
          let response: Response;
          if (path === '/api/overview' && req.method === 'GET') {
            const asked = url.searchParams.get('scope');
            const scope: OverviewScope =
              asked === 'main' || asked === 'archive' || asked === 'none' ? asked : 'all';
            response = json(packPageState(await pageState(scope)));
          } else if (path === '/api/lines' && req.method === 'GET')
            response = json(monitor.snapshot());
          else if (path === '/api/bank/check' && req.method === 'POST') {
            await checkBankUpdate(true);
            response = json(await bankState());
          } else if (path === '/api/lines/check' && req.method === 'POST') {
            const body = await bodyOf<{ line?: unknown; lines?: unknown }>(req);
            const lines = Array.isArray(body.lines)
              ? body.lines.filter((item): item is string => typeof item === 'string')
              : [lineOf(body)].filter(Boolean);
            if (!lines.length) return json({ error: 'line is required' }, 400, cors);
            if (!monitor.enabled)
              return json({ error: monitor.reason || 'Monitoring is off.' }, 409, cors);
            response = json(monitor.request(lines.slice(0, 200)));
          } else if (path === '/api/lines/config' && req.method === 'POST') {
            const body = await bodyOf<{
              line?: unknown;
              expected?: unknown;
              always?: unknown;
              enforce?: unknown;
              archived?: unknown;
            }>(req);
            const line = lineOf(body);
            if (!line) return json({ error: 'line is required' }, 400, cors);
            if (!monitor.enabled)
              return json({ error: monitor.reason || 'Monitoring is off.' }, 409, cors);
            const patch: {
              expected?: string[] | string | null;
              always?: boolean;
              enforce?: boolean;
              archived?: boolean;
            } = {};
            if (body.expected === null || typeof body.expected === 'string')
              patch.expected = body.expected;
            else if (
              Array.isArray(body.expected) &&
              body.expected.every((item) => typeof item === 'string')
            )
              patch.expected = body.expected.slice(0, 20) as string[];
            if (typeof body.always === 'boolean') patch.always = body.always;
            if (typeof body.enforce === 'boolean') patch.enforce = body.enforce;
            if (typeof body.archived === 'boolean') patch.archived = body.archived;
            response = json(await monitor.configure(line, patch));
          } else if (path === '/api/providers/config' && req.method === 'POST') {
            const body = await bodyOf<{
              id?: unknown;
              mode?: unknown;
              archived?: unknown;
              all?: unknown;
            }>(req);
            if (typeof body.id !== 'string' || !body.id)
              return json({ error: 'id is required' }, 400, cors);
            if (!monitor.enabled)
              return json({ error: monitor.reason || 'Monitoring is off.' }, 409, cors);
            if (
              body.mode !== undefined &&
              body.mode !== 'inherit' &&
              body.mode !== 'full' &&
              body.mode !== 'passive' &&
              body.mode !== 'archived'
            )
              return json({ error: 'Invalid monitoring mode' }, 400, cors);
            response = json(
              await monitor.configureProvider(body.id, {
                mode: body.mode,
                archived: typeof body.archived === 'boolean' ? body.archived : undefined,
                all: body.all === true,
              }),
            );
          } else if (path === '/api/lines/checks' && req.method === 'GET') {
            const limit = Number(url.searchParams.get('limit') || 20);
            const page = Number(url.searchParams.get('page') || 1);
            response = json(
              await monitor.namedChecks({
                line: url.searchParams.get('line') || undefined,
                before: url.searchParams.get('before') || undefined,
                until: url.searchParams.get('until') || undefined,
                page: Number.isFinite(page) ? page : 1,
                limit: Number.isFinite(limit) ? limit : 20,
              }),
            );
          } else if (path === '/api/lines/unquarantine' && req.method === 'POST') {
            const line = lineOf(await bodyOf<{ line?: unknown }>(req));
            if (!line) return json({ error: 'line is required' }, 400, cors);
            const result = await monitor.release(line);
            response = json(result, result.ok ? 200 : 400);
          } else if (path === '/api/policy' && req.method === 'GET') {
            response = json(monitor.policy());
          } else if (path === '/api/policy' && req.method === 'POST') {
            if (!monitor.enabled)
              return json({ error: monitor.reason || 'Monitoring is off.' }, 409, cors);
            response = json(await monitor.setPolicy(await bodyOf<unknown>(req)));
          } else return json({ error: 'Not found' }, 404, cors);
          for (const [k, v] of Object.entries(cors)) response.headers.set(k, v);
          return response;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return new Response('Method not allowed', { status: 405 });
        if (url.pathname === '/' || url.pathname === '/index.html') {
          const uiOrigin = url.searchParams.get('uiOrigin');
          if (uiOrigin) {
            const parsed = new URL(uiOrigin);
            if (
              !['http:', 'https:'].includes(parsed.protocol) ||
              parsed.hostname.includes('*') ||
              parsed.origin !== uiOrigin
            )
              throw new Error('Invalid UI origin.');
          }
          // This document's own origins, named: in magpie's frame the
          // document is sandboxed to an opaque origin, and WebKitGTK
          // (magpie's Linux window) then matches nothing to 'self', so
          // a policy of 'self' alone loads no script, style or image
          // there and the page stays blank.
          const ownSources = [...new Set([`http://${host}`, ...(uiOrigin ? [uiOrigin] : [])])].join(
            ' ',
          );
          let html = await readFile(join(uiDir, 'index.html'), 'utf8').catch(
            () =>
              '<!doctype html><title>Build required</title><p>Run bun run build to create the Model Checker interface.</p>',
          );
          const boot = JSON.stringify({
            token,
            initialProvider: url.searchParams.get('provider') || '',
            theme: url.searchParams.get('theme') || '',
            lang: url.searchParams.get('lang') || '',
            launcher: launcherUrl(url.searchParams.get('launcher')),
          }).replaceAll('<', '\\u003c');
          const nonce = randomBytes(16).toString('base64');
          html = html.replace(
            '</head>',
            `<script nonce="${nonce}">window.__FINGERPRINT__=${boot}</script></head>`,
          );
          return new Response(html, {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
              'x-content-type-options': 'nosniff',
              // Opaque sandbox origins cannot reliably match 'self'. The
              // launcher supplies the HTTP(S) origin of Magpie's proxy;
              // it affects this document's CSP only, never API admission.
              'content-security-policy': `default-src 'self' ${ownSources}; connect-src 'self' ${ownSources}; script-src 'self' ${ownSources} 'nonce-${nonce}'; style-src 'self' ${ownSources} 'unsafe-inline'; img-src 'self' ${ownSources} data:; object-src 'none'; base-uri 'none'; form-action 'none'`,
            },
          });
        }
        const decoded = decodeURIComponent(url.pathname);
        const file = resolve(uiDir, `.${decoded}`);
        // inside uiDir by the system's own separator: on Windows resolve
        // gives back slashes, and a check for "/" refused every asset
        const inside = relative(resolve(uiDir), file);
        if (!inside || inside.startsWith('..') || isAbsolute(inside) || decoded.includes('..'))
          return new Response('Not found', { status: 404 });
        const asset = Bun.file(file);
        if (!(await asset.exists())) return new Response('Not found', { status: 404 });
        const mime: Record<string, string> = {
          '.js': 'text/javascript',
          '.css': 'text/css',
          '.svg': 'image/svg+xml',
          '.png': 'image/png',
          '.woff2': 'font/woff2',
        };
        return new Response(asset, {
          headers: {
            'content-type': mime[extname(file)] || 'application/octet-stream',
            'access-control-allow-origin': '*',
            'x-content-type-options': 'nosniff',
          },
        });
      } catch (e) {
        return json({ error: redact(e) }, e instanceof BodyTooLargeError ? 413 : 400, cors);
      }
    },
  });
  initialized = (async () => {
    await monitor.init();
    monitor.start();
  })();
  try {
    await initialized;
  } catch (error) {
    server.stop(true);
    throw error;
  }
  if (opt.bankCheck) {
    void checkBankUpdate();
    bankTimer = setInterval(() => void checkBankUpdate(), BANK_TICK_MS);
    bankTimer.unref?.();
  }
  const handle = {
    port: server.port,
    async close() {
      if (closed) return;
      closed = true;
      if (bankTimer) clearInterval(bankTimer);
      await bankCheck?.catch(() => {});
      await monitor.stop();
      server.stop(true);
    },
  };
  return handle;
}

import { options, type Options } from './config';
import { boundedText } from './http';
import { startServer } from './server';
import { handoverProof, serviceIdentity } from './service-identity';

export function serviceBindError(error: unknown, port: number) {
  const cause = error as NodeJS.ErrnoException;
  if (cause.code === 'EADDRINUSE')
    return new Error(
      `Cannot bind Model Checker service to port ${port}: the port is already in use by another application. Quit it (\`lsof -nP -iTCP:${port} -sTCP:LISTEN\` shows which), then turn the plugin off and on. / 端口 ${port} 被其他程序占用：关掉它（\`lsof -nP -iTCP:${port} -sTCP:LISTEN\` 可查是谁）后，把插件关掉再打开。`,
    );
  if (cause.code === 'EACCES' || cause.code === 'EPERM')
    return new Error(
      `Cannot bind Model Checker service to port ${port}: the operating system denied access. On Windows, this port may be reserved or excluded; choose another available page service port and check \`netsh interface ipv4 show excludedportrange protocol=tcp\`.`,
    );
  return error instanceof Error ? error : new Error(String(error));
}

/** Who answers on the port: nobody, this plugin with the same settings, this
 * plugin with other settings or another version (a host Magpie is retiring),
 * or something else. */
type Peer = 'none' | 'same' | 'stale' | 'foreign';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Hosts with identical settings share one listener. An attached host takes over
 * when its owner exits; no detached daemon survives the Magpie hosts. When the
 * options change Magpie starts a new host while the old one retires; the new
 * one asks the old service to step down and takes the port. */
export async function startManagedService(input: Options = {}, pollMs = 1000, handoverMs = 15_000) {
  const opt = options(input);
  const identity = serviceIdentity(opt);
  let owned: Awaited<ReturnType<typeof startServer>> | undefined;
  let closed = false;
  let checking: Promise<void> | undefined;
  let lastError = '';
  let timer: ReturnType<typeof setInterval> | undefined;
  const base = `http://127.0.0.1:${opt.port}`;
  const probe = async (): Promise<Peer> => {
    if (!opt.port) return 'none';
    let response: Response;
    try {
      response = await fetch(`${base}/_fingerprint/health`, {
        signal: AbortSignal.timeout(1000),
        redirect: 'error',
      });
    } catch {
      return 'none';
    }
    try {
      const peer = JSON.parse(await boundedText(response, 4096));
      if (response.ok && peer.app === identity.app)
        return peer.protocol === identity.protocol && peer.configuration === identity.configuration
          ? 'same'
          : 'stale';
    } catch {
      /* An occupied port is never assumed to be our service. */
    }
    return 'foreign';
  };
  const askHandover = async () => {
    try {
      const response = await fetch(`${base}/_fingerprint/handover`, {
        method: 'POST',
        headers: { 'x-handover': handoverProof(opt) },
        signal: AbortSignal.timeout(2000),
        redirect: 'error',
      });
      await response.body?.cancel();
      return response.status === 202;
    } catch {
      return false;
    }
  };
  const foreign = () =>
    new Error(
      `Port ${opt.port} belongs to another application, not Model Checker. Quit it (\`lsof -nP -iTCP:${opt.port} -sTCP:LISTEN\` shows which), then turn the plugin off and on. / 端口 ${opt.port} 被其他程序占用，不是本插件：关掉它（\`lsof -nP -iTCP:${opt.port} -sTCP:LISTEN\` 可查是谁）后，把插件关掉再打开。`,
    );
  const stale = () =>
    new Error(
      `Port ${opt.port} is still held by an older Model Checker service that did not step down (another data folder, or an older version). Turn the plugin off and on. / 端口 ${opt.port} 仍被旧的本插件服务占用（数据目录不同或版本较旧），没能自动交接：把插件关掉再打开。`,
    );
  const acquire = async (waitMs: number) => {
    const deadline = Date.now() + waitMs;
    let asked = false;
    for (;;) {
      if (closed || owned) return;
      const peer = await probe();
      if (peer === 'same') return;
      if (peer === 'foreign') throw foreign();
      if (peer === 'none') {
        try {
          owned = await startServer(opt, { onHandover: () => void stop() });
          if (closed) {
            await owned.close();
            owned = undefined;
          }
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code || '';
          if (['EACCES', 'EPERM'].includes(code)) throw serviceBindError(error, opt.port);
          if (code !== 'EADDRINUSE') throw error;
          // Another host may have won between discovery and bind, or the
          // old service is still letting go.
          if (Date.now() >= deadline) {
            const again = await probe();
            if (again === 'same') return;
            if (again === 'stale') throw stale();
            throw serviceBindError(error, opt.port);
          }
        }
      } else if (!asked) asked = await askHandover();
      if (Date.now() >= deadline) throw stale();
      await sleep(Math.min(250, Math.max(20, pollMs)));
    }
  };
  const reconcile = (waitMs: number) =>
    (checking ??= acquire(waitMs).finally(() => {
      checking = undefined;
    }));
  /** Stepping down for a newer host is for good: this host is retiring. */
  const stop = async () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    await checking?.catch(() => {});
    await owned?.close();
    owned = undefined;
  };
  await reconcile(handoverMs);
  timer = setInterval(() => {
    void reconcile(0)
      .then(() => {
        lastError = '';
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== lastError) console.warn(`Model Checker service recovery: ${message}`);
        lastError = message;
      });
  }, pollMs);
  timer.unref();
  return {
    get port() {
      return owned?.port ?? opt.port;
    },
    get role() {
      return owned ? ('owner' as const) : ('attached' as const);
    },
    close: stop,
  };
}

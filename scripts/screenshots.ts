/**
 * README screenshots from the plugin service running on this computer, its
 * data anonymized on the way to the page: providers other than well-known
 * vendors become "Relay A", "Relay B", …; emails and masked keys are
 * replaced. Needs Google Chrome. Writes
 * docs/screenshots/{zh,en}/{providers,history,fingerprints}.png.
 *
 *   bun scripts/screenshots.ts [port]
 */
const port = Number(process.argv[2] || 47388);
const base = `http://127.0.0.1:${port}`;
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const debug = 9351;
const keep = new Set([
  'anthropic',
  'claude',
  'codex',
  'deepseek',
  'gemini',
  'google',
  'moonshot',
  'openai',
  'openrouter',
]);

const overview = await (
  await fetch(`${base}/api/overview?scope=main`, { headers: await auth() })
).json();
const swaps: [RegExp, string][] = [];
const back: [RegExp, string][] = [];
let next = 0;
for (const provider of overview.providers as { id: string; name: string }[]) {
  if (keep.has(provider.id.toLowerCase())) continue;
  const letter = String.fromCharCode(65 + next++);
  const slug = `relay-${letter.toLowerCase()}`;
  if (provider.name.toLowerCase() !== provider.id.toLowerCase())
    swaps.push([new RegExp(escape(provider.name), 'g'), `Relay ${letter}`]);
  swaps.push([new RegExp(`"name":"${escape(provider.id)}"`, 'gi'), `"name":"Relay ${letter}"`]);
  swaps.push([new RegExp(escape(provider.id), 'gi'), slug]);
  back.push([new RegExp(slug, 'g'), provider.id]);
}
swaps.push([/[\w.+-]+@[\w-]+\.[\w.]+/g, 'user@example.com']);
swaps.push([/sk-[^"\s…]{0,8}…[^"\s]{2,8}/g, 'sk-…demo']);

function escape(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function anonymize(text: string) {
  return swaps.reduce((out, [from, to]) => out.replace(from, to), text);
}
function original(url: string) {
  return back.reduce((out, [from, to]) => out.replace(from, to), url);
}
async function auth() {
  const page = await (await fetch(`${base}/`)).text();
  const token = /"token":"([a-f0-9]+)"/.exec(page)?.[1];
  if (!token) throw new Error(`No plugin service on ${base}`);
  return { authorization: `Bearer ${token}` };
}

const proc = Bun.spawn(
  [
    chrome,
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    `--remote-debugging-port=${debug}`,
    `--user-data-dir=/tmp/mc-screenshots-${process.pid}`,
    'about:blank',
  ],
  { stderr: 'ignore' },
);
await Bun.sleep(1500);
const tabs = await (await fetch(`http://127.0.0.1:${debug}/json`)).json();
const ws = new WebSocket(
  tabs.find((tab: { type: string }) => tab.type === 'page').webSocketDebuggerUrl,
);
await new Promise((resolve) => (ws.onopen = resolve));
let id = 0;
const waits = new Map<number, (value: any) => void>();
const send = (method: string, params: object = {}) =>
  new Promise<any>((resolve) => {
    const call = ++id;
    waits.set(call, resolve);
    ws.send(JSON.stringify({ id: call, method, params }));
  });
ws.onmessage = async (event) => {
  const message = JSON.parse(String(event.data));
  if (message.method === 'Fetch.requestPaused') {
    const { requestId, request } = message.params;
    try {
      const reply = await fetch(original(request.url), {
        method: request.method,
        headers: request.headers,
        body: request.postData,
      });
      const body = anonymize(await reply.text());
      await send('Fetch.fulfillRequest', {
        requestId,
        responseCode: reply.status,
        responseHeaders: [{ name: 'content-type', value: reply.headers.get('content-type') || '' }],
        body: Buffer.from(body).toString('base64'),
      });
    } catch {
      await send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
    }
    return;
  }
  waits.get(message.id)?.(message.result);
};
const run = async (expression: string) =>
  (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result
    ?.value;
const rect = async (selector: string) =>
  JSON.parse(
    await run(
      `JSON.stringify(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`,
    ),
  );
async function shot(path: string, selector?: string, pad = 0) {
  let clip;
  if (selector) {
    const box = await rect(selector);
    clip = {
      x: Math.max(0, box.x - pad),
      y: Math.max(0, box.y - pad),
      width: box.width + pad * 2,
      height: box.height + pad * 2,
      scale: 1,
    };
  }
  const { data } = await send('Page.captureScreenshot', {
    format: 'png',
    ...(clip ? { clip, captureBeyondViewport: true } : {}),
  });
  await Bun.write(path, Buffer.from(data, 'base64'));
  console.log(path);
}
const click = (expression: string) => run(`(${expression})?.click()`);
const tab = (index: number) => click(`document.querySelectorAll('.segs button')[${index}]`);
/** The first group whose rows include a quarantine, else the first one. */
const pickGroup = `([...document.querySelectorAll('.group')].find((g) => g.querySelector('.badge.black')) || document.querySelector('.group'))`;

await send('Page.enable');
await send('Fetch.enable', { patterns: [{ urlPattern: `${base}/api/*` }] });
for (const lang of ['zh', 'en']) {
  const dir = `docs/screenshots/${lang}`;
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 960,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const url = `${base}/?lang=${lang === 'zh' ? 'zh-CN' : 'en'}&theme=light`;
  await send('Page.navigate', { url });
  await Bun.sleep(1500);
  // The page keeps the language last picked over the URL's.
  await run(`localStorage.setItem('mc-lang', ${JSON.stringify(lang === 'zh' ? 'zh-CN' : 'en')})`);
  await send('Page.navigate', { url });
  await Bun.sleep(3500);

  // By provider: a group with a quarantine open, its multi-key model open, a slot hovered.
  await tab(0);
  await Bun.sleep(1200);
  await click(`${pickGroup}.querySelector('.group-toggle')`);
  await Bun.sleep(800);
  await click(`document.querySelector('.group.open .family-toggle')`);
  await Bun.sleep(800);
  const bar = await rect('.group.open .group-uptime .uptime-bars');
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: bar.x + bar.width - 40,
    y: bar.y + bar.height / 2,
  });
  await Bun.sleep(500);
  await shot(`${dir}/providers.png`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });

  // Every check: verdict, fingerprint ranking, target.
  await tab(3);
  await Bun.sleep(1800);
  await shot(`${dir}/history.png`);

  // By target fingerprint: the largest group open.
  await tab(1);
  await Bun.sleep(1500);
  await click(
    `[...document.querySelectorAll('.group')].sort((a, b) => b.textContent.length - a.textContent.length)[0]?.querySelector('.group-toggle')`,
  );
  await Bun.sleep(1200);
  await shot(`${dir}/fingerprints.png`, '.group.open', 8);
}
ws.close();
proc.kill();

export {};

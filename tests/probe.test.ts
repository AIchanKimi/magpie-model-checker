import { afterEach, describe, expect, test } from 'bun:test';
import type { Detector } from 'lmfpd-sdk';
import { fingerprint, ProbeTransport } from '../src/probe';

type Seen = {
  authorization: string;
  session: string;
  userAgent: string;
  anthropicVersion: string;
};

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

function gateway(route = { provider: 'acme', model: 'acme/m1' }) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      seen.push({
        authorization: req.headers.get('authorization') || '',
        session: req.headers.get('x-magpie-session') || '',
        userAgent: req.headers.get('user-agent') || '',
        anthropicVersion: req.headers.get('anthropic-version') || '',
      });
      await req.body?.cancel();
      return new Response('{"ok":true}', {
        headers: {
          'content-type': 'application/json',
          'x-magpie-provider': route.provider,
          'x-magpie-model': route.model,
        },
      });
    },
  });
  cleanups.push(() => server.stop(true));
  const transport = new ProbeTransport({ url: `http://127.0.0.1:${server.port}`, key: 'gw-key' });
  cleanups.push(() => transport.stop());
  return { seen, transport };
}

describe('probe transport', () => {
  test('lets one fingerprint round send all three samples', async () => {
    const { seen, transport } = gateway();
    const endpoint = transport.open('mc-round');
    const send = () =>
      fetch(`${endpoint.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${endpoint.apiKey}` },
        body: '{}',
      });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(404);

    expect(seen.length).toBe(3);
    expect(seen[0].authorization).toBe('Bearer gw-key');
    expect(seen[0].session).toBe('mc-round');
    expect(seen[0].userAgent.startsWith('magpie/')).toBe(true);
  });

  test('an automatic round loses permission before the next sample is forwarded', async () => {
    const { seen, transport } = gateway();
    let allowed = true;
    const endpoint = transport.open('mc-policy', 3, 'acme/key', () => allowed);
    const send = () =>
      fetch(endpoint.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + endpoint.apiKey },
        body: '{}',
      });
    expect((await send()).status).toBe(200);
    allowed = false;
    expect((await send()).status).toBe(403);
    expect(seen).toHaveLength(1);
  });

  test('refuses a wrong secret and a non-POST, and caps requests', async () => {
    const { transport } = gateway();
    const endpoint = transport.open('mc-guard', 1);
    const wrong = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer not-the-secret' },
      body: '{}',
    });
    expect(wrong.status).toBe(401);
    const get = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      headers: { authorization: `Bearer ${endpoint.apiKey}` },
    });
    expect(get.status).toBe(404);
    const used = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${endpoint.apiKey}` },
      body: '{}',
    });
    expect(used.status).toBe(200);
    const again = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${endpoint.apiKey}` },
      body: '{}',
    });
    expect(again.status).toBe(404);
  });
});

function detector(samples = 3): Detector {
  return {
    builtAt: 'test',
    detect: async (config: any) => {
      const replies = await Promise.all(
        Array.from({ length: samples }, () =>
          fetch(`${config.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${config.apiKey}`,
              'anthropic-version': '2023-06-01',
            },
            body: '{}',
          }),
        ),
      );
      if (replies.some((reply) => reply.status !== 200))
        throw new Error(`probe answered ${replies.map((reply) => reply.status).join(',')}`);
      for (const reply of replies) await reply.body?.cancel();
      return {
        analysis: {
          decision: 'scored',
          prediction: 'm1',
          prediction_name: 'm1',
          family_prediction: 'f',
          family_prediction_name: 'F',
          probability: 0.62,
          results: [
            { model: 'm1', score: 0.9, probability: 0.62 },
            { model: 'm1-1017', score: 0.88, probability: 0.35 },
            { model: 'm2', score: 0.4, probability: 0.02 },
            { model: 'm3', score: 0.1, probability: 0.01 },
          ],
        },
        samples: Array.from({ length: samples }, () => ({ state: 'complete' })),
      };
    },
  } as unknown as Detector;
}

describe('fingerprint verdict', () => {
  test('a scored prediction of the claimed model passes', async () => {
    const { seen, transport } = gateway();
    const result = await fingerprint(
      detector(),
      transport,
      { provider: 'acme', model: 'm1', api: 'chat_completions' },
      AbortSignal.timeout(5000),
    );
    expect(result.ok).toBe(true);
    expect(result.decision).toBe('scored');
    expect(result.routeMismatch).toBe(false);
    expect(result.samples).toBe(3);
    expect(seen.every((item) => item.session.startsWith('mc-'))).toBe(true);
    expect(seen[0].anthropicVersion).toBe('2023-06-01');
    expect(result.expected).toEqual(['m1']);
    expect(result.probability).toBe(0.62);
    expect(result.candidates?.map((item) => item.model)).toEqual(['m1', 'm1-1017', 'm2']);
    // The runner-up is a different model: the low probability still means a retry.
    expect(result.settled).toBe(false);
  });

  test('even a matching scored prediction needs three complete samples', async () => {
    const { transport } = gateway();
    const result = await fingerprint(
      detector(2),
      transport,
      { provider: 'acme', model: 'm1', api: 'chat_completions' },
      AbortSignal.timeout(5000),
    );
    expect(result).toMatchObject({ decision: 'partial', ok: false, samples: 2 });
  });

  test('a close call between two accepted models is settled', async () => {
    const { transport } = gateway();
    const result = await fingerprint(
      detector(),
      transport,
      {
        provider: 'acme',
        model: 'm1',
        api: 'chat_completions',
        expected: ['m1', 'm1-1017'],
      },
      AbortSignal.timeout(5000),
    );
    expect(result.ok).toBe(true);
    expect(result.settled).toBe(true);
  });

  test('a tier-suffixed line is judged against the model it claims', async () => {
    const { transport } = gateway({ provider: 'acme', model: 'acme/m1-max' });
    const result = await fingerprint(
      detector(),
      transport,
      { provider: 'acme', model: 'm1-max', api: 'chat_completions', expected: ['m1'] },
      AbortSignal.timeout(5000),
    );
    expect(result.ok).toBe(true);
    const unclaimed = await fingerprint(
      detector(),
      transport,
      { provider: 'acme', model: 'm1-max', api: 'chat_completions' },
      AbortSignal.timeout(5000),
    );
    expect(unclaimed.ok).toBe(false);
    const either = await fingerprint(
      detector(),
      transport,
      { provider: 'acme', model: 'm1-max', api: 'chat_completions', expected: ['m9', 'm1'] },
      AbortSignal.timeout(5000),
    );
    expect(either.ok).toBe(true);
  });

  test('another provider answering is a route mismatch', async () => {
    const { transport } = gateway({ provider: 'other', model: 'other/m1' });
    const result = await fingerprint(
      detector(),
      transport,
      { provider: 'acme', model: 'm1', api: 'chat_completions' },
      AbortSignal.timeout(5000),
    );
    expect(result.ok).toBe(false);
    expect(result.decision).toBe('route_mismatch');
    expect(result.routeMismatch).toBe(true);
  });

  test('a single sample predicting another model stays inconclusive', async () => {
    const { transport } = gateway();
    const other = detector();
    (other as any).detect = async (config: any) => {
      await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.apiKey}` },
        body: '{}',
      });
      return {
        analysis: {
          decision: 'scored',
          prediction: 'm2',
          prediction_name: 'm2',
          family_prediction: 'f',
          family_prediction_name: 'F',
        },
        samples: [{ state: 'complete' }],
      };
    };
    const result = await fingerprint(
      other,
      transport,
      { provider: 'acme', model: 'm1', api: 'chat_completions' },
      AbortSignal.timeout(5000),
    );
    expect(result.ok).toBe(false);
    expect(result.prediction).toBe('m2');
    expect(result.decision).toBe('partial');
  });

  test('a 2xx reply without comparable content is unscorable', async () => {
    const { transport } = gateway();
    const truncated = detector();
    (truncated as any).detect = async (config: any) => {
      const reply = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.apiKey}` },
        body: '{}',
      });
      await reply.text();
      return {
        error: 'No valid samples. This round cannot be scored.',
        samples: [{ state: 'truncated', count: 140, expected_count: 153 }],
      };
    };
    const result = await fingerprint(
      truncated,
      transport,
      { provider: 'acme', model: 'm1', api: 'chat_completions' },
      AbortSignal.timeout(5000),
    );
    expect(result.decision).toBe('unscorable');
    expect(result.ok).toBe(false);
    expect(result.requests?.[0].status).toBe(200);
    expect(result.sampleStates).toEqual([{ state: 'truncated', count: 140, expected: 153 }]);
    expect(result.error).toContain('无法用于指纹判定');
  });

  test('a gateway that never answered is a transport error, not a verdict', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        await req.body?.cancel();
        return new Response('bad gateway', { status: 502 });
      },
    });
    cleanups.push(() => server.stop(true));
    const transport = new ProbeTransport({
      url: `http://127.0.0.1:${server.port}`,
      key: 'gw-key',
    });
    cleanups.push(() => transport.stop());
    const failed = detector();
    (failed as any).detect = async (config: any) => {
      const reply = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.apiKey}` },
        body: '{}',
      });
      await reply.text();
      return { error: 'probe answered 502', samples: [] };
    };
    const result = await fingerprint(
      failed,
      transport,
      { provider: 'acme', model: 'm1', api: 'chat_completions' },
      AbortSignal.timeout(5000),
    );
    expect(result.decision).toBe('error');
    expect(result.requests?.[0].status).toBe(502);
  });
});

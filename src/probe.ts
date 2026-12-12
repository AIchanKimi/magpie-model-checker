import type { Api, Detector } from '../vendor/lmfpd-sdk/index.js';
import { timingSafeEqual } from 'node:crypto';
import { sameModel } from './lines';
import { boundedText } from './http';

const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Observed = { provider?: string; model?: string };
type Ticket = {
  secret: string;
  remaining: number;
  observations: Observed[];
  session: string;
};

export interface ProbeTarget {
  provider: string;
  model: string;
  api: Api;
  /** The reference models a reply may match; the model's own id when unset or empty. */
  expected?: string[];
}

export interface ProbeResult {
  ok: boolean;
  decision: string;
  prediction: string;
  predictionName: string;
  family: string;
  routeMismatch: boolean;
  samples: number;
  durationMs: number;
  /** The reference models the verdict was judged against. */
  expected?: string[];
  /** Closed-set probability of the prediction, when the bank is calibrated. */
  probability?: number | null;
  /** The best-ranked reference models, so a near tie can be seen. */
  candidates?: Candidate[];
  error?: string;
}

export interface Candidate {
  model: string;
  score: number;
  probability: number | null;
}

const scoreable = (samples: { state: string }[]) =>
  samples.filter((sample) => sample.state === 'complete' || sample.state === 'truncated').length;

const API_PATH: Record<Api, string> = {
  responses: 'responses',
  chat_completions: 'chat/completions',
  messages: 'messages',
};

/**
 * A local, one-shot proxy for fingerprint requests. The SDK is given a secret
 * URL that only this probe knows; the proxy adds the gateway key and a session
 * marker (so the request's own usage row is not mistaken for traffic) and
 * records the provider/model Magpie says it routed to.
 */
export class ProbeTransport {
  private server: ReturnType<typeof Bun.serve> | undefined;
  private tickets = new Map<string, Ticket>();

  constructor(
    private readonly gateway: { url: string; key: string },
    private readonly host = '127.0.0.1',
  ) {}

  private ensure() {
    if (this.server) return this.server;
    this.server = Bun.serve({
      hostname: this.host,
      port: 0,
      idleTimeout: 0,
      fetch: (req) => this.handle(req),
    });
    return this.server;
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.headers.get('host') !== url.host || url.hostname !== this.host)
      return new Response('Forbidden', { status: 403 });
    const match = url.pathname.match(
      /^\/probe\/([\w-]+)\/v1\/(responses|chat\/completions|messages)$/,
    );
    const ticket = match ? this.tickets.get(match[1]) : undefined;
    if (!ticket || req.method !== 'POST' || ticket.remaining <= 0)
      return new Response('Unknown probe', { status: 404 });
    const key =
      req.headers.get('authorization')?.replace(/^Bearer /, '') ||
      req.headers.get('x-api-key') ||
      '';
    if (!equal(key, ticket.secret)) return new Response('Unauthorized', { status: 401 });
    ticket.remaining--;
    const headers = new Headers({ 'content-type': 'application/json' });
    if (this.gateway.key) headers.set('authorization', `Bearer ${this.gateway.key}`);
    headers.set('x-magpie-session', ticket.session);
    // A keyed caller is one the gateway is "shared with": Magpie strips
    // X-Magpie-Provider and X-Magpie-Model from its replies
    // (internal/gateway/routing_untold.go). Another Magpie is still told them,
    // and its User-Agent says so. Without this the route comparison silently
    // sees no headers at all.
    headers.set('user-agent', 'magpie/0.1.9999');
    for (const name of ['anthropic-version', 'anthropic-beta', 'accept']) {
      const value = req.headers.get(name);
      if (value) headers.set(name, value);
    }
    let body: string;
    try {
      body = await boundedText(req, 262144);
    } catch {
      return new Response('Probe request too large', { status: 413 });
    }
    let upstream: Response;
    try {
      upstream = await fetch(`${this.gateway.url}/v1/${match![2]}`, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        timeout: false,
      });
    } catch (error) {
      return new Response(
        JSON.stringify({
          error: {
            message: `Magpie probe failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      );
    }
    ticket.observations.push({
      provider: upstream.headers.get('x-magpie-provider') || undefined,
      model: upstream.headers.get('x-magpie-model') || undefined,
    });
    const responseHeaders = new Headers();
    const type = upstream.headers.get('content-type');
    if (type) responseHeaders.set('content-type', type);
    responseHeaders.set('cache-control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  }

  open(
    session: string,
    requests = 3,
  ): { baseUrl: string; apiKey: string; observed: () => Observed[] } {
    const server = this.ensure();
    const id = crypto.randomUUID();
    const secret =
      crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
    const ticket: Ticket = {
      secret,
      remaining: Math.max(1, requests),
      observations: [],
      session,
    };
    this.tickets.set(id, ticket);
    return {
      baseUrl: `http://${this.host}:${server.port}/probe/${id}/v1`,
      apiKey: secret,
      observed: () => ticket.observations,
    };
  }

  closeTicket(session: string) {
    for (const [id, ticket] of this.tickets)
      if (ticket.session === session) this.tickets.delete(id);
  }

  stop() {
    this.tickets.clear();
    this.server?.stop(true);
    this.server = undefined;
  }
}

export async function fingerprint(
  detector: Detector,
  transport: ProbeTransport,
  target: ProbeTarget,
  signal: AbortSignal,
): Promise<ProbeResult> {
  const started = Date.now();
  const session = `mc-${crypto.randomUUID()}`;
  const endpoint = transport.open(session);
  try {
    const result = await detector.detect(
      {
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        model: `${target.provider}/${target.model}`,
        api: target.api,
        effort: '',
        serviceTier: 'default',
        strict: false,
        count: 3,
        parallel: 3,
        stream: true,
        timeout: 90,
      },
      { signal },
    );
    const observed = endpoint.observed();
    const analysis = result.analysis;
    const durationMs = Date.now() - started;
    if (!analysis)
      return {
        ok: false,
        decision: 'error',
        prediction: '',
        predictionName: '',
        family: '',
        routeMismatch: false,
        samples: scoreable(result.samples),
        durationMs,
        error: result.error || 'The probe produced no scoreable replies.',
      };
    const line = `${target.provider}/${target.model}`;
    const routeMismatch = observed.some(
      (item) =>
        Boolean(item.provider && item.provider.toLowerCase() !== target.provider.toLowerCase()) ||
        Boolean(item.model && !sameModel(item.model, line) && !sameModel(item.model, target.model)),
    );
    const prediction = analysis.prediction || '';
    const expected = target.expected?.length ? target.expected : [target.model];
    const exact =
      analysis.decision === 'scored' && expected.some((model) => sameModel(prediction, model));
    const candidates = (analysis.results || []).slice(0, 3).map((item) => ({
      model: item.model,
      score: item.score,
      probability: item.probability ?? null,
    }));
    return {
      ok: exact && !routeMismatch,
      decision: routeMismatch ? 'route_mismatch' : analysis.decision,
      prediction,
      predictionName: analysis.prediction_name || prediction,
      family: analysis.family_prediction_name || analysis.family_prediction || '',
      routeMismatch,
      samples: scoreable(result.samples),
      durationMs,
      expected,
      probability: analysis.probability ?? null,
      candidates,
    };
  } finally {
    transport.closeTicket(session);
  }
}

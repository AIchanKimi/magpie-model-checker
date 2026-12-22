import type { Api, Detector } from 'lmfpd-sdk';
import { timingSafeEqual } from 'node:crypto';
import { sameModel } from './lines';
import { boundedText } from './http';

const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Observed = {
  status: number;
  provider?: string;
  model?: string;
  stop?: string;
  /** Reading the reply's copy for its stop reason; awaited before the verdict is read. */
  captured?: Promise<void>;
};
type Ticket = {
  secret: string;
  remaining: number;
  allowed?: () => boolean;
  observations: Observed[];
  session: string;
  /** X-Magpie-Account: the key or account every request is pinned to. */
  pin?: string;
};

export interface ProbeTarget {
  provider: string;
  model: string;
  api: Api;
  /**
   * The key or account to send through ("<provider>/<id>", Magpie's
   * X-Magpie-Account): nothing else is tried in its place, so the verdict
   * is that key's. A key turned off is still reached this way.
   */
  pin?: string;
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
  /** Every plausible answer is one of the accepted models, so which of them
   * won changes nothing: no confidence retry. */
  settled?: boolean;
  /** The best-ranked reference models, so a near tie can be seen. */
  candidates?: Candidate[];
  /** What each request the SDK sent got back, for the check's history. */
  requests?: ProbeRequest[];
  /** The state of every sample the SDK collected. */
  sampleStates?: ProbeSampleState[];
  error?: string;
}

export interface Candidate {
  model: string;
  score: number;
  probability: number | null;
}

export interface ProbeRequest {
  status: number;
  provider?: string;
  model?: string;
  /** The vendor's stop_reason / finish_reason, when the reply named one. */
  stop?: string;
}

export interface ProbeSampleState {
  state: string;
  count: number;
  expected: number;
}

const scoreable = (samples: { state: string }[]) =>
  samples.filter((sample) => sample.state === 'complete' || sample.state === 'truncated').length;

const PROBE_REPLY_MAX = 1_000_000;

/** The stop reason a reply names, read from a copy so the SDK's stream is not delayed. */
async function stopReason(response: Response): Promise<string | undefined> {
  try {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    while (size < PROBE_REPLY_MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => {});
    return /"(?:stop_reason|finish_reason)"\s*:\s*"([^"]+)"/.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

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
    if (ticket.pin) headers.set('x-magpie-account', ticket.pin);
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
    // Settings can change while the SDK prepares the samples.
    if (ticket.allowed && !ticket.allowed()) return new Response('Probe disabled', { status: 403 });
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
      ticket.observations.push({ status: 0 });
      return new Response(
        JSON.stringify({
          error: {
            message: `Magpie probe failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      );
    }
    const observation: Observed = {
      status: upstream.status,
      provider: upstream.headers.get('x-magpie-provider') || undefined,
      model: upstream.headers.get('x-magpie-model') || undefined,
    };
    ticket.observations.push(observation);
    if (upstream.status >= 200 && upstream.status < 300 && upstream.body)
      observation.captured = stopReason(upstream.clone()).then((stop) => {
        if (stop) observation.stop = stop;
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
    pin?: string,
    allowed?: () => boolean,
  ): { baseUrl: string; apiKey: string; observed: () => Observed[] } {
    const server = this.ensure();
    const id = crypto.randomUUID();
    const secret =
      crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
    const ticket: Ticket = {
      secret,
      remaining: Math.max(1, requests),
      allowed,
      observations: [],
      session,
      ...(pin ? { pin } : {}),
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
  allowed?: () => boolean,
): Promise<ProbeResult> {
  const started = Date.now();
  const session = `mc-${crypto.randomUUID()}`;
  const endpoint = transport.open(session, 3, target.pin, allowed);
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
    // The SDK has read every reply by now; give the copies a moment to finish.
    await Promise.race([
      Promise.all(observed.map((item) => item.captured)),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]).catch(() => {});
    const analysis = result.analysis;
    const durationMs = Date.now() - started;
    const requests: ProbeRequest[] = observed.map((item) => ({
      status: item.status,
      ...(item.provider ? { provider: item.provider } : {}),
      ...(item.model ? { model: item.model } : {}),
      ...(item.stop ? { stop: item.stop } : {}),
    }));
    const sampleStates: ProbeSampleState[] = (result.samples || []).map((sample) => ({
      state: sample.state,
      count: sample.count || 0,
      expected: sample.expected_count || 0,
    }));
    const line = `${target.provider}/${target.model}`;
    const routeMismatch = observed.some(
      (item) =>
        Boolean(item.provider && item.provider.toLowerCase() !== target.provider.toLowerCase()) ||
        Boolean(item.model && !sameModel(item.model, line) && !sameModel(item.model, target.model)),
    );
    // An empty or truncated response is not evidence of a different model.
    const answered =
      observed.length > 0 && observed.every((item) => item.status >= 200 && item.status < 300);
    if (!analysis)
      return {
        ok: false,
        decision: routeMismatch ? 'route_mismatch' : answered ? 'unscorable' : 'error',
        prediction: '',
        predictionName: '',
        family: '',
        routeMismatch,
        samples: scoreable(result.samples),
        durationMs,
        requests,
        sampleStates,
        error: routeMismatch
          ? 'Magpie 把探针路由到了别的 provider/模型，本次不作判定'
          : answered
            ? `${result.error || 'The probe produced no scoreable replies.'} 上游 ${observed.length} 个请求都返回 2xx，但回复无法用于指纹判定。`
            : result.error || 'The probe produced no scoreable replies.',
      };
    const prediction = analysis.prediction || '';
    const expected = target.expected?.length ? target.expected : [target.model];
    // A score from a subset (including truncated samples) is diagnostic only.
    const complete = sampleStates.length === 3 && sampleStates.every((s) => s.state === 'complete');
    const decision = analysis.decision === 'scored' && !complete ? 'partial' : analysis.decision;
    const exact = decision === 'scored' && expected.some((model) => sameModel(prediction, model));
    const candidates = (analysis.results || []).slice(0, 3).map((item) => ({
      model: item.model,
      score: item.score,
      probability: item.probability ?? null,
    }));
    // A close call between two models we accept is still a pass: the line
    // answered as one of the models it claims, and a retry could only toss a
    // coin again. Every plausible candidate has to be accepted, though.
    const plausible = candidates.filter(
      (item) => typeof item.probability === 'number' && item.probability >= 0.1,
    );
    const settled =
      plausible.length >= 2 &&
      plausible.every((item) => expected.some((model) => sameModel(item.model, model)));
    return {
      ok: exact && !routeMismatch,
      settled: exact && settled && !routeMismatch,
      decision: routeMismatch ? 'route_mismatch' : decision,
      prediction,
      predictionName: analysis.prediction_name || prediction,
      family: analysis.family_prediction_name || analysis.family_prediction || '',
      routeMismatch,
      samples: scoreable(result.samples),
      durationMs,
      expected,
      probability: analysis.probability ?? null,
      candidates,
      requests,
      sampleStates,
    };
  } finally {
    transport.closeTicket(session);
  }
}

import { swapped } from './served';
import type { UsageRow } from './usage-tail';

export { bareModel, squash } from './served';

/**
 * How one usage record is read: failed, canceled and rejected calls, Magpie's
 * own probes, the decode window speed is told by, which tries count for TTFT
 * and speed, and the cache hit rate. First taken from Magpie's internal/usage
 * (ledger.go, usage.go, probes.go, speed_rank.go) at magpie 77d425a so the
 * numbers matched its usage page; now kept here on their own and not followed
 * upstream. The tests pin the cases.
 */

const STATUS_CANCELED = 499;
const AGENT_CANCELED = 'the agent canceled the request';
const CANCELED_ERR_TYPE = 'agent_canceled';
/** speed_rank.go MinRankTokens: shorter replies are nearly all wait. */
export const MIN_RANK_TOKENS = 100;
const MIN_DECODE_MS = 100;
const MAX_DECODE_SPEED = 10000;
const HELD_SHARE = 4;
const THINK_PACE = 20;
const HELD_WINDOW_MS = 1000;

const num = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

/** probes.go IsProbe: Magpie's own tests, MCP tool calls and searches count nowhere. */
export const isMagpieProbe = (row: UsageRow) =>
  row.source === 'probe' || row.source === 'mcp' || row.source === 'search';

/** ledger.go Canceled: the agent stopped the call before it was answered. */
export const canceled = (row: UsageRow) =>
  num(row.status) === STATUS_CANCELED &&
  (row.err_type === CANCELED_ERR_TYPE || row.err === AGENT_CANCELED);

/** ledger.go Failed: an error status or message, not a cancel. */
export const failed = (row: UsageRow) =>
  (num(row.status) >= 400 || Boolean(row.err)) && !canceled(row);

/** usage.go IsRejected: refused before it reached a provider. */
export const rejected = (row: UsageRow) =>
  Boolean(row.rejected) || (!row.provider && num(row.status) >= 400);

function decodeWindow(out: number, ms: number, ttft: number) {
  const window = ms - ttft;
  if (out <= 0 || ttft <= 0 || window < MIN_DECODE_MS || out * 1000 > MAX_DECODE_SPEED * window)
    return 0;
  return window;
}

/** usage.go Decode/DecodeOf: the tokens and ms a reply's speed is told by. */
export function decode(row: UsageRow): { tokens: number; ms: number } {
  const none = { tokens: 0, ms: 0 };
  const ttft = num(row.ttft_ms);
  const ms = num(row.ms);
  const reasoning = num(row.reasoning);
  const firstText = num(row.first_text_ms);
  const flow = num(row.flow_ms);
  const think = num(row.first_reasoning_ms);
  if (row.reasoning_hidden && firstText <= 0 && think <= 0) return none;
  let out = num(row.out);
  if (ttft <= 0) return none;
  let start = ttft;
  let from = ttft;
  const answer = out - reasoning;
  if (reasoning > 0 && firstText > 0) from = firstText;
  if (reasoning > 0 && think <= 0) {
    if (firstText <= 0) return none;
    out = answer;
    start = firstText;
  } else if (reasoning > out) return none;
  else if (think > 0 && think < start) start = think;
  const window = decodeWindow(out, ms, start);
  if (!window) return none;
  const tail = ms - from;
  if (flow > 0 && flow * HELD_SHARE < tail) return none;
  if (window < HELD_WINDOW_MS && start > HELD_SHARE * window) return none;
  if (reasoning > 0 && firstText > 0 && answer * (firstText - ttft) > THINK_PACE * reasoning * tail)
    return none;
  return { tokens: out, ms: window };
}

/** A reply's output tokens a second after its first, or null when it tells none. */
export function decodeSpeed(row: UsageRow): number | null {
  const { tokens, ms } = decode(row);
  return ms > 0 ? tokens / (ms / 1000) : null;
}

/** One try as the speed ranking counts it (speed_rank.go add). */
export interface TrySample {
  /** False for rejected and canceled calls, which the ranking leaves out. */
  counted: boolean;
  failed: boolean;
  canceled: boolean;
  /** Ms to the first token, for an answered try of MIN_RANK_TOKENS or more. */
  ttft: number | null;
  /** Tokens a second, for one whose decode window holds MIN_RANK_TOKENS or more. */
  speed: number | null;
  /** Prompt tokens whose cache use the vendor counted, and those read from it. */
  prompt: number;
  cacheRead: number;
}

export function trySample(row: UsageRow): TrySample {
  const isCanceled = canceled(row);
  const out: TrySample = {
    counted: !rejected(row) && !isCanceled,
    failed: false,
    canceled: isCanceled,
    ttft: null,
    speed: null,
    prompt: 0,
    cacheRead: 0,
  };
  if (!row.cache_unknown) {
    out.prompt = num(row.in) + num(row.cache_read) + num(row.cache_write);
    out.cacheRead = num(row.cache_read);
  }
  if (!out.counted) return out;
  if (row.handed_on || failed(row)) {
    out.failed = true;
    return out;
  }
  const ttft = num(row.ttft_ms);
  if (ttft <= 0 || num(row.out) < MIN_RANK_TOKENS) return out;
  out.ttft = ttft;
  const { tokens, ms } = decode(row);
  if (ms > 0 && tokens >= MIN_RANK_TOKENS) out.speed = tokens / (ms / 1000);
  return out;
}

/**
 * Whether a reply named another model than the one asked for, by Magpie's
 * own rules (served.go Swapped). The provider's model list is asked apart
 * (listedAs), once a reply already reads as swapped.
 */
export function swapCandidate(row: UsageRow) {
  if (!row.served || !row.model) return false;
  return swapped(row.model, row.served);
}

/** The service tier the reply ran at, else the one sent or asked for; "" when none says. */
export const tierOf = (row: UsageRow) =>
  (row.tier_served || row.tier_sent || row.tier_asked || '').trim().toLowerCase();

export const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

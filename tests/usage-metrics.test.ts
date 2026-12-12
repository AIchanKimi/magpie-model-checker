import { describe, expect, test } from 'bun:test';
import {
  bareModel,
  canceled,
  decode,
  failed,
  isMagpieProbe,
  median,
  rejected,
  swapCandidate,
  trySample,
} from '../src/usage-metrics';
import type { UsageRow } from '../src/usage-tail';

const go = (r: {
  Output?: number;
  Reasoning?: number;
  Millis?: number;
  TTFT?: number;
  FirstReasoning?: number;
  FirstText?: number;
  Flow?: number;
  ReasoningHidden?: boolean;
}): UsageRow => ({
  out: r.Output,
  reasoning: r.Reasoning,
  ms: r.Millis,
  ttft_ms: r.TTFT,
  first_reasoning_ms: r.FirstReasoning,
  first_text_ms: r.FirstText,
  flow_ms: r.Flow,
  reasoning_hidden: r.ReasoningHidden,
  status: 200,
});

describe('decode window (internal/usage TestVisibleReasoningSpeed)', () => {
  const visible = {
    Output: 1500,
    Reasoning: 1400,
    Millis: 15000,
    TTFT: 1000,
    FirstReasoning: 1000,
    Flow: 12000,
  };
  const cases: [string, Parameters<typeof go>[0], number, number][] = [
    ['visible tool turn', visible, 1500, 14000],
    ['answer after reasoning', { ...visible, FirstText: 14000, Flow: 1000 }, 1500, 14000],
    [
      'reasoning before the first token',
      { ...visible, TTFT: 3000, FirstText: 14000, Flow: 1000 },
      1500,
      14000,
    ],
    ['hidden and old records', { ...visible, FirstReasoning: 0 }, 0, 0],
    ['unknown flow', { ...visible, Flow: 0 }, 1500, 14000],
    ['sealed reasoning, its start seen', { ...visible, ReasoningHidden: true }, 1500, 14000],
    ['held reasoning at quarter boundary', { ...visible, Flow: 3500 }, 1500, 14000],
    ['held reasoning just below quarter', { ...visible, Flow: 3499 }, 0, 0],
    ['held reasoning', { ...visible, Flow: 1000 }, 0, 0],
    ['invalid count', { ...visible, Reasoning: 1600 }, 0, 0],
    [
      'below decode minimum',
      { Output: 10, Reasoning: 5, Millis: 119, TTFT: 20, FirstReasoning: 20, Flow: 99 },
      0,
      0,
    ],
    [
      'at decode minimum',
      { Output: 10, Reasoning: 5, Millis: 120, TTFT: 20, FirstReasoning: 20, Flow: 100 },
      10,
      100,
    ],
    [
      'above max speed',
      { Output: 1001, Reasoning: 5, Millis: 120, TTFT: 20, FirstReasoning: 20, Flow: 100 },
      0,
      0,
    ],
    [
      'at max speed',
      { Output: 1000, Reasoning: 5, Millis: 120, TTFT: 20, FirstReasoning: 20, Flow: 100 },
      1000,
      100,
    ],
    [
      'redacted with no reasoning count',
      { Output: 120, Millis: 9000, TTFT: 1000, Flow: 7000, ReasoningHidden: true },
      0,
      0,
    ],
    [
      'late hidden think',
      { Output: 1500, Reasoning: 1400, Millis: 9000, TTFT: 8000, Flow: 900 },
      0,
      0,
    ],
    [
      'tool call without reasoning',
      { Output: 120, Millis: 9000, TTFT: 1000, Flow: 7000 },
      120,
      8000,
    ],
  ];
  for (const [name, record, tokens, ms] of cases)
    test(name, () => expect(decode(go(record))).toEqual({ tokens, ms }));
});

describe('ledger', () => {
  test('a cancel is neither failed nor counted; an error is failed', () => {
    const cancel = { status: 499, err_type: 'agent_canceled' };
    expect(canceled(cancel)).toBe(true);
    expect(failed(cancel)).toBe(false);
    expect(canceled({ status: 499, err: 'the agent canceled the request' })).toBe(true);
    // Magpie's own limit running out stays a failure (#2318).
    expect(failed({ status: 499, err: 'magpie stopped waiting' })).toBe(true);
    expect(failed({ status: 200, err: 'loop' })).toBe(true);
    expect(rejected({ status: 429 })).toBe(true);
    expect(rejected({ provider: 'acme', status: 429 })).toBe(false);
    expect(isMagpieProbe({ source: 'probe' })).toBe(true);
    expect(isMagpieProbe({ source: 'reported' })).toBe(false);
  });

  test('a try counts for TTFT at 100 output tokens and for speed over its decode window', () => {
    const answered = trySample({
      provider: 'acme',
      status: 200,
      out: 500,
      ttft_ms: 1000,
      ms: 6000,
      in: 100,
      cache_read: 900,
    });
    expect(answered).toMatchObject({ counted: true, failed: false, ttft: 1000, speed: 100 });
    expect([answered.prompt, answered.cacheRead]).toEqual([1000, 900]);
    const short = trySample({ provider: 'acme', status: 200, out: 99, ttft_ms: 1000, ms: 2000 });
    expect([short.ttft, short.speed]).toEqual([null, null]);
    const handed = trySample({ provider: 'acme', status: 200, handed_on: true, out: 500 });
    expect(handed.failed).toBe(true);
    const unknownCache = trySample({ provider: 'acme', in: 100, cache_unknown: true });
    expect(unknownCache.prompt).toBe(0);
    expect(trySample({ provider: 'acme', status: 499, err_type: 'agent_canceled' })).toMatchObject({
      counted: false,
      canceled: true,
    });
  });
});

describe('served model', () => {
  test('bare names drop maker, path, version and context', () => {
    expect(bareModel('anthropic/Claude-Opus-5-5')).toBe('claude-opus-5-5');
    expect(bareModel('deepseek-v4.1-flash-1017')).toBe('deepseek-v4.1-flash');
    expect(bareModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(bareModel('us.anthropic.claude-opus-5-5[1m]')).toBe('claude-opus-5-5');
  });

  test('a reply naming another model is a swap candidate; punctuation is not', () => {
    expect(swapCandidate({ model: 'claude-opus-5-5', served: 'claude-opus-5.5' })).toBe(false);
    expect(swapCandidate({ model: 'claude-opus-5-5', served: 'claude-sonnet-5' })).toBe(true);
    expect(swapCandidate({ model: 'auto', served: 'glm-5' })).toBe(false);
    expect(swapCandidate({ model: 'm1' })).toBe(false);
  });

  test('median', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
  });
});

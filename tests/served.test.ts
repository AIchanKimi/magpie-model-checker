import { describe, expect, test } from 'bun:test';
import { listedAs, swapped } from '../src/served';

/** Cases from magpie internal/usage/served_*_test.go at 77d425a: not a swap, then a swap. */
const SAME: [string, string][] = [
  ['gemini-4-neon', 'gemini-4-neon-medium'],
  ['gemini-4-neon', 'google/gemini-4-neon_HIGH-20261217'],
  ['claude-opus-5-5', 'claude-opus-5-5-max'],
  ['claude-opus-5-5-thinking', 'claude-opus-5.5'],
  ['claude-opus-5-5-max', 'claude-opus-5.5'],
  ['gemini-4-neon-us', 'gemini-4-neon-low'],
  ['deepseek-flash', 'deepseek-v4.1-flash-low'],
  ['deepseek-v4.1-flash', 'deepseek-flash'],
  ['deepseek-flash', 'deepseek-v4.1-flash'],
  ['DeepSeek-V4.1-Flash', 'deepseek_flash'],
  ['deepseek_v4_1_flash', 'deepseek-flash'],
  ['deepseek-v4.1-flash', 'us.deepseek.deepseek-flash'],
  ['deepseek-v4.1-flash-1017', 'deepseek-flash'],
  ['deepseek-flash', 'deepseek-v4.1-flash-1017'],
  ['top-api/deepseek-v4.1-flash', 'deepseek-flash'],
  ['cline-pass/deepseek-v4.1-flash-1017', 'vmc/deepseek-v4p1-flash-1017'],
  ['cline/cline-pass/deepseek-v4.1-flash-1017', 'vmc/deepseek-v4p1-flash-1017'],
  ['cline-pass/deepseek-v4.1-flash', 'vmc/deepseek-v4p1-flash'],
  ['cline-pass/deepseek-v4.1-flash', 'VMC/DeepSeek-V4p1-Flash'],
  ['cline-pass/glm-5.3', 'vmc/glm-5p3'],
  ['cline-pass/deepseek-v4-pro', 'vmc/deepseek-v4-pro'],
  ['cline-pass/deepseek-v4.1-flash-1017', 'vmc/cw-deepseek-v41-flash-1017-fallbacks'],
  ['cline-pass/glm-5.3-flash', 'vmc/cw-glm-53-flash-fallbacks'],
  ['cline-pass/glm-5.3', 'vmc/cw-glm-53-fallbacks'],
  ['clinepass/cline-pass/glm-5.3', 'vmc/cw-glm-53-fallbacks'],
  ['cline-pass/deepseek-v4.1-flash-1017', 'vmc/deepseek-v4p1-flash-1017-contributor-fallbacks'],
  ['cline-pass/deepseek-v4.1-flash', 'vmc/deepseek-v4p1-flash-contributor-fallbacks'],
  ['cline-pass/deepseek-v4.1-flash-1017', 'vmc/deepseek-v4p1-flash-1017-fallbacks'],
  ['cline-pass/muse-spark-1.3-contributor', 'vmc/muse-spark-1p3-contributor-fallbacks'],
  ['gemini-3.8-flash', 'gemini-3.8-flash-n'],
  ['antigravity/gemini-3.8-flash', 'gemini-3.8-flash-n'],
  ['gemini-3.8-flash-low', 'gemini-3.8-flash-n'],
  ['gemini-3.8-flash-medium', 'gemini-3.8-flash-n'],
  ['gemini-3.8-flash-high', 'gemini-3.8-flash-n'],
  ['gemini-3.8-flash', 'models/gemini-3.8-flash-n'],
  ['gemini-4-argon', 'gemini-4-argon-d'],
  ['antigravity/gemini-4-argon-high', 'gemini-4-argon-d'],
  ['grok-4.7', 'grok-4.7-build'],
  ['grok/grok-4.7', 'grok-4.7-build'],
  ['Grok-4.7', 'grok-4.7-build'],
  ['grok-4.6', 'grok-4.6-build'],
  ['grok-4.7-build-fast', 'grok-4.7-build-fast'],
  ['grok-4.7-fast', 'grok-4.7-build-fast'],
  ['grok-4.7@500k', 'grok-4.7'],
  ['grok-4.7@500k', 'grok-4.7-build'],
  ['grok-4.6@256k', 'grok-4.6'],
  ['x-ai/grok-4.7@500k', 'grok-4.7'],
  ['claude-opus-5-5@300k', 'claude-opus-5-5'],
  ['deepseek-v4.1-flash-sg', 'deepseek-v4.1-flash'],
  ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg'],
  ['workbuddy-ai/deepseek-v4.1-flash-sg', 'DeepSeek-V4.1-Flash'],
  ['glm-5.1-intl', 'glm-5.1'],
  ['qwen3.8-plus_cn', 'qwen3.8-plus'],
  ['moonshot-kimi-k3', 'kimi-k3'],
  ['relay-a/moonshot-kimi-k3', 'moonshotai/kimi-k3'],
  ['claude-deepseek-v4.1-flash', 'deepseek-v4.1-flash'],
  ['claude-deepseek-v4.1-flash', 'deepseek-v4-1-flash'],
  ['vip-glm-5.3', 'GLM-5.3'],
  ['volcengine/deepseek-v4.1-flash', 'deepseek-v4-1-flash'],
  ['deepseek-v4.1-flash', 'deepseek_v4_1_flash'],
  ['glm-4.6', 'GLM-4-6'],
  ['gpt-4.1', 'gpt-4-1-2025-04-14'],
  ['doubao-seed-1.6', 'doubao-seed-1-6-250615'],
];
const SWAP: [string, string][] = [
  ['gemini-4-neon', 'gemini-4-argon-medium'],
  ['claude-opus-5-5', 'claude-sonnet-5-5-max'],
  ['qwen3', 'qwen3-max'],
  ['deepseek-v4.1-pro', 'deepseek-flash'],
  ['deepseek-v4-flash', 'deepseek-flash'],
  ['deepseek-chat', 'deepseek-flash'],
  ['deepseek-v4.1-flash', 'deepseek-chat'],
  ['deepseek-v4.1-flash', 'deepseek-reasoner'],
  ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-thinking'],
  ['gpt-5', 'deepseek-flash'],
  ['cline-pass/deepseek-v4-pro', 'vmc/deepseek-v4p1-flash'],
  ['cline-pass/deepseek-v4.1-flash', 'vmc/deepseek-v4p1-pro'],
  ['cline-pass/deepseek-v4.1-flash', 'vmc/deepseek-v4p2-flash'],
  ['cline-pass/glm-5.3', 'vmc/glm-5p3-flash'],
  ['deepseek/deepseek-v4.1-flash', 'vmc/deepseek-v4p1-flash'],
  ['cline-pass/deepseek-v4.1-flash', 'other/deepseek-v4p1-flash'],
  ['cline-pass/deepseek-v4.1-flash-1017', 'vmc/deepseek-v4p1-flash-1017-contributor'],
  ['cline-pass/glm-5.3', 'vmc/cw-glm-53-flash-fallbacks'],
  ['cline-pass/glm-5.3-flash', 'vmc/cw-glm-53-fallbacks'],
  ['cline-pass/glm-5', 'vmc/cw-glm-53-fallbacks'],
  ['cline-pass/deepseek-v4-pro', 'vmc/cw-deepseek-v41-flash-1017-fallbacks'],
  ['cline-pass/deepseek-v4.1-flash-1017', 'vmc/cw-deepseek-v41-pro-fallbacks'],
  ['cline-pass/glm-5.3', 'vmc/cw-glm-53-other'],
  ['zai/glm-5.3', 'vmc/cw-glm-53-fallbacks'],
  ['cline-pass/glm-5.3', 'other/cw-glm-53-fallbacks'],
  ['gpt-5', 'gpt-5-mini'],
  ['openai/gpt-5', 'gpt-5-mini-2025-08-07'],
  ['gpt-5', 'gpt-5-n'],
  ['claude-sonnet-4-5', 'claude-sonnet-4-5-n'],
  ['gemini-3.8-flash', 'gemini-3.8-flash-lite'],
  ['gemini-3.8-flash', 'gemini-3.8-flash-lite-n'],
  ['gemini-3.8-flash', 'gemini-3.7-flash-n'],
  ['gemini-3.8-flash', 'gemini-3.8-flash-nano'],
  ['gemini-3.8-flash-high', 'gemini-3.8-flash-low'],
  ['gpt-5', 'gpt-5-d'],
  ['gemini-4-argon', 'gemini-3.8-flash-d'],
  ['gemini-4-argon', 'gemini-4-argon-dx'],
  ['grok-4.7', 'grok-4.7-build-fast'],
  ['grok-4.7-build-fast', 'grok-4.7-build'],
  ['grok-4.7-fast', 'grok-4.7-build'],
  ['grok-4.7', 'grok-4.6-build'],
  ['grok-4.7', 'grok-4.7-mini'],
  ['grok-4.7', 'grok-4.7-builder'],
  ['gpt-5', 'gpt-5-build'],
  ['claude-sonnet-4-5', 'claude-sonnet-4-5-build'],
  ['grok-4.7@500k', 'grok-4.6'],
  ['grok-4.7@500k', 'grok-4.7-mini'],
  ['grok-4.7@500k', 'grok-4.7-build-fast'],
  ['grok-4.7@500k', 'grok-4.6-build'],
  ['deepseek-v4.1-flash-sg', 'deepseek-v4.1-pro'],
  ['deepseek-v4.1-pro-sg', 'deepseek-v4.1-flash'],
  ['deepseek-v4.1-flash-sg', 'deepseek-chat'],
  ['deepseek-v4.1-flash-sg', 'deepseek-v4.1-flash-thinking'],
  ['gpt-5-sg', 'gpt-5-mini'],
  ['sg', 'us'],
  ['moonshot-kimi-k3', 'kimi-k2'],
  ['claude-deepseek-v4.1-flash', 'deepseek-v4-flash'],
  ['deepseek-v4.1-flash', 'flash'],
  ['gpt-5-mini', 'mini'],
  ['kimi-k3', 'moonshot-kimi-k3'],
  ['deepseek-v4.1-flash', 'deepseek-v4-flash'],
  ['deepseek-v4.1-flash', 'deepseek-v4.1-pro'],
  ['glm-4.6', 'glm-4.5'],
  ['claude-opus-5-5', 'claude-sonnet-5-5'],
];

describe('served.go Swapped', () => {
  test.each(SAME)('%s answered as %s is the same model', (sent, served) => {
    expect(swapped(sent, served)).toBe(false);
  });
  test.each(SWAP)('%s answered as %s is another model', (sent, served) => {
    expect(swapped(sent, served)).toBe(true);
  });
  test('the swap koozhan logged on 11-16', () => {
    expect(swapped('gpt-6.1-sol', 'gpt-5.6-luna')).toBe(true);
    expect(swapped('claude-opus-5-5-max', 'claude-opus-5-5-max')).toBe(false);
    expect(swapped('group/opus', 'claude-opus-5-5')).toBe(false);
  });
});

describe('served.go ListedAs', () => {
  test('the name the provider lists the model under', () => {
    const names = { qfmodel: 'Qwen3.8-Flash', 'deepseek-flash': 'DeepSeek-V4.1-Flash' };
    expect(listedAs(names, 'qfmodel', 'qwen3.8-flash')).toBe(true);
    expect(listedAs(names, 'deepseek-flash', 'deepseek-v4.1-flash')).toBe(true);
    expect(listedAs(names, 'qfmodel', 'qwen3.8-plus')).toBe(false);
    expect(listedAs({ m1: 'm1' }, 'm1', 'm1')).toBe(false);
    expect(listedAs(undefined, 'm1', 'm1')).toBe(false);
  });
});

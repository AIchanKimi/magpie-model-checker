import { describe, expect, test } from 'bun:test';
import {
  claimedModel,
  groupIndex,
  groupIsDead,
  groupMembers,
  groupsUsing,
  lineKey,
  normalizeModel,
  planQuarantine,
  refOf,
  sameModel,
  splitLine,
} from '../src/lines';
import type { AdminGroup, AdminProvider } from '../src/magpie-admin';

const provider = (patch: Partial<AdminProvider> = {}): AdminProvider => ({
  id: 'acme',
  models: [{ id: 'm1' }, { id: 'm2' }],
  keyList: [{ id: 'KEY1' }],
  ...patch,
});

describe('line identity', () => {
  test('normalizes punctuation vendors use for the same model', () => {
    expect(normalizeModel(' claude-opus-5.5 ')).toBe('claude-opus-5-5');
    expect(normalizeModel('GPT_5__mini')).toBe('gpt-5-mini');
    expect(sameModel('claude-opus-5.5', 'claude-opus-5-5')).toBe(true);
    expect(sameModel('claude-opus-5-5', 'claude-sonnet-5-5')).toBe(false);
    expect(lineKey('acme', 'K1', 'm1')).toBe('acme/K1/m1');
    expect(refOf({ providerKeyId: ' K1 ', providerAccount: 'A@x' })).toBe('K1');
    expect(refOf({ providerAccount: 'Bob@X.com' })).toBe('bob@x.com');
    expect(refOf({})).toBe('');
  });

  test('resolves the model a relay id claims, and nothing looser', () => {
    const bank = new Set(['claude-opus-5-5', 'claude-haiku-4-5', 'deepseek-v4-1-flash']);
    expect(claimedModel('claude-opus-5.5', bank)).toBe('claude-opus-5-5');
    expect(claimedModel('claude-opus-5-5-max', bank)).toBe('claude-opus-5-5');
    expect(claimedModel('claude-opus-5-5-thinking-high', bank)).toBe('claude-opus-5-5');
    expect(claimedModel('claude-haiku-4-5-20251001', bank)).toBe('claude-haiku-4-5');
    expect(claimedModel('deepseek-v4.1-flash-1017', bank)).toBeNull();
    expect(claimedModel('claude-opus-5-5-pro', bank)).toBeNull();
    expect(claimedModel('gpt-6.2-sol-max', bank)).toBeNull();
  });

  test('splits on the first two slashes and rejects fragments', () => {
    expect(splitLine('acme/K1/vendor/model')).toEqual({
      provider: 'acme',
      ref: 'K1',
      model: 'vendor/model',
    });
    expect(splitLine('acme/model')).toBeNull();
    expect(splitLine('acme')).toBeNull();
    expect(splitLine('/K1/model')).toBeNull();
    expect(splitLine('acme//model')).toBeNull();
    expect(splitLine('acme/K1/')).toBeNull();
  });
});

describe('quarantine plans', () => {
  test('narrows only the named key to every other model', () => {
    const plan = planQuarantine(provider(), 'KEY1', 'm1');
    expect(plan.kind).toBe('model');
    expect(plan.alreadyOff).toBe(false);
    expect(plan.snapshot).toEqual({ ref: 'KEY1', allow: null });
    expect(plan.allow).toEqual(['m2']);
  });

  test('bases a full key on what Magpie says it serves', () => {
    const plan = planQuarantine(provider({ models: [] }), 'KEY1', 'm1', ['m1', 'm3']);
    expect(plan.allow).toEqual(['m3']);
  });

  test('remembers an existing allow list exactly', () => {
    const plan = planQuarantine(provider({ accountModels: { key1: ['m1', 'm2'] } }), 'KEY1', 'm1');
    expect(plan.snapshot).toEqual({ ref: 'KEY1', allow: ['m1', 'm2'] });
    expect(plan.allow).toEqual(['m2']);
  });

  test('leaves other keys alone', () => {
    const plan = planQuarantine(
      provider({ keyList: [{ id: 'KEY1' }, { id: 'KEY2' }], accountModels: { key2: ['m1'] } }),
      'KEY1',
      'm1',
    );
    expect(plan.snapshot.ref).toBe('KEY1');
    expect(plan.allow).toEqual(['m2']);
  });

  test('switches the key off when the model is all it served', () => {
    const plan = planQuarantine(provider({ accountModels: { key1: ['m1'] } }), 'KEY1', 'm1');
    expect(plan.kind).toBe('key');
    expect(plan.allow).toEqual([]);
    expect(plan.snapshot).toEqual({ ref: 'KEY1', allow: ['m1'] });
  });

  test('does not claim work when the model is already excluded', () => {
    const plan = planQuarantine(provider({ accountModels: { key1: ['m2'] } }), 'KEY1', 'm1');
    expect(plan.kind).toBe('model');
    expect(plan.alreadyOff).toBe(true);
  });

  test('an account is named by its login, lowercased', () => {
    const plan = planQuarantine(
      provider({ keyList: [], accountModels: { bob: ['m1', 'm2'] } }),
      'bob',
      'm1',
    );
    expect(plan.snapshot).toEqual({ ref: 'bob', allow: ['m1', 'm2'] });
    expect(plan.allow).toEqual(['m2']);
  });
});

describe('routing groups', () => {
  const groups: AdminGroup[] = [
    {
      id: 'outer',
      ref: 'group/outer',
      members: ['acme/m1', 'group/inner'],
    },
    {
      id: 'inner',
      ref: 'group/inner',
      members: ['acme/m2', 'other/m1'],
    },
  ];

  test('walks nested groups without looping', () => {
    const index = groupIndex(groups);
    expect(groupMembers(groups[0], index).sort()).toEqual(['acme/m1', 'acme/m2', 'other/m1']);
    expect(groupMembers({ id: 'cycle', members: ['group/outer'] }, index)).toEqual([
      'acme/m1',
      'acme/m2',
      'other/m1',
    ]);
  });

  test('a group is dead only when every reachable member is', () => {
    const index = groupIndex(groups);
    const all = groupIsDead(groups[0], index, () => true);
    expect(all.dead).toBe(true);
    expect(all.members.length).toBe(3);
    expect(groupIsDead(groups[0], index, (line) => line !== 'other/m1').dead).toBe(false);
  });

  test('finds every group that can route a line', () => {
    expect(
      groupsUsing(groups, 'acme/K1/m2')
        .map((item) => item.group.id)
        .sort(),
    ).toEqual(['inner', 'outer']);
    expect(groupsUsing(groups, 'acme/K1/m9')).toEqual([]);
  });
});

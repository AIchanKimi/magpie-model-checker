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
  planRestore,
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
    expect(lineKey('acme', 'm1')).toBe('acme/m1');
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

  test('splits only on the first slash and rejects fragments', () => {
    expect(splitLine('acme/vendor/model')).toEqual({ provider: 'acme', model: 'vendor/model' });
    expect(splitLine('acme')).toBeNull();
    expect(splitLine('/model')).toBeNull();
    expect(splitLine('acme/')).toBeNull();
  });
});

describe('quarantine plans', () => {
  test('narrows each active key to every other model', () => {
    const plan = planQuarantine(provider(), 'm1');
    expect(plan.kind).toBe('model');
    expect(plan.alreadyOff).toBe(false);
    expect(plan.snapshots).toEqual([{ ref: 'KEY1', allow: null }]);
    expect(plan.updates).toEqual([{ ref: 'KEY1', allow: ['m2'] }]);
  });

  test('remembers an existing allow list exactly', () => {
    const plan = planQuarantine(provider({ accountModels: { key1: ['m1', 'm2'] } }), 'm1');
    expect(plan.snapshots).toEqual([{ ref: 'KEY1', allow: ['m1', 'm2'] }]);
    expect(plan.updates).toEqual([{ ref: 'KEY1', allow: ['m2'] }]);
  });

  test('falls back to the provider when excluding the model leaves nothing', () => {
    const plan = planQuarantine(provider({ accountModels: { key1: ['m1'] } }), 'm1');
    expect(plan.kind).toBe('provider');
    expect(plan.updates).toEqual([]);
    expect(plan.snapshots).toEqual([]);
    expect(plan.alreadyOff).toBe(false);
  });

  test('does not claim work when the model is already excluded', () => {
    const plan = planQuarantine(provider({ accountModels: { key1: ['m2'] } }), 'm1');
    expect(plan.kind).toBe('model');
    expect(plan.alreadyOff).toBe(true);
    expect(plan.updates).toEqual([]);
  });

  test('an off provider is already off and must not be adopted', () => {
    const plan = planQuarantine(provider({ off: true }), 'm1');
    expect(plan.kind).toBe('provider');
    expect(plan.alreadyOff).toBe(true);
    expect(plan.snapshots).toEqual([]);
  });

  test('a provider without keys still gets a model-level attempt', () => {
    const plan = planQuarantine(provider({ keyList: [], account: { user: 'bob' } }), 'm1');
    expect(plan.kind).toBe('model');
    expect(plan.updates).toEqual([{ ref: 'bob', allow: ['m2'] }]);
  });

  test('narrows every known account, not only the active one', () => {
    const plan = planQuarantine(
      provider({
        keyList: [],
        account: { user: 'alice' },
        accountModels: { bob: ['m1', 'm2'], carol: [] },
      }),
      'm1',
    );
    expect(plan.kind).toBe('model');
    expect(plan.updates).toEqual([
      { ref: 'alice', allow: ['m2'] },
      { ref: 'bob', allow: ['m2'] },
      { ref: 'carol', allow: ['m2'] },
    ]);
    expect(plan.snapshots).toEqual([
      { ref: 'alice', allow: null },
      { ref: 'bob', allow: ['m1', 'm2'] },
      { ref: 'carol', allow: null },
    ]);
  });

  test('narrows every remembered sign-in, not only the active account', () => {
    const plan = planQuarantine(
      provider({
        keyList: [],
        account: {
          user: 'alice',
          logins: [{ user: 'alice', on: true }, { user: 'bob', on: false }, { user: 'Carol' }],
        },
      }),
      'm1',
    );
    expect(plan.kind).toBe('model');
    expect(plan.updates).toEqual([
      { ref: 'alice', allow: ['m2'] },
      { ref: 'bob', allow: ['m2'] },
      { ref: 'Carol', allow: ['m2'] },
    ]);
  });

  test('a sign-in already narrowed is not narrowed twice', () => {
    const plan = planQuarantine(
      provider({
        keyList: [],
        account: { user: 'Alice', logins: [{ user: 'alice' }] },
        accountModels: { alice: ['m2'] },
      }),
      'm1',
    );
    expect(plan.updates).toEqual([]);
    expect(plan.alreadyOff).toBe(true);
  });

  test('restore writes back null as an empty allow list', () => {
    expect(
      planRestore([
        { ref: 'K', allow: null },
        { ref: 'J', allow: ['m2'] },
      ]),
    ).toEqual([
      { ref: 'K', allow: [] },
      { ref: 'J', allow: ['m2'] },
    ]);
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
      groupsUsing(groups, 'acme/m2')
        .map((item) => item.group.id)
        .sort(),
    ).toEqual(['inner', 'outer']);
    expect(groupsUsing(groups, 'acme/m9')).toEqual([]);
  });
});

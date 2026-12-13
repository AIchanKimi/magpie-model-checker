import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CheckLog } from '../src/check-log';
import type { LineCheck } from '../src/monitor-types';

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  dirs = [];
});

const BASE = Date.parse('2026-12-10T04:00:00.000Z');
const check = (minute: number, line = 'acme/K1/m1'): LineCheck => ({
  at: new Date(BASE + minute * 60_000).toISOString(),
  line,
  ok: true,
  decision: 'scored',
  prediction: 'm1',
  family: '',
  samples: 3,
  durationMs: 1000,
});

async function logOf(count: number) {
  const dir = await mkdtemp(join(tmpdir(), 'mc-log-'));
  dirs.push(dir);
  const log = new CheckLog(dir);
  await log.load();
  for (let minute = 0; minute < count; minute++) await log.add(check(minute));
  return log;
}

describe('check log pages', () => {
  test('numbered pages, newest first, the last one short', async () => {
    const log = await logOf(45);
    const first = log.page({ line: 'acme/K1/m1' });
    expect([first.page, first.pages, first.total, first.checks.length]).toEqual([1, 3, 45, 20]);
    expect(first.checks[0].at).toBe(check(44).at);
    const last = log.page({ line: 'acme/K1/m1', page: 3 });
    expect(last.checks.map((item) => item.at)).toEqual(
      [check(4), check(3), check(2), check(1), check(0)].map((item) => item.at),
    );
    expect(last.more).toBe(false);
    expect(log.page({ line: 'acme/K1/m1', page: 99 }).page).toBe(3);
  });

  test('a pinned list holds its pages while new checks land', async () => {
    const log = await logOf(45);
    const until = log.page({ line: 'acme/K1/m1' }).checks[0].at;
    const before = log.page({ line: 'acme/K1/m1', page: 2, until });
    await log.add(check(45));
    await log.add(check(46));
    const after = log.page({ line: 'acme/K1/m1', page: 2, until });
    expect(after.checks).toEqual(before.checks);
    expect([after.total, after.newer]).toEqual([45, 2]);
    expect(log.page({ line: 'acme/K1/m1' }).total).toBe(47);
  });
});

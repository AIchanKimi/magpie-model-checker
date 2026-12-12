import { afterEach, describe, expect, test } from 'bun:test';
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageTail, type UsageRow } from '../src/usage-tail';

let dirs: string[] = [];
const temp = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-tail-'));
  dirs.push(dir);
  return join(dir, 'usage.jsonl');
};
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  dirs = [];
});
const line = (model: string) => JSON.stringify({ provider: 'acme', model }) + '\n';

describe('usage tail', () => {
  test('reads only complete lines and resumes at the offset', async () => {
    const path = await temp();
    const rows: UsageRow[] = [];
    const tail = new UsageTail(path, (batch) => rows.push(...batch));
    await writeFile(path, line('m1') + line('m2'));
    expect(await tail.poll()).toBe(2);
    expect(rows.map((row) => row.model)).toEqual(['m1', 'm2']);
    expect(await tail.poll()).toBe(0);
    await appendFile(path, '{"provider":"acme","model":"m3"');
    expect(await tail.poll()).toBe(0);
    await appendFile(path, '}\n');
    expect(await tail.poll()).toBe(1);
    expect(rows.map((row) => row.model)).toEqual(['m1', 'm2', 'm3']);
    expect(tail.lines).toBe(3);
  });

  test('starts over after rotation', async () => {
    const path = await temp();
    const rows: UsageRow[] = [];
    const tail = new UsageTail(path, (batch) => rows.push(...batch));
    await writeFile(path, line('old'));
    await tail.poll();
    await rename(path, `${path}.1`);
    await writeFile(path, line('new'));
    expect(await tail.poll()).toBe(1);
    expect(rows.map((row) => row.model)).toEqual(['old', 'new']);
  });

  test('starts over after truncation and skips damaged JSON', async () => {
    const path = await temp();
    const rows: UsageRow[] = [];
    const tail = new UsageTail(path, (batch) => rows.push(...batch));
    await writeFile(path, line('a') + line('b') + line('c'));
    await tail.poll();
    await writeFile(path, 'not json\n' + line('x'));
    expect(await tail.poll()).toBe(1);
    expect(rows.map((row) => row.model)).toEqual(['a', 'b', 'c', 'x']);
    tail.reset();
    expect(tail.offset).toBe(0);
  });

  test('a missing file is not an error', async () => {
    const path = await temp();
    const errors: unknown[] = [];
    const tail = new UsageTail(
      path,
      () => {},
      (error) => errors.push(error),
    );
    expect(await tail.poll()).toBe(0);
    expect(errors).toEqual([]);
  });
});

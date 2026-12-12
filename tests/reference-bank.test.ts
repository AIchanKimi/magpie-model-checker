import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBankManifest } from '../src/reference-bank';

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

test('manifest models may be objects with an id', async () => {
  dir = await mkdtemp(join(tmpdir(), 'magpie-bank-'));
  const path = join(dir, 'reference.bin');
  const manifest = Buffer.from(
    JSON.stringify({
      models: [{ id: 'claude-opus-4.6' }, { id: 'gpt-5.5' }, { name: 'no id' }, 'bare-id'],
    }),
  );
  const header = Buffer.alloc(4);
  header.writeUInt32LE(manifest.length, 0);
  await writeFile(path, Buffer.concat([header, manifest]));
  const result = await readBankManifest(path);
  expect(result.models).toEqual(['claude-opus-4.6', 'gpt-5.5', 'bare-id']);
  expect(result.modelCount).toBe(4);
});

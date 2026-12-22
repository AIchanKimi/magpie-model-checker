import { SlotStore, emptyRecord } from '../src/slot-store';
import { slotStart } from '../src/line-stats';
import { mergeSlots, packSlots, unpackSlots } from '../src/monitor-types';
import { readFile, utimes } from 'node:fs/promises';
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectArchive, PassiveArchive } from '../src/passive';

const line = 'relay/key/claude-opus-5-5';
const time = '2026-12-17T14:00:00+08:00';
const model = 'claude-opus-5-5';
const sig = Buffer.from([
  8,
  4,
  18,
  16,
  10,
  10,
  66,
  8,
  ...Buffer.from('thinking'),
  42,
  2,
  1,
  2,
]).toString('base64');
const seal = (signature = sig) =>
  'magpie-claude1:' +
  Buffer.from(JSON.stringify({ type: 'thinking', signature, thinking: 'PRIVATE' })).toString(
    'base64',
  );
const events = (...frames: object[]) =>
  frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('');
function archive(route = 1) {
  const item = { type: 'reasoning', encrypted_content: seal() };
  return {
    call: {
      provider: 'relay',
      time,
      route,
      model: 'group/' + model,
      status: 200,
      usage: { response_id: 'resp_' + route, reasoning: 5 },
    },
    request: { body: JSON.stringify({ input: [item] }) },
    response: {
      body: events(
        { type: 'response.created', response: { model: model + '-max' } },
        { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { output: [item] } },
      ),
      truncated: false,
    },
    upstream: [{ status: 400 }, { status: 200 }],
  };
}
test('converted Claude signatures count once, even when mirrored in completed output and history', () => {
  const r = inspectArchive(archive(), model);
  expect(r).toMatchObject({
    complete: true,
    v4: true,
    unknown: false,
    missing: false,
    mismatch: false,
    retries: 1,
    reasoning: 5,
  });
  expect(r.signatures).toHaveLength(1);
  expect(JSON.stringify(r)).not.toContain(sig);
  expect(JSON.stringify(r)).not.toContain('PRIVATE');
});
test('family evidence depends on response structure and never infers another model from absence', () => {
  const a = archive();
  expect(inspectArchive(a, model).claudeFormat).toBe(true);
  a.response.body = JSON.stringify({
    type: 'message',
    model,
    content: [{ type: 'text', text: 'signature_delta' }],
  });
  expect(inspectArchive(a, model)).toMatchObject({
    complete: true,
    claudeFormat: false,
    familyConflict: false,
    missing: false,
  });
  a.response.body = JSON.stringify({
    type: 'message',
    model,
    content: [{ type: 'thinking', thinking: '' }],
  });
  expect(inspectArchive(a, model)).toMatchObject({ missing: true, familyConflict: false });
  a.response.body = events(
    { type: 'codex.response.metadata', headers: {} },
    { type: 'response.completed', response: { model: 'gpt-5' } },
  );
  expect(inspectArchive(a, model)).toMatchObject({ codexFormat: true, familyConflict: true });
  expect(inspectArchive({ ...a, call: { ...a.call, fallback: 'route' } }, model)).toMatchObject({
    routeFallback: true,
    modelFallback: false,
    familyConflict: false,
  });
  a.response.body = JSON.stringify({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ thoughtSignature: 'opaque' }] } }],
  });
  expect(inspectArchive(a, 'gemini-3')).toMatchObject({
    complete: true,
    geminiFormat: true,
    claudeFormat: false,
  });
});
test('native thinking signatures, redaction and explicit fallback boundaries', () => {
  const a = archive();
  a.response.body = events(
    { type: 'message_start', message: { model } },
    {
      type: 'content_block_start',
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: sig } },
    {
      type: 'message_delta',
      usage: { iterations: [{ type: 'fallback_message', model: 'claude-sonnet-5-5' }] },
    },
    { type: 'message_stop' },
  );
  expect(inspectArchive(a, model)).toMatchObject({
    complete: true,
    v4: true,
    missing: false,
    fallback: true,
    reported: 'claude-sonnet-5-5',
  });
  a.response.body = JSON.stringify({
    type: 'message',
    model,
    content: [{ type: 'redacted_thinking', data: 'opaque' }],
  });
  expect(inspectArchive(a, model).missing).toBe(false);
  a.response.body = JSON.stringify({
    type: 'message',
    model,
    content: [{ type: 'text', text: 'signature_delta model_binding_mismatch' }],
  });
  expect(inspectArchive(a, model)).toMatchObject({
    missing: false,
    binding: false,
    signatures: [],
  });
  a.call.usage.reasoning = 0;
  expect(inspectArchive(a, model).missing).toBe(false);
});
test('stream failures and cut archives cannot masquerade as completed samples', () => {
  const a = archive();
  a.response.body = events({
    type: 'response.failed',
    response: { error: { message: 'native_thinking_replay_mismatch' } },
  });
  expect(inspectArchive(a, model)).toMatchObject({ replay: true, complete: false, missing: false });
  a.response.body = events({
    type: 'message_start',
    message: {
      model,
      input_transformations: [
        { reason: 'organization_binding_mismatch' },
        { reason: 'prefix_binding_mismatch' },
      ],
    },
  });
  expect(inspectArchive(a, model)).toMatchObject({
    account: true,
    context: true,
    binding: false,
    complete: false,
  });
  a.response.body = archive().response.body;
  a.response.truncated = true;
  expect(inspectArchive(a, model)).toMatchObject({ cut: true, complete: false, missing: false });
});
test('Codex uses observed model and actual buffering events, not capability headers', async () => {
  const a = archive();
  a.response.body = events(
    { type: 'response.created', response: { model: 'gpt-5-mini' } },
    { type: 'response.output_text.delta', safety_buffering: true },
    { type: 'response.completed', response: { model: 'gpt-5-mini' } },
  );
  expect(inspectArchive(a, 'gpt-5')).toMatchObject({
    complete: true,
    buffered: true,
    mismatch: true,
    missing: false,
  });
  a.response.body = events({ type: 'response.completed', response: { model: 'gpt-5' } });
  const header = {
    status: 200,
    response: { 'OpenAI-Model': ['gpt-5-mini'], 'x-codex-safety-buffering-enabled': ['true'] },
  };
  expect(inspectArchive({ ...a, upstream: [header] }, 'gpt-5')).toMatchObject({
    buffered: null,
    headerConflict: true,
  });
  expect(
    inspectArchive({ ...a, upstream: [header, { status: 200 }] }, 'gpt-5').headerConflict,
  ).toBe(false);
  expect(
    inspectArchive({ ...a, upstream: [header], upstreamMore: 1 }, 'gpt-5').headerConflict,
  ).toBe(false);
  a.response.body = events({
    type: 'response.completed',
    response: { model: 'gpt-5', safety_buffering: false },
  });
  expect(
    inspectArchive(
      { ...a, upstream: [{ response: { 'x-codex-safety-buffering-enabled': ['true'] } }] },
      'gpt-5',
    ),
  ).toMatchObject({ buffered: false, mismatch: false });
  const root = await mkdtemp(join(tmpdir(), 'buffer-state-'));
  const reader = new PassiveArchive(root, () => Date.parse(time) + 1000);
  try {
    const dir = join(root, '2026-12-17');
    await mkdir(dir);
    const explicit = archive(1);
    explicit.response.body = events(
      { type: 'response.created', response: { model } },
      { type: 'response.metadata', metadata: { safety_buffering: false } },
      { type: 'response.completed', response: { model } },
    );
    const absent = archive(2);
    absent.response.body = events(
      { type: 'response.created', response: { model } },
      { type: 'response.completed', response: { model } },
    );
    for (const item of [explicit, absent]) {
      await writeFile(join(dir, item.call.route + '.json'), JSON.stringify(item));
      reader.track({ t: time, route_id: item.call.route }, line);
    }
    await reader.poll(() => true);
    expect(reader.summary(line)).toMatchObject({
      complete: 2,
      buffered: 0,
      bufferReports: 1,
      bufferHeaders: 0,
      metadataBufferReports: 1,
    });
  } finally {
    await reader.stop();
    await rm(root, { recursive: true, force: true });
  }
});
test('initial model and metadata headers survive a later echo, without leaking opaque headers', () => {
  const a = archive();
  a.response.body = events(
    {
      type: 'codex.response.metadata',
      headers: {
        'OpenAI-Model': 'gpt-5-mini',
        'x-codex-safety-buffering-enabled': 'true',
        'x-codex-safety-buffering-faster-model': 'gpt-5-mini',
        'x-codex-turn-state': 'DO_NOT_STORE',
      },
    },
    { type: 'response.created', response: { model: 'gpt-5-mini' } },
    { type: 'response.metadata', metadata: { safety_buffering: false } },
    {
      type: 'response.completed',
      response: { model: 'gpt-5', usage: { reasoning_output_tokens: 17 } },
    },
  );
  const result = inspectArchive(a, 'gpt-5');
  expect(result).toMatchObject({
    complete: true,
    reported: 'gpt-5-mini',
    mismatch: true,
    metadataSeen: true,
    metadataModel: 'gpt-5-mini',
    metadataConflict: true,
    headerConflict: false,
    bufferAdvertised: true,
    fasterModel: 'gpt-5-mini',
    buffered: false,
    reasoning: 17,
  });
  expect(JSON.stringify(result)).not.toContain('DO_NOT_STORE');
  a.response.body = events({
    type: 'response.failed',
    response: { error: { code: 'server_is_overloaded' } },
  });
  expect(inspectArchive(a, 'gpt-5')).toMatchObject({
    complete: false,
    overloaded: true,
    usableStart: false,
  });
});

test('a cut archive retains initial evidence only, and served is never counted as a stream model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'partial-archive-'));
  const reader = new PassiveArchive(root, () => Date.parse(time) + 1000);
  try {
    const dir = join(root, '2026-12-17');
    await mkdir(dir);
    for (const id of [1, 2, 3]) {
      const a = archive(id);
      Object.assign(a.call.usage, { served: 'another-model' });
      a.response.truncated = id !== 3;
      a.response.body =
        id === 3
          ? events({ type: 'response.completed', response: {} })
          : events(
              {
                type: 'response.created',
                response: { model: 'claude-sonnet-5-5', safety_buffering: true },
              },
              {
                type: 'codex.response.metadata',
                headers: { 'x-openai-model': 'claude-sonnet-5-5' },
              },
            ) + 'data: {';
      if (id === 2) a.call.status = 500;
      await writeFile(join(dir, id + '.json'), JSON.stringify(a));
      reader.track({ t: time, route_id: id }, line);
    }
    await reader.poll(() => true);
    expect(reader.summary(line)).toMatchObject({
      complete: 1,
      total: 3,
      cut: 2,
      created: 1,
      compared: 1,
      mismatch: 1,
      buffered: 1,
      metadataReports: 1,
      metadataConflicts: 1,
      signed: 0,
    });
  } finally {
    await reader.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('reasoning trends use matched usage and isolate the latest effort group', async () => {
  const root = await mkdtemp(join(tmpdir(), 'effort-'));
  const reader = new PassiveArchive(root, () => Date.parse(time) + 60000);
  try {
    const dir = join(root, '2026-12-17');
    await mkdir(dir);
    for (let i = 1; i <= 22; i++) {
      const a = archive(i);
      a.call.time = new Date(Date.parse(time) + i * 1000).toISOString();
      const { reasoning, ...usage } = a.call.usage;
      await writeFile(join(dir, i + '.json'), JSON.stringify({ ...a, call: { ...a.call, usage } }));
      reader.track(
        {
          t: a.call.time,
          route_id: i,
          effort: i === 2 ? 'low' : 'high',
          reasoning: i === 2 ? 1000 : i,
        },
        line,
      );
    }
    await reader.poll(() => true);
    expect(reader.summary(line)).toMatchObject({
      total: 22,
      effort: 'high',
      reasoning: 12.5,
      previous: 1,
    });
  } finally {
    await reader.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('only attributed final routes count, once per request; summaries expire and contain no bodies or hashes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'passive-'));
  let now = Date.parse(time) + 1000;
  const reader = new PassiveArchive(root, () => now);
  try {
    await reader.poll(() => true);
    expect(reader.status).toBe('missing');
    const dir = join(root, '2026-12-17');
    await mkdir(dir);
    for (let i = 1; i <= 6; i++) {
      const a = archive(i);
      await writeFile(join(dir, i + '.json'), JSON.stringify(a));
      const row = { t: time, route_id: i, response_id: 'resp_' + i };
      reader.track({ ...row, handed_on: true }, 'relay/wrong/m1');
      if (i === 3) row.t = new Date(now - 60000).toISOString();
      if (i === 4) row.response_id = 'wrong';
      reader.track(row, i === 5 ? 'other/key/m1' : line);
      if (i === 6) reader.track(row, 'relay/ambiguous/m1');
    }
    await reader.poll(() => true);
    await reader.poll(() => true);
    expect(reader.status).toBe('ready');
    expect(reader.summary(line)).toMatchObject({
      total: 2,
      complete: 2,
      signed: 2,
      repeated: 1,
      retries: 2,
      reasoning: 5,
    });
    expect(JSON.stringify(reader.summary(line))).not.toContain(
      inspectArchive(archive(), model).signatures[0],
    );
    expect(reader.summary('relay/wrong/m1')).toBeUndefined();
    await reader.poll(() => false);
    expect(reader.summary(line)).toBeUndefined();
    await reader.poll(() => true);
    expect(reader.summary(line)?.total).toBe(2);
    await writeFile(join(dir, 'broken.json'), '{');
    await reader.poll(() => true);
    expect(reader.status).toBe('error');
    expect(reader.summary(line)?.total).toBe(2);
    now += 86400000;
    await reader.poll(() => true);
    expect(reader.summary(line)).toBeUndefined();
  } finally {
    await reader.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('two-hour counts survive rotation, usage refresh and restart without storing request content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slotcounts-'));
  const now = Date.parse(time) + 10000,
    start = slotStart(Date.parse(time));
  const dir = join(root, '2026-12-17'),
    cache = join(root, 'slots');
  try {
    await mkdir(dir);
    const save = async (id: number) => {
      const file = join(dir, id + '.json');
      await writeFile(file, JSON.stringify(archive(id)));
      await utimes(file, new Date(now + id * 1000), new Date(now + id * 1000));
    };
    const scan = async () => {
      const slots = new SlotStore(cache);
      await slots.load();
      const reader = new PassiveArchive(root, () => now, slots);
      for (const id of [1, 2]) reader.track({ t: time, route_id: id }, line);
      await reader.poll(() => true);
      await reader.poll(() => true);
      await reader.stop();
      slots.put(line, start, { ...emptyRecord(), tries: 2 });
      await slots.flush();
      return slots.get(line, start)?.observed;
    };
    await save(1);
    expect((await scan())?.total).toBe(1);
    await save(2);
    expect((await scan())?.total).toBe(2);
    await rm(dir, { recursive: true });
    const observed = await scan();
    expect(observed).toMatchObject({ total: 2, signed: 2, complete: 2, retries: 2 });
    const slot = { ...unpackSlots([time + '/' + new Date(now).toISOString()])[0], observed };
    expect(unpackSlots(packSlots([slot]))[0].observed).toEqual(observed);
    expect(mergeSlots([[slot], [slot]])[0].observed?.total).toBe(4);
    const stored = await readFile(join(cache, '2026-12.json'), 'utf8');
    for (const secret of [sig, 'PRIVATE', 'resp_1', 'encrypted_content', 'signature', 'responseId'])
      expect(stored).not.toContain(secret);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

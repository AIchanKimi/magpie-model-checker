import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { splitLine } from './lines';
import { swapped } from './served';
import type { UsageRow } from './usage-tail';
import { median } from './usage-metrics';

import { slotStart } from './line-stats';
import { observationKeys, type SlotStore, type ObservedCounts } from './slot-store';

const DAY = 86_400_000;
const LIMIT = 16 * 1024 * 1024;
const MARK = 'magpie-claude1:';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const modelName = (v: unknown) =>
  typeof v === 'string' && /^[a-zA-Z0-9_./:@[\]-]{1,128}$/.test(v) ? v : '';
const parse = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

// Only public envelope metadata. Unknown layouts carry no identity evidence.
// No signature, encoded content or conversation is returned to the page.
function fields(bytes: Buffer) {
  const result = new Map<number, Buffer | number>();
  let i = 0;
  function integer() {
    let n = 0;
    for (let shift = 0; shift <= 28 && i < bytes.length; shift += 7) {
      const byte = bytes[i++];
      n += (byte & 127) * 2 ** shift;
      if (byte < 128) return n;
    }
    throw new Error('Unknown envelope');
  }
  while (i < bytes.length) {
    const tag = integer(),
      k = tag >>> 3;
    if (!k) throw new Error('Invalid field');
    if ((tag & 7) === 0) result.set(k, integer());
    else if ((tag & 7) === 2) {
      const length = integer();
      const end = i + length;
      if (end > bytes.length) throw new Error('Short block');
      result.set(k, bytes.subarray(i, end));
      i = end;
    } else throw new Error('Unknown encoding');
  }
  return result;
}

function envelope(value: string) {
  if (value.length > 512 * 1024 || !/^[a-zA-Z0-9_+/-]+={0,2}$/.test(value)) return;
  try {
    const outer = fields(Buffer.from(value, 'base64'));
    const version = outer.get(1),
      body = outer.get(2);
    if (!Buffer.isBuffer(body)) return;
    const inner = fields(body),
      head = inner.get(1);
    if (!Buffer.isBuffer(head)) return;
    const channel = fields(head);
    const name = channel.get(6);
    if (version === 4 && Buffer.isBuffer(inner.get(5))) return { version: 4, model: '' };
    if (version !== undefined && version !== 2) return;
    return {
      version: version ?? 0,
      model: Buffer.isBuffer(name) ? modelName(name.toString()) : '',
    };
  } catch {
    return;
  }
}

// Protocol features describe the observed wire format. They are not proof
// of who generated the reply, even when the signature envelope parses.
function namedFamily(name: string) {
  return /^(claude|gemini|gpt|deepseek)(?:[-_.]|$)/i
    .exec(name.split('/').at(-1) ?? '')?.[1]
    .toLowerCase();
}
interface Evidence {
  claudeFormat: boolean;
  geminiFormat: boolean;
  codexFormat: boolean;
  familyConflict: boolean;
  routeFallback: boolean;
  modelFallback: boolean;
  complete: boolean;
  /** A truncated recording may still contain the upstream headers and first events. */
  usableStart: boolean;
  createdModel: string;
  metadataSeen: boolean;
  metadataModel: string;
  metadataConflict: boolean;
  bufferAdvertised: boolean;
  fasterModel: string;
  overloaded: boolean;
  cut: boolean;
  reported: string;
  mismatch: boolean;
  signatures: string[];
  v4: boolean;
  unknown: boolean;
  embeddedConflict: boolean;
  missing: boolean;
  binding: boolean;
  account: boolean;
  context: boolean;
  replay: boolean;
  fallback: boolean;
  buffered: boolean | null;
  headerModel: string;
  headerConflict: boolean;
  reasoning: number | null;
  retries: number;
  responseId: string;
}

function* frames(body: string) {
  if (body.trimStart().startsWith('{')) {
    const obj = parse(body);
    if (obj) yield obj;
    return;
  }
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const obj = parse(line.slice(5).trim());
    if (obj) yield obj;
  }
}

// Observe only the outgoing response. In particular, signatures carried in
// request.input are ordinary tool-loop history, not new samples.
export function inspectArchive(a: any, model: string): Evidence {
  const c = a.call,
    usage = c.usage || {},
    res = a.response || {};
  const body = typeof res.body === 'string' ? res.body : '';
  // Only inspect the final upstream attempt. A prior failed route may
  // have served a completely different provider.
  const finalHop = list(a.upstream).at(-1);
  const out: Evidence = {
    headerModel: '',
    headerConflict: false,
    usableStart: false,
    createdModel: '',
    metadataSeen: false,
    metadataModel: '',
    metadataConflict: false,
    bufferAdvertised: false,
    fasterModel: '',
    overloaded: false,
    complete: false,
    cut: !!res.truncated,
    reported: '',
    mismatch: false,
    signatures: [],
    v4: false,
    unknown: false,
    embeddedConflict: false,
    missing: false,
    binding: false,
    account: false,
    context: false,
    replay: false,
    claudeFormat: false,
    geminiFormat: false,
    codexFormat: false,
    familyConflict: false,
    routeFallback: !!c.fallback,
    modelFallback: false,
    fallback: !!c.fallback,
    buffered: null,
    reasoning: typeof usage.reasoning === 'number' ? usage.reasoning : null,
    retries: Math.max(0, list(a.upstream).length - 1) + Number(a.upstreamMore || 0),
    responseId: usage.response_id ? digest(String(usage.response_id)) : '',
  };
  // A capability announcement is separate from a per-event buffering flag.
  // Read only whitelisted fields, never retain the full header map.
  function headers(value: unknown, source: 'headerModel' | 'metadataModel') {
    if (!value || typeof value !== 'object') return;
    for (const [name, raw] of Object.entries(value)) {
      const first = Array.isArray(raw) ? raw[0] : raw;
      switch (name.toLowerCase()) {
        case 'openai-model':
        case 'x-openai-model': {
          const label = modelName(first);
          if (!label) break;
          out[source] = label;
          if (swapped(model, label)) {
            if (source === 'headerModel') out.headerConflict = true;
            else out.metadataConflict = true;
          }
          break;
        }
        case 'x-codex-safety-buffering-enabled':
          if (first === true || first === 'true') out.bufferAdvertised = true;
          break;
        case 'x-codex-safety-buffering-faster-model':
          out.fasterModel ||= modelName(first);
          break;
      }
    }
  }
  if (!a.upstreamMore && finalHop?.status === 200) headers(finalHop.response, 'headerModel');
  let failed = c.status !== 200 || !!c.canceled || !!c.error;
  let ended = false,
    redacted = false,
    thinking = false,
    fallbackModel = '';
  const sigs = new Set<string>();
  const parts = new Map<number, string>();
  const problems = (v: unknown) => {
    if (typeof v !== 'string') return;
    if (
      /native_thinking_replay_mismatch|invalid .?signature.? in .?thinking|thinking.*cannot be modified/i.test(
        v,
      )
    )
      out.replay = true;
    if (/server_is_overloaded/i.test(v)) out.overloaded = true;
    if (/model_binding_mismatch/.test(v)) out.binding = true;
    if (/organization_binding_mismatch/.test(v)) out.account = true;
    if (/prefix_binding_mismatch|bound to a different conversation/.test(v)) out.context = true;
  };
  problems(c.error);
  const block = (item: any) => {
    if (
      item?.type === 'reasoning' &&
      typeof item.encrypted_content === 'string' &&
      item.encrypted_content.startsWith(MARK)
    ) {
      const encoded = item.encrypted_content.slice(MARK.length);
      if (encoded.length > 2 * 1024 * 1024) {
        out.unknown = true;
        return;
      }
      item = parse(Buffer.from(encoded, 'base64').toString());
      if (!item) {
        out.unknown = true;
        return;
      }
    }
    if (item?.type === 'redacted_thinking') redacted = true;
    if (item?.type === 'thinking') {
      thinking = true;
      if (typeof item.signature === 'string' && item.signature) sigs.add(item.signature);
    }
    if (item?.type === 'fallback') {
      out.modelFallback = true;
      out.fallback = true;
      fallbackModel = modelName(item.to?.model) || fallbackModel;
    }
  };
  for (const e of frames(body)) {
    if (e.type === 'codex.response.metadata') out.codexFormat = true;
    for (const candidate of list(e.candidates)) {
      if (candidate?.finishReason) ended = true;
      for (const part of list(candidate?.content?.parts)) {
        if (typeof part?.thoughtSignature === 'string' && part.thoughtSignature)
          out.geminiFormat = true;
      }
    }
    const obj = e.response ?? (e.type === 'message_start' ? e.message : null) ?? e;
    if (
      e.type === 'response.completed' ||
      e.type === 'message_stop' ||
      e.type === 'message' ||
      e.status === 'completed' ||
      e.choices?.[0]?.finish_reason
    )
      ended = true;
    if (['response.failed', 'response.incomplete', 'error'].includes(e.type) || obj.error)
      failed = true;
    problems(obj.error?.message);
    problems(obj.error?.code);
    problems(obj.error?.type);
    if (e.type === 'codex.response.metadata' || e.type === 'response.metadata') {
      out.metadataSeen = true;
      headers(e.headers, 'metadataModel');
      headers(e.metadata?.headers, 'metadataModel');
    }
    for (const flag of [
      obj.safety_buffering,
      e.safety_buffering,
      e.type === 'response.metadata' ? e.metadata?.safety_buffering : undefined,
    ])
      if (typeof flag === 'boolean') out.buffered = out.buffered || flag;
    if (e.type === 'response.created') out.createdModel ||= modelName(obj.model);
    if (modelName(obj.model)) out.reported = obj.model;
    for (const change of list(obj.input_transformations)) problems(change?.reason);
    for (const step of list(obj.usage?.iterations)) {
      if (step?.type === 'fallback_message') {
        out.modelFallback = true;
        out.fallback = true;
        fallbackModel = modelName(step.model) || fallbackModel;
      }
    }
    const reasoning =
      obj.usage?.output_tokens_details?.reasoning_tokens ??
      obj.usage?.reasoning_output_tokens ??
      obj.usage?.completion_tokens_details?.reasoning_tokens;
    if (typeof reasoning === 'number' && Number.isFinite(reasoning) && reasoning >= 0)
      out.reasoning = reasoning;
    if (e.type === 'content_block_start') block(e.content_block);
    if (e.delta?.type === 'signature_delta' && typeof e.delta.signature === 'string')
      parts.set(e.index, (parts.get(e.index) || '') + e.delta.signature);
    if (e.type === 'response.output_item.done') block(e.item);
    for (const item of list(obj.output)) block(item);
    for (const item of list(obj.content)) block(item);
  }
  for (const v of parts.values()) if (v) sigs.add(v);
  for (const sig of sigs) {
    const info = envelope(sig);
    if (!info) out.unknown = true;
    if (info?.version === 4 || info?.version === 2) out.claudeFormat = true;
    if (info?.version === 4) out.v4 = true;
    if (info?.model && swapped(model, info.model)) out.embeddedConflict = true;
    out.signatures.push(digest(sig));
  }
  out.complete = ended && !failed && !out.cut;
  out.usableStart = out.complete || (!failed && out.cut);
  // A later model echo (including usage.served) cannot clear a discrepancy
  // captured in the initial response. Explicit fallbacks have their own count.
  out.reported = fallbackModel || out.createdModel || out.reported;
  const family = namedFamily(model);
  out.familyConflict =
    out.complete &&
    !out.fallback &&
    !!family &&
    [out.reported, out.headerModel, out.metadataModel].some(
      (name) => !!namedFamily(name) && namedFamily(name) !== family,
    );
  out.mismatch = !!out.reported && swapped(model, out.reported);
  out.missing = out.complete && !redacted && !sigs.size && thinking;
  return out;
}

type Row = Evidence & { written: number; at: number; line: string; effort: string };
function summarize(rows: Row[], repeats: Set<Row>) {
  const count = (f: (r: Row) => boolean) => rows.filter(f).length;
  const good = rows.filter((x) => x.complete);
  const starts = rows.filter((r) => r.usableStart);
  const comparable = starts.filter((r) => r.reported && !r.fallback);
  const conflicts = comparable.filter((r) => r.mismatch);
  const last = starts.filter((r) => r.reported).at(-1);
  // Compare only requests at the latest reported effort on this line.
  // Missing effort stays in its own group. A trend alone is not a verdict.
  const measured = good.filter((r) => r.reasoning !== null && !r.fallback);
  const effort = measured.at(-1)?.effort;
  const sameEffort = measured.filter((r) => r.effort === effort);
  const medianReasoning = (items: Row[]) =>
    median(items.flatMap((r) => (r.reasoning === null ? [] : [r.reasoning])));
  return {
    created: starts.filter((r) => r.createdModel).length,
    metadata: starts.filter((r) => r.metadataSeen).length,
    metadataReports: starts.filter((r) => r.metadataModel).length,
    metadataConflicts: starts.filter((r) => r.metadataConflict && !r.fallback).length,
    headerReports: starts.filter((r) => r.headerModel).length,
    headerConflicts: starts.filter((r) => r.headerConflict && !r.fallback).length,
    advertised: starts.filter((r) => r.bufferAdvertised || r.fasterModel).length,
    bufferHeaders: starts.filter((r) => r.bufferAdvertised || r.fasterModel).length,
    metadataBufferReports: starts.filter((r) => r.buffered !== null).length,
    fasterModel: starts.filter((r) => r.fasterModel).at(-1)?.fasterModel,
    overloaded: count((r) => r.overloaded),
    total: rows.length,
    complete: good.length,
    cut: count((r) => r.cut),
    reported: last?.reported || '',
    compared: comparable.length,
    mismatch: conflicts.length,
    lastConflict: conflicts.at(-1)?.reported,
    signed: good.filter((r) => r.signatures.length).length,
    v4: good.filter((r) => r.v4).length,
    unknown: good.filter((r) => r.unknown).length,
    embeddedConflict: good.filter((r) => r.embeddedConflict).length,
    repeated: count((r) => repeats.has(r)),
    missing: count((r) => r.missing),
    binding: count((r) => r.binding),
    account: count((r) => r.account),
    context: count((r) => r.context),
    replay: count((r) => r.replay),
    claudeFormat: good.filter((r) => r.claudeFormat).length,
    geminiFormat: good.filter((r) => r.geminiFormat).length,
    codexFormat: good.filter((r) => r.codexFormat).length,
    familyConflict: count((r) => r.familyConflict),
    routeFallback: count((r) => r.routeFallback),
    modelFallback: count((r) => r.modelFallback),
    fallback: count((r) => r.fallback),
    buffered: starts.filter((r) => r.buffered).length,
    bufferReports: starts.filter((r) => r.buffered !== null).length,
    retries: rows.reduce((n, r) => n + r.retries, 0),
    effort,
    reasoning: medianReasoning(sameEffort.slice(-20)),
    previous: medianReasoning(sameEffort.slice(-40, -20)),
  };
}
export type PassiveSummary = ReturnType<typeof summarize>;

type Route = { line: string; at: number; responseId: string; effort: string; reasoning?: number };
export class PassiveArchive {
  private routes = new Map<number, Route[]>();
  private seen = new Map<string, { at: number; line?: string; included?: boolean }>();
  private records = new Map<string, Row>();
  private summaries = new Map<string, PassiveSummary>();
  private pending?: Promise<void>;
  private stopped = false;
  status: 'missing' | 'reading' | 'ready' | 'error' = 'missing';
  constructor(
    private root: string,
    private now: () => number = Date.now,
    private slots?: SlotStore,
  ) {}
  track(row: UsageRow, line: string) {
    const route = row.route_id,
      at = Date.parse(row.t || '');
    if (
      !route ||
      row.handed_on ||
      row.source === 'probe' ||
      row.source === 'mcp' ||
      row.source === 'search' ||
      row.session?.startsWith('mc-') ||
      !Number.isFinite(at) ||
      at < this.now() - DAY
    )
      return;
    const entries = this.routes.get(route) ?? [];
    const responseId = row.response_id ? digest(row.response_id) : '';
    if (!entries.some((e) => e.line === line && e.at === at && e.responseId === responseId))
      entries.push({
        line,
        at,
        responseId,
        effort:
          typeof row.effort === 'string' && /^[a-z_-]{1,24}$/i.test(row.effort)
            ? row.effort.toLowerCase()
            : '',
        reasoning:
          typeof row.reasoning === 'number' && Number.isFinite(row.reasoning) && row.reasoning >= 0
            ? row.reasoning
            : undefined,
      });
    this.routes.set(route, entries);
  }
  summary(line: string) {
    return this.summaries.get(line);
  }
  async stop() {
    this.stopped = true;
    await this.pending;
  }
  poll(eligible: (line: string) => boolean) {
    const eligibility = new Map<string, boolean>();
    if (!this.pending)
      this.pending = this.scan((line) => {
        if (!eligibility.has(line)) eligibility.set(line, eligible(line));
        return eligibility.get(line)!;
      })
        .catch(() => {
          this.status = 'error';
        })
        .finally(() => {
          this.pending = undefined;
        });
    return this.pending;
  }
  private async scan(eligible: (line: string) => boolean) {
    const now = this.now(),
      start = now - DAY;
    for (const [route, items] of this.routes) {
      const live = items.filter((i) => i.at >= start);
      if (live.length) this.routes.set(route, live);
      else this.routes.delete(route);
    }
    // A mode change invalidates only the files for the affected lines.
    for (const [file, item] of this.seen)
      if (item.at < start || (item.line && item.included !== eligible(item.line)))
        this.seen.delete(file);
    for (const [id, r] of this.records)
      if (r.at < start || !eligible(r.line)) this.records.delete(id);
    if (this.stopped) return;
    const dirs = await readdir(this.root, { withFileTypes: true }).catch((e) => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    const today = new Date(now).toISOString().slice(0, 10);
    const since = new Date(start).toISOString().slice(0, 10);
    const days = dirs.filter(
      (d) =>
        d.isDirectory() && /^\d{4}-\d\d-\d\d$/.test(d.name) && d.name >= since && d.name <= today,
    );
    if (!days.length) {
      this.seen.clear();
      this.records.clear();
      this.refresh();
      this.status = 'missing';
      return;
    }
    if (![...this.routes.values()].some((routes) => routes.some((r) => eligible(r.line)))) {
      this.refresh();
      this.status = 'ready';
      return;
    }
    this.status = 'reading';
    let errors = false,
      n = 0;
    for (const day of days) {
      const dir = join(this.root, day.name);
      const files = await readdir(dir, { withFileTypes: true });
      for (const f of files.reverse()) {
        if (this.stopped) return;
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        const path = join(dir, f.name);
        if (this.seen.has(path)) continue;
        if (++n % 32 === 0) await Bun.sleep(1);
        try {
          const info = await lstat(path);
          if (!info.isFile() || info.size > LIMIT) {
            errors = true;
            continue;
          }
          const a = JSON.parse(await readFile(path, 'utf8'));
          const call = a?.call,
            at = Date.parse(call?.time);
          if (!call?.route || !(at >= start)) {
            this.seen.set(path, { at: now });
            continue;
          }
          const matches = this.routes
            .get(call.route)
            ?.filter(
              (r) =>
                splitLine(r.line)?.provider === call.provider &&
                Math.abs(r.at - at) < 1000 &&
                (!r.responseId ||
                  !call.usage?.response_id ||
                  digest(call.usage.response_id) === r.responseId),
            );
          if (matches?.length !== 1) {
            // The archive can reach disk before the corresponding usage line.
            if (info.mtimeMs < now - 60000) this.seen.set(path, { at: now });
            continue;
          }
          const { line, effort, reasoning } = matches[0];
          const included = eligible(line);
          if (included) {
            const id = JSON.stringify([line, at, call.route]);
            const evidence = inspectArchive(a, splitLine(line)!.model);
            evidence.reasoning ??= reasoning ?? null;
            this.records.set(id, { written: info.mtimeMs, at, line, effort, ...evidence });
          }
          this.seen.set(path, { at: now, line, included });
        } catch {
          errors = true;
        }
      }
    }
    this.refresh();
    this.status = errors ? 'error' : 'ready';
  }
  private refresh() {
    const grouped = new Map<string, Row[]>(),
      bySig = new Map<string, Row>(),
      repeats = new Set<Row>();
    for (const r of [...this.records.values()].sort((a, b) => a.at - b.at)) {
      let group = grouped.get(r.line);
      if (!group) grouped.set(r.line, (group = []));
      group.push(r);
      if (!r.complete) continue;
      for (const key of r.signatures) {
        const prior = bySig.get(key);
        if (prior && (!r.responseId || prior.responseId !== r.responseId)) repeats.add(r);
        else if (!prior) bySig.set(key, r);
      }
    }
    this.summaries.clear();
    for (const [line, items] of grouped) {
      this.summaries.set(line, summarize(items, repeats));
      if (!this.slots) continue;
      // Checkpoint complete batches by archive write time, not request start time.
      const batches = new Map<number, Row[]>();
      for (const item of items) {
        const start = slotStart(item.at);
        if (item.written <= (this.slots.get(line, start)?.observedThrough ?? -1)) continue;
        const batch = batches.get(start) ?? [];
        batch.push(item);
        batches.set(start, batch);
      }
      for (const [start, batch] of batches) {
        const summary = summarize(batch, repeats);
        const counts = {} as ObservedCounts;
        for (const key of observationKeys) counts[key] = summary[key];
        this.slots.addObserved(
          line,
          start,
          batch.reduce((max, r) => Math.max(max, r.written), 0),
          counts,
        );
      }
    }
    void this.slots?.flush();
  }
}

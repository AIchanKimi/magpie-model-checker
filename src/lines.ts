import type { AdminGroup, AdminProvider } from './magpie-admin';

/**
 * A line is one key (or signed-in account) of a provider serving one model:
 * what is watched, checked and quarantined. Keys of one relay can sit in
 * different upstream groups, so each is its own line. `ref` is how Magpie's
 * account-model lists name it: a key's id, or an account's login lowercased.
 */
export const lineKey = (provider: string, ref: string, model: string) =>
  `${provider}/${ref}/${model}`;

/** The key or account a usage row went through, as `lineKey` takes it. */
export function refOf(row: { providerKeyId?: unknown; providerAccount?: unknown }): string {
  if (typeof row.providerKeyId === 'string' && row.providerKeyId.trim())
    return row.providerKeyId.trim();
  if (typeof row.providerAccount === 'string' && row.providerAccount.trim())
    return row.providerAccount.trim().toLowerCase();
  return '';
}

/** Vendor ids differ in punctuation ("claude-opus-5.5" and "-5-5"). */
export function normalizeModel(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replaceAll('.', '-')
    .replaceAll('_', '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function sameModel(a: string, b: string): boolean {
  return normalizeModel(a) === normalizeModel(b);
}

/** Tags relays append to a model's own id ("claude-opus-5-5-max",
 * "claude-haiku-4-5-20251001"): a reasoning tier or a release date. */
const VARIANT_SUFFIX = /-(max|xhigh|high|medium|low|minimal|thinking|\d{8})$/;

/** The reference model a line claims to be: its own id when the bank has
 * it, else that id with trailing tier or date tags taken off one by one. */
export function claimedModel(model: string, bank: { has(id: string): boolean }): string | null {
  let id = normalizeModel(model);
  while (id) {
    if (bank.has(id)) return id;
    const next = id.replace(VARIANT_SUFFIX, '');
    if (next === id) return null;
    id = next;
  }
  return null;
}

export interface LineParts {
  provider: string;
  ref: string;
  model: string;
}

/** provider and ref never hold a slash; a model id may. */
export function splitLine(line: string): LineParts | null {
  const first = line.indexOf('/');
  if (first <= 0) return null;
  const second = line.indexOf('/', first + 1);
  if (second <= first + 1 || second >= line.length - 1) return null;
  return {
    provider: line.slice(0, first),
    ref: line.slice(first + 1, second),
    model: line.slice(second + 1),
  };
}

/** `provider/model`, as routing groups and the gateway's catalog name a line. */
export const routeOf = (parts: LineParts) => `${parts.provider}/${parts.model}`;

/**
 * Quarantine plan for one key's (or account's) model: the key's allow list
 * without the model, or, when the model is all it served, the key off. The
 * provider's other keys and the key's other models are left alone. The
 * snapshot keeps what the key served before, so a pass puts it back exactly.
 */
export interface AllowSnapshot {
  /** The key's or account's ref, as the management API takes it. */
  ref: string;
  /** Its allow list before the incident; null when it served every model. */
  allow: string[] | null;
}

export interface QuarantinePlan {
  /** model: the allow list narrowed; key: the key (or account) switched off. */
  kind: 'model' | 'key';
  snapshot: AllowSnapshot;
  /** The allow list to write, for `model`. */
  allow: string[];
  /** The key does not serve the model already: nothing needs writing. */
  alreadyOff: boolean;
}

const unique = (values: string[]) => [...new Set(values.filter(Boolean))];

/** The allow list Magpie keeps for a ref, undefined when it serves every model. */
export function allowOf(provider: AdminProvider, ref: string): string[] | undefined {
  const list = provider.accountModels?.[ref.toLowerCase()] ?? provider.accountModels?.[ref];
  return list && list.length ? list : undefined;
}

/**
 * `served` is what the key can be asked for now (Magpie's accounts list),
 * the base of an allow list for a key that served every model.
 */
export function planQuarantine(
  provider: AdminProvider,
  ref: string,
  model: string,
  served: string[] = [],
): QuarantinePlan {
  const current = allowOf(provider, ref);
  const snapshot: AllowSnapshot = { ref, allow: current ? [...current] : null };
  if (current && !current.some((id) => sameModel(id, model)))
    return { kind: 'model', snapshot, allow: current, alreadyOff: true };
  const base = current ?? unique([...served, ...(provider.models || []).map((item) => item.id)]);
  const allow = base.filter((id) => !sameModel(id, model));
  return { kind: allow.length ? 'model' : 'key', snapshot, allow, alreadyOff: false };
}

/** The picker's list for a provider, so a model the vendor adds later is not taken for one removed. */
export function offeredOf(provider: AdminProvider, ...more: string[]) {
  return unique([
    ...(provider.models || []).map((item) => item.id),
    ...Object.values(provider.accountModels || {}).flat(),
    ...more,
  ]);
}

type GroupLike = Pick<AdminGroup, 'id' | 'ref' | 'members' | 'matched'>;

function groupRefs(group: GroupLike): string[] {
  return unique([
    group.id,
    group.ref || '',
    group.ref ? group.ref.replace(/^group\//, '') : '',
    `group/${group.id}`,
  ]);
}

export function groupIndex(groups: GroupLike[]): Map<string, GroupLike> {
  const index = new Map<string, GroupLike>();
  for (const group of groups)
    for (const key of groupRefs(group)) index.set(key.toLowerCase(), group);
  return index;
}

/** Every provider/model a group reaches, nested groups included (keys are not named). */
export function groupMembers(
  group: GroupLike,
  index: Map<string, GroupLike>,
  seen = new Set<string>(),
): string[] {
  if (seen.has(group.id)) return [];
  seen.add(group.id);
  const out: string[] = [];
  for (const raw of [...(group.members || []), ...(group.matched || [])]) {
    const member = String(raw);
    const nested = index.get(member.toLowerCase());
    if (nested || /^(group|auto)\//i.test(member)) {
      if (nested) out.push(...groupMembers(nested, index, seen));
      continue;
    }
    const at = member.indexOf(':');
    out.push(at > 0 ? member.slice(0, at) : member);
  }
  return unique(out);
}

/** A group is dead only when every member it reaches is quarantined. */
export function groupIsDead(
  group: GroupLike,
  index: Map<string, GroupLike>,
  quarantined: (line: string) => boolean,
): { dead: boolean; members: string[] } {
  const members = groupMembers(group, index);
  return { dead: members.length > 0 && members.every(quarantined), members };
}

/** The groups that reach a line's provider/model. */
export function groupsUsing(
  groups: GroupLike[],
  line: string,
): { group: GroupLike; members: string[] }[] {
  const parts = splitLine(line);
  if (!parts) return [];
  const route = routeOf(parts);
  const index = groupIndex(groups);
  return groups
    .map((group) => ({ group, members: groupMembers(group, index) }))
    .filter((item) => item.members.some((member) => sameModel(member, route)));
}

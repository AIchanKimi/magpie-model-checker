import type { AdminGroup, AdminProvider } from './magpie-admin';

/** A line is one provider serving one model: what an incident quarantines. */
export const lineKey = (provider: string, model: string) => `${provider}/${model}`;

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

export function splitLine(line: string): { provider: string; model: string } | null {
  const at = line.indexOf('/');
  if (at <= 0 || at >= line.length - 1) return null;
  return { provider: line.slice(0, at), model: line.slice(at + 1) };
}

/**
 * Quarantine plan for a provider/model. Model level narrows each account or key
 * to every model but the bad one; the provider is switched off only when that
 * would leave nothing served. `snapshots` keep what the account served before,
 * so a passing retest can put it back exactly.
 */
export interface AllowSnapshot {
  /** The account's or key's ref, as the management API takes it. */
  ref: string;
  /** Its allow list before the incident; null when it served every model. */
  allow: string[] | null;
}

export interface QuarantinePlan {
  kind: 'model' | 'provider';
  snapshots: AllowSnapshot[];
  updates: { ref: string; allow: string[] }[];
  /** The model was already off for every account; nothing needs writing. */
  alreadyOff: boolean;
}

const unique = (values: string[]) => [...new Set(values.filter(Boolean))];

function accountRefs(provider: AdminProvider): string[] {
  const keys = (provider.keyList || []).filter((key) => key.on !== false).map((key) => key.id);
  const refs = [
    ...keys,
    // Subscription accounts: the active one, every sign-in Magpie remembers,
    // and any account the user already narrowed (accountModels). A model
    // stays reachable through any account that was left alone, so all of
    // them are narrowed.
    ...(provider.account?.user ? [provider.account.user] : []),
    ...(provider.account?.logins || []).flatMap((login) => (login.user ? [login.user] : [])),
    ...Object.keys(provider.accountModels || {}),
  ];
  // accountModels keys are lowercase; keep the first spelling of each ref.
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = ref.trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function planQuarantine(provider: AdminProvider, model: string): QuarantinePlan {
  const refs = accountRefs(provider);
  if (!refs.length || provider.off) {
    return { kind: 'provider', snapshots: [], updates: [], alreadyOff: Boolean(provider.off) };
  }
  const offered = unique([
    ...(provider.models || []).map((item) => item.id),
    model,
    ...Object.values(provider.accountModels || {}).flat(),
  ]);
  const snapshots: AllowSnapshot[] = [];
  const updates: { ref: string; allow: string[] }[] = [];
  for (const ref of refs) {
    const current = provider.accountModels?.[ref.toLowerCase()];
    const serves =
      current === undefined || current.length === 0 || current.some((id) => sameModel(id, model));
    if (!serves) continue;
    // An empty allow list means every model; Magpie deletes the entry rather
    // than storing [], but treat both as "served every model".
    const snapshot = current === undefined || current.length === 0 ? null : [...current];
    const allow = (snapshot ?? offered).filter((id) => !sameModel(id, model));
    if (!allow.length) return { kind: 'provider', snapshots: [], updates: [], alreadyOff: false };
    snapshots.push({ ref, allow: snapshot });
    updates.push({ ref, allow });
  }
  return {
    kind: 'model',
    snapshots,
    updates,
    alreadyOff: updates.length === 0,
  };
}

/** What a passing retest (or a manual release) writes back. */
export function planRestore(snapshots: AllowSnapshot[]): { ref: string; allow: string[] }[] {
  return snapshots.map(({ ref, allow }) => ({ ref, allow: allow ? [...allow] : [] }));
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

/** Every provider/model a group reaches, nested groups included. */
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

export function groupsUsing(
  groups: GroupLike[],
  line: string,
): { group: GroupLike; members: string[] }[] {
  const index = groupIndex(groups);
  return groups
    .map((group) => ({ group, members: groupMembers(group, index) }))
    .filter((item) => item.members.some((member) => sameModel(member, line)));
}

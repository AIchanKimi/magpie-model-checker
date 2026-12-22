/**
 * Whether a reply's model is another model than the one asked for: Magpie's
 * rules first taken from Magpie's internal/usage/served.go (Swapped,
 * SameSpelled, ListedAs, RelayRenamed, VendorAlias, RegionTail, ServingName,
 * GroupRouted) at magpie 77d425a (2026-12-11), now kept here on their own and
 * not followed upstream. The tests pin the cases.
 * Magpie also reads the name a provider's wires send a model under
 * (provider.SentNameIn); the usage log does not carry it, so the model
 * asked for stands in.
 */

const VERSION_TAIL =
  /(?:[-_@:](?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2}|\d{6,8}|\d{3,4}|v\d+:\d+|latest|preview|exp))+$/;
const VENDOR_DOT =
  /^(?:(?:global|us-gov|[a-z]{2,4})\.)?(?:anthropic|amazon|meta|mistral|cohere|ai21|deepseek|qwen|openai|google|moonshotai|moonshot|minimax|nvidia|writer|xai|zai)\./;
const CONTEXT_TAIL = /\[[^\]]*\]$/;
const WINDOW_TAIL = /@\d+[km]?$/;
const REGION_TAIL = /[-_](?:sg|us|eu|cn|intl|global)$/;
const GROK_BUILD = /^grok-[0-9][0-9.]*(-build)(?:-|$)/;
const VMC_POINT = /(\d)p(\d)/g;
/** antigravityEffortWords, longest first. */
const EFFORT_WORDS = ['extra-high', 'extra-low', 'xhigh', 'minimal', 'low', 'medium', 'high'];
/** vendorAlias: names a vendor's docs give one model, squashed. */
const VENDOR_ALIAS: Record<string, string> = { deepseekflash: 'deepseekv41flash' };

/** bareModel: the name without maker, path, version, context or case. */
export function bareModel(model: string) {
  let id = model.trim().toLowerCase().replace(CONTEXT_TAIL, '').replace(WINDOW_TAIL, '');
  const slash = id.lastIndexOf('/');
  if (slash >= 0) id = id.slice(slash + 1);
  id = id.replace(VENDOR_DOT, '');
  const tail = VERSION_TAIL.exec(id);
  if (tail && tail.index > 0) id = id.slice(0, tail.index);
  return id;
}

/** squash: a bare name without its separators. */
export const squash = (id: string) => id.replace(/[.\-_ ]/g, '');

/** EffortFamily: the model an id with an effort word after it is a level of. */
export function effortFamily(id: string) {
  for (const word of EFFORT_WORDS)
    if ((id.endsWith(`-${word}`) || id.endsWith(`_${word}`)) && id.length > word.length + 1)
      return id.slice(0, -(word.length + 1));
  return id;
}

/** SameSpelled: the same name in other separators or case. */
export function sameSpelled(sent: string, served: string) {
  const a = squash(bareModel(sent));
  return a !== '' && a === squash(bareModel(served));
}

/** RegionTail: one of the two is the other at a region's deployment. */
export function regionTail(sent: string, served: string) {
  const a = bareModel(sent);
  const b = bareModel(served);
  if (!a || !b) return false;
  const ra = a.replace(REGION_TAIL, '');
  const rb = b.replace(REGION_TAIL, '');
  return (ra !== a) !== (rb !== b) && ra !== '' && squash(ra) === squash(rb);
}

/** VendorAlias: a vendor's documented alias, either way. */
export function vendorAlias(sent: string, served: string) {
  const a = squash(bareModel(sent));
  const b = squash(bareModel(served));
  if (!a || !b) return false;
  return VENDOR_ALIAS[a] === b || VENDOR_ALIAS[b] === a;
}

/** RelayRenamed: the name sent is the served one with a relay's word in front. */
export function relayRenamed(sent: string, served: string) {
  const a = bareModel(sent);
  const b = squash(bareModel(served));
  if (!b || !/[0-9]/.test(b) || !/\p{L}/u.test(b)) return false;
  for (let index = 1; index < a.length; index++)
    if (a[index - 1] === '-' && squash(a.slice(index)) === b) return true;
  return false;
}

/** GeminiDeployment: a Gemini model's name with one letter after it. */
function geminiDeployment(model: string): string | null {
  const index = model.lastIndexOf('-');
  if (index < 0 || model.length - index !== 2) return null;
  const letter = model[index + 1];
  if (letter < 'a' || letter > 'z') return null;
  const base = model.slice(0, index);
  if (!base.startsWith('gemini-') || base.length === 'gemini-'.length) return null;
  return base;
}

function geminiServing(sent: string, served: string) {
  const a = squash(bareModel(effortFamily(bareModel(sent))));
  const b = geminiDeployment(bareModel(served));
  return b !== null && a.startsWith('gemini') && squash(b) === a;
}

function grokServing(sent: string, served: string) {
  const a = squash(bareModel(effortFamily(bareModel(sent))));
  const b = bareModel(served);
  const match = GROK_BUILD.exec(b);
  if (!match || !a.startsWith('grok')) return false;
  const at = match.index + match[0].indexOf(match[1]);
  return squash(b.slice(0, at) + b.slice(at + match[1].length)) === a;
}

function clineServing(sent: string, served: string) {
  let name = served.trim().toLowerCase();
  if (!name.startsWith('vmc/') || !sent.toLowerCase().includes('cline-pass/')) return false;
  const a = squash(bareModel(sent));
  if (!a) return false;
  name = name.slice('vmc/'.length).replace(VMC_POINT, '$1.$2');
  if (name.startsWith('cw-')) name = name.slice(3);
  const cut = (suffix: string) => (name.endsWith(suffix) ? name.slice(0, -suffix.length) : name);
  return [name, cut('-fallbacks'), cut('-contributor-fallbacks')].some(
    (item) => squash(bareModel(item)) === a,
  );
}

/** ServingName: the vendor's own name for the deployment serving the model. */
export function servingName(sent: string, served: string) {
  return geminiServing(sent, served) || grokServing(sent, served) || clineServing(sent, served);
}

/** GroupRouted: another magpie's routing group answered by the member it picked. */
export function groupRouted(sent: string, served: string) {
  const id = sent.trim();
  return served.trim() !== '' && (id.startsWith('group/') || id.startsWith('auto/'));
}

// A deployment can add the effort to either side of a dated or regional id.
// Keep explicit, different tiers distinct; "max" can also be a real model name.
function effortAlias(a: string, b: string) {
  const strip = (id: string) => {
    const regional = id.replace(REGION_TAIL, '');
    const family = /^claude[-_]/.test(regional)
      ? effortFamily(regional.replace(/[-_](?:max|thinking)$/, ''))
      : effortFamily(regional);
    return { base: bareModel(family), tagged: family !== regional };
  };
  const left = strip(a),
    right = strip(b);
  return (
    left.tagged !== right.tagged &&
    (sameSpelled(left.base, right.base) ||
      vendorAlias(left.base, right.base) ||
      regionTail(left.base, right.base))
  );
}

/** Swapped: served is another model than sent, however dated, pinned or prefixed. */
export function swapped(sent: string, served: string) {
  const a = bareModel(sent);
  const b = bareModel(served);
  return (
    a !== '' &&
    b !== '' &&
    squash(a) !== squash(b) &&
    a !== 'auto' &&
    !effortAlias(a, b) &&
    !groupRouted(sent, served) &&
    !servingName(sent, served) &&
    !relayRenamed(sent, served) &&
    !vendorAlias(sent, served) &&
    !regionTail(sent, served)
  );
}

/**
 * ListedAs: served is the name the provider's own model list gives the
 * model asked for (Magpie's provider list, `name` by model id).
 */
export function listedAs(names: Record<string, string> | undefined, model: string, served: string) {
  const name = names?.[model];
  return Boolean(name) && name !== model && sameSpelled(name!, served);
}

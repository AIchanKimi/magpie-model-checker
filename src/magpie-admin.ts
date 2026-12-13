/**
 * The management API at /v1/magpie/admin/ takes a gateway key with Admin.
 * It refuses browser-origin requests; this module is the script side.
 */

export interface AdminKey {
  id: string;
  name?: string;
  masked?: string;
  active?: boolean;
  on?: boolean;
  offUntil?: string;
  /** The gateway's rest on the key: provider.KeyRest, with the routing Rest's model and error. */
  rest?: AdminKeyRest;
}

export interface AdminKeyRest {
  why: string;
  status: number;
  until: string;
  by?: string;
  key?: string;
  model?: string;
  error?: string;
  probed?: boolean;
}

export interface AdminProviderModel {
  id: string;
  name?: string;
  /** Magpie's own flag, not this plugin's archive. */
  hidden?: boolean;
  /** Ticked in the provider's model list. */
  on?: boolean;
}

export interface AdminProvider {
  id: string;
  name?: string;
  host?: string;
  off?: boolean;
  offUntil?: string;
  models?: AdminProviderModel[];
  keyList?: AdminKey[];
  account?: {
    user?: string;
    name?: string;
    email?: string;
    /** Every sign-in Magpie remembers for the agent, the active one included. */
    logins?: AdminLogin[];
  };
  accountModels?: Record<string, string[]>;
  unlisted?: boolean;
  noModels?: boolean;
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  /** Base of a decision API: Magpie's internal routing judge, not a conversation model. */
  decide?: string;
}

/** Magpie's Provider.DecideOnly: a decision API with no conversation endpoint. */
export const decideOnly = (provider: AdminProvider) =>
  Boolean(provider.decide) &&
  !provider.chat &&
  !provider.responses &&
  !provider.anthropic &&
  !provider.gemini;

export interface AdminLogin {
  /** The agent the login is of ("codex", "plugin:opendesign"), as login/off takes it. */
  agent?: string;
  user?: string;
  on?: boolean;
  lapsed?: string;
}

/**
 * One key or signed-in account of a provider, as Magpie's accounts list
 * (/v1/magpie/accounts?models=1) tells it: never the key itself.
 */
export interface AccountEntry {
  provider: string;
  providerName?: string;
  /** A key's fingerprint, or a login's id. */
  id: string;
  /** "<provider>/<id>": what X-Magpie-Account takes to pin a request to it. */
  pin: string;
  kind: 'key' | 'account';
  /** The user's name for it, an account's email, or a masked key. */
  label: string;
  user?: string;
  plan?: string;
  /** Routing may send to it: the provider and it are both on. */
  on: boolean;
  /** Every model it can be asked for now, its allow list applied. */
  models?: string[];
}

/** The ref a line and an account-model list name an entry by. */
export const entryRef = (entry: Pick<AccountEntry, 'kind' | 'id' | 'user'>) =>
  entry.kind === 'account' ? (entry.user || entry.id).toLowerCase() : entry.id;

export interface AdminGroup {
  id: string;
  name?: string;
  ref?: string;
  members?: string[];
  matched?: string[];
  ready?: boolean;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class MagpieAdmin {
  readonly url: string;
  constructor(
    url: string,
    private readonly key = '',
    private readonly timeoutMs = 8000,
  ) {
    this.url = url.replace(/\/+$/, '');
  }

  get enabled() {
    return Boolean(this.key);
  }

  redact(message: unknown) {
    const text = errorText(message);
    return (this.key ? text.replaceAll(this.key, '[redacted]') : text).slice(0, 500);
  }

  private async call<T>(path: string, init: RequestInit = {}, base = 'admin/'): Promise<T> {
    if (!this.key) throw new Error('The management API needs a gateway key with Admin.');
    let response: Response;
    try {
      response = await fetch(`${this.url}/v1/magpie/${base}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${this.key}`,
          'content-type': 'application/json',
          ...(init.headers || {}),
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      throw new Error(this.redact(`Magpie management API ${path}: ${errorText(error)}`));
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text);
        detail = String(parsed?.error?.message || parsed?.error || parsed?.message || detail);
      } catch {
        /* the body was not JSON */
      }
      throw new Error(
        this.redact(`Magpie management API ${path} HTTP ${response.status}: ${detail}`),
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`Magpie management API ${path} returned non-JSON.`);
    }
  }

  /** Every key and account of every provider, with the models each can be asked for. */
  async accounts(): Promise<AccountEntry[]> {
    const data = await this.call<{ data?: AccountEntry[] }>('accounts?models=1', {}, '');
    return Array.isArray(data.data)
      ? data.data.map((entry) => ({
          ...entry,
          models: Array.isArray(entry.models)
            ? entry.models.filter((item): item is string => typeof item === 'string')
            : undefined,
        }))
      : [];
  }

  async providers(): Promise<AdminProvider[]> {
    const data = await this.call<{ providers?: AdminProvider[] }>('providers');
    return Array.isArray(data.providers) ? data.providers : [];
  }

  async groups(): Promise<AdminGroup[]> {
    const data = await this.call<{ groups?: AdminGroup[] }>('routing-groups');
    return Array.isArray(data.groups) ? data.groups : [];
  }

  /** Off for `hours`, then on again by Magpie itself. */
  async providerOff(id: string, hours: number): Promise<void> {
    await this.call('provider/off', {
      method: 'POST',
      body: JSON.stringify({ id, hours }),
    });
  }

  async providerOn(id: string): Promise<void> {
    await this.call('provider/on', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
  }

  /** One key off for `hours` (Magpie turns it on again), or until turned on. Refused for a provider's only key. */
  async keyOff(id: string, ref: string, hours: number): Promise<void> {
    await this.call('keys/off', { method: 'POST', body: JSON.stringify({ id, ref, hours }) });
  }

  async keyOn(id: string, ref: string): Promise<void> {
    await this.call('keys/on', { method: 'POST', body: JSON.stringify({ id, ref }) });
  }

  /** One signed-in account off for `hours`, by its agent and login. */
  async loginOff(agent: string, user: string, hours: number): Promise<void> {
    await this.call('login/off', { method: 'POST', body: JSON.stringify({ agent, user, hours }) });
  }

  async loginOn(agent: string, user: string): Promise<void> {
    await this.call('login/on', { method: 'POST', body: JSON.stringify({ agent, user }) });
  }

  /**
   * The models one account or key serves alone. An empty allow list means every
   * model, so a model is excluded by sending all the others. `offered` is the
   * picker's list, kept so a model the vendor adds later is not mistaken for one
   * the user removed.
   */
  async setAccountModels(
    id: string,
    account: string,
    allow: string[],
    offered: string[],
  ): Promise<void> {
    await this.call('provider/accountmodels', {
      method: 'POST',
      body: JSON.stringify({ id, account, allow, offered }),
    });
  }
}

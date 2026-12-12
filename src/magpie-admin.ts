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
}

export interface AdminProviderModel {
  id: string;
  name?: string;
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
  user?: string;
  on?: boolean;
  lapsed?: string;
}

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

  /**
   * How many of a line's replies on one day Magpie's usage ledger counts as
   * naming another model than the one asked for (served.go Swapped, which
   * forgives aliases, relay renames and group routing). `day` is YYYY-MM-DD
   * in this computer's zone, as the ledger reads it.
   */
  async swapped(provider: string, model: string, day: string): Promise<number> {
    const query = new URLSearchParams({ period: '7d', day, provider, model });
    const data = await this.call<{
      provider_speeds?: { provider?: string; model?: string; swapped?: number }[];
    }>(`requests?${query}`, {}, 'usage/');
    return (data.provider_speeds || [])
      .filter((item) => item.provider === provider)
      .reduce((sum, item) => sum + (Number(item.swapped) || 0), 0);
  }
}

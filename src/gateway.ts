import type { Model } from './types';
import { boundedText } from './http';
export class Gateway {
  constructor(
    readonly url: string,
    private key = '',
  ) {}
  headers(extra: Record<string, string> = {}) {
    return {
      'content-type': 'application/json',
      ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
      ...extra,
    };
  }
  redact(message: unknown) {
    return String(message instanceof Error ? message.message : message)
      .replaceAll(this.key || '\u0000', '[redacted]')
      .slice(0, 500);
  }
  async catalog(): Promise<{ models: Model[] }> {
    const res = await fetch(`${this.url}/v1/models`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Magpie model catalog returned HTTP ${res.status}.`);
    }
    const data = JSON.parse(await boundedText(res, 4 * 1024 * 1024)) as {
      data?: Record<string, any>[];
    };
    const models = (data.data || [])
      .filter((m) => {
        if (typeof m.id !== 'string' || !m.id.includes('/') || m.id.startsWith('group/'))
          return false;
        if (/^(embedding|image|audio)(_|$)/.test(m.type || '')) return false;
        if (Array.isArray(m.modalities?.output) && !m.modalities.output.includes('text'))
          return false;
        const native = Array.isArray(m.native_endpoints) ? m.native_endpoints : [];
        return (
          !native.length ||
          !native.every(
            (endpoint: unknown) =>
              typeof endpoint === 'string' && /\/(images|embeddings|audio)\b/.test(endpoint),
          )
        );
      })
      .map((m) => ({
        id: m.id,
        name: String(m.display_name || m.name || m.id),
        provider: m.id.split('/')[0],
        efforts: (Array.isArray(m.reasoning_levels)
          ? m.reasoning_levels
          : (m.supported_reasoning_levels || []).map((v: any) => v.effort)
        ).filter((v: unknown) => typeof v === 'string'),
        nativeEndpoints: Array.isArray(m.native_endpoints)
          ? m.native_endpoints.filter((v: unknown) => typeof v === 'string')
          : [],
      }));
    return { models };
  }
}

import { homedir } from 'node:os';
import { join } from 'node:path';
/** Out of the way of the ports dev servers and other Magpie pages take. */
export const DEFAULT_PORT = 47388;

export interface Options {
  port?: number;
  gateway?: string;
  apiKey?: string;
  adminKey?: string;
  dataDir?: string;
  usagePath?: string;
  bankSource?: string;
  /** Check the reference data for updates on a timer (off in tests). */
  bankCheck?: boolean;
  uiDir?: string;
  notify?: boolean;
  periodicMinutes?: number;
  quarantineMinutes?: number;
}
export function options(
  input: Options = {},
): Required<Omit<Options, 'bankSource' | 'uiDir'>> & Pick<Options, 'bankSource' | 'uiDir'> {
  const addr = process.env.MAGPIE_ADDR?.replace(/^(0\.0\.0\.0|\[::\]):/, '127.0.0.1:');
  const gateway = (
    input.gateway ||
    process.env.MAGPIE_FINGERPRINT_GATEWAY ||
    (addr ? `http://${addr}` : 'http://127.0.0.1:3425')
  ).replace(/\/+$/, '');
  const url = new URL(gateway);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  )
    throw new Error(
      'Gateway must be an HTTP(S) origin without credentials, path, query or fragment.',
    );
  const port = Number(
    input.port === undefined || (input.port as unknown) === ''
      ? process.env.MAGPIE_FINGERPRINT_PORT || DEFAULT_PORT
      : input.port,
  );
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid service port.');
  const positive = (value: number | undefined, fallback: number) =>
    Number.isFinite(value) && Number(value) > 0 ? Number(value) : fallback;
  return {
    port,
    gateway,
    apiKey: input.apiKey || process.env.MAGPIE_FINGERPRINT_API_KEY || '',
    adminKey: input.adminKey || process.env.MAGPIE_FINGERPRINT_ADMIN_KEY || '',
    dataDir:
      input.dataDir ||
      process.env.MAGPIE_FINGERPRINT_DATA_DIR ||
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'fingerprint'),
    usagePath:
      input.usagePath ||
      process.env.MAGPIE_FINGERPRINT_USAGE ||
      join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'usage.jsonl'),
    bankSource: input.bankSource || process.env.MAGPIE_FINGERPRINT_BANK_SOURCE,
    bankCheck: input.bankCheck ?? true,
    uiDir: input.uiDir,
    notify: input.notify ?? process.env.MAGPIE_FINGERPRINT_NOTIFY !== 'off',
    periodicMinutes: positive(
      input.periodicMinutes ?? Number(process.env.MAGPIE_FINGERPRINT_CHECK_MINUTES),
      15,
    ),
    quarantineMinutes: positive(
      input.quarantineMinutes ?? Number(process.env.MAGPIE_FINGERPRINT_QUARANTINE_MINUTES),
      30,
    ),
  };
}

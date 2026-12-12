import { stat } from 'node:fs/promises';

/** The fields this plugin reads from one line of ~/.config/magpie/usage.jsonl. */
export interface UsageRow {
  route_id?: number;
  t?: string;
  agent?: string;
  provider?: string;
  host?: string;
  providerKeyId?: string;
  providerAccount?: string;
  /** The gateway key the caller used, when it used one. */
  callerKeyId?: string;
  model?: string;
  req?: string;
  served?: string;
  in?: number;
  out?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
  effort?: string;
  /** The service tier asked for, sent, and the one the reply said it ran at. */
  tier_asked?: string;
  tier_sent?: string;
  tier_served?: string;
  ms?: number;
  ttft_ms?: number;
  first_text_ms?: number;
  first_reasoning_ms?: number;
  flow_ms?: number;
  status?: number;
  err?: string;
  err_type?: string;
  rejected?: boolean;
  handed_on?: boolean;
  reasoning_hidden?: boolean;
  cache_unknown?: boolean;
  tries?: number;
  /** Set for a call Magpie did not make itself: "reported", "search", "probe"… */
  source?: string;
  kind?: string;
  response_id?: string;
  session?: string;
  ep?: string;
  client_ip?: string;
}

const BATCH = 8 * 1024 * 1024;

/**
 * Incremental reader for the gateway's JSONL log. It remembers the byte offset
 * and the file's inode: a rotated or truncated file starts over, and a line
 * still being written waits for its newline.
 */
export class UsageTail {
  offset = 0;
  inode = 0;
  lines = 0;
  private ready = false;

  constructor(
    readonly path: string,
    private readonly onRows: (rows: UsageRow[]) => void,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  async poll(): Promise<number> {
    let info;
    try {
      info = await stat(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      this.onError(error);
      return 0;
    }
    if (!info.isFile()) return 0;
    if (!this.ready || info.ino !== this.inode || info.size < this.offset) {
      this.offset = 0;
      this.inode = info.ino;
      this.ready = true;
    }
    if (info.size === this.offset) return 0;
    let rows = 0;
    try {
      while (this.offset < info.size) {
        const end = Math.min(this.offset + BATCH, info.size);
        const bytes = new Uint8Array(
          await Bun.file(this.path).slice(this.offset, end).arrayBuffer(),
        );
        let last = -1;
        for (let index = bytes.length - 1; index >= 0; index--)
          if (bytes[index] === 10) {
            last = index;
            break;
          }
        // A chunk with no newline is one unfinished line; wait for more.
        if (last < 0) break;
        const text = new TextDecoder().decode(bytes.subarray(0, last + 1));
        this.offset += last + 1;
        if (end === info.size && last === bytes.length - 1) this.offset = info.size;
        const parsed: UsageRow[] = [];
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line) as UsageRow;
            if (row && typeof row === 'object') parsed.push(row);
          } catch {
            /* A damaged line never stops the tail. */
          }
        }
        this.lines += parsed.length;
        rows += parsed.length;
        if (parsed.length) this.onRows(parsed);
        if (this.offset >= info.size) break;
      }
    } catch (error) {
      this.onError(error);
    }
    return rows;
  }

  reset() {
    this.offset = 0;
    this.inode = 0;
    this.ready = false;
    this.lines = 0;
  }
}

// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * Program Status Protocol (OSC 7501) parser and per-terminal record tracker.
 *
 * Implements the open OSC 7501 specification (`ESC ] 7501 ; key=val:... ST`)
 * so CLI tools and coding agents can explicitly report `idle`, `working`,
 * `blocked`, `done`, or `error` along with progress, app name, and base64
 * UTF-8 messages/titles without fragile screen scraping.
 */

export type Osc7501State = 'idle' | 'working' | 'blocked' | 'done' | 'error';

export interface IOsc7501Record {
  id: string;
  state: Osc7501State;
  kind?: string;
  app?: string;
  msg?: string;
  title?: string;
  progress?: number;
  updatedAt: number;
  startedAt: number;
}

export type Osc7501ParseResult =
  | { kind: 'query' }
  | { kind: 'report'; record: IOsc7501Record };

const VALID_STATES = new Set<string>([
  'idle',
  'working',
  'blocked',
  'done',
  'error'
]);
const KEY_RE = /^[a-z]+$/;
const VALUE_RE = /^[\w.,+/=-]*$/;
const ID_SEGMENT_RE = /^[\w.+-]{1,32}$/;
const MAX_PAYLOAD_LEN = 4096;
const MAX_RECORDS = 32;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x1f) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
}

function decodeBase64Utf8(raw: string): string | null {
  if (!raw) {
    return '';
  }
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  try {
    if (typeof atob !== 'function') {
      return null;
    }
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (hasControlChars(decoded)) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function isValidRecordId(id: string): boolean {
  if (!id) {
    return true;
  }
  const segments = id.split('/');
  if (segments.length > 8) {
    return false;
  }
  return segments.every(seg => ID_SEGMENT_RE.test(seg));
}

/**
 * Parse the payload of an OSC 7501 escape sequence (everything after `7501;`).
 */
export function parseOsc7501(
  data: string,
  now: number = Date.now()
): Osc7501ParseResult | null {
  if (!data || data.length > MAX_PAYLOAD_LEN) {
    return null;
  }
  const trimmed = data.trim();
  if (trimmed === '?') {
    return { kind: 'query' };
  }

  const kv = new Map<string, string>();
  const parts = trimmed.split(':');
  for (const rawPair of parts) {
    const eqIdx = rawPair.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = rawPair.slice(0, eqIdx).trim();
    const val = rawPair.slice(eqIdx + 1).trim();
    if (!KEY_RE.test(key) || !VALUE_RE.test(val)) {
      continue;
    }
    kv.set(key, val);
  }

  const rawState = kv.get('state');
  if (!rawState || !VALID_STATES.has(rawState)) {
    return null;
  }

  const id = kv.get('id') ?? '';
  if (!isValidRecordId(id)) {
    return null;
  }

  let msg: string | undefined;
  const rawMsg = kv.get('msg');
  if (rawMsg !== undefined) {
    const decoded = decodeBase64Utf8(rawMsg);
    if (decoded === null) {
      return null;
    }
    msg = decoded.slice(0, 240);
  }

  let title: string | undefined;
  const rawTitle = kv.get('title');
  if (rawTitle !== undefined) {
    const decoded = decodeBase64Utf8(rawTitle);
    if (decoded === null) {
      return null;
    }
    title = decoded.slice(0, 160);
  }

  let progress: number | undefined;
  const rawProgress = kv.get('progress');
  if (rawProgress !== undefined && /^\d{1,3}$/.test(rawProgress)) {
    const num = Number(rawProgress);
    if (Number.isFinite(num) && num >= 0 && num <= 100) {
      progress = num;
    }
  }

  const record: IOsc7501Record = {
    id,
    state: rawState as Osc7501State,
    kind: kv.get('kind') || undefined,
    app: kv.get('app') || undefined,
    msg,
    title,
    progress,
    updatedAt: now,
    startedAt: now
  };
  return { kind: 'report', record };
}

const STATE_PRIORITY: Record<Osc7501State, number> = {
  blocked: 5,
  error: 4,
  working: 3,
  done: 2,
  idle: 1
};

/**
 * Tracks one or more OSC 7501 status records per terminal and resolves the
 * highest-priority active record for UI display.
 */
export class Osc7501Tracker {
  private _records = new Map<string, IOsc7501Record>();

  apply(record: IOsc7501Record): IOsc7501Record | null {
    const existing = this._records.get(record.id);
    const startedAt =
      existing && existing.state === record.state
        ? existing.startedAt
        : record.updatedAt;
    const merged: IOsc7501Record = { ...record, startedAt };
    if (!this._records.has(record.id) && this._records.size >= MAX_RECORDS) {
      const oldestKey = this._records.keys().next().value;
      if (oldestKey !== undefined) {
        this._records.delete(oldestKey);
      }
    }
    this._records.set(record.id, merged);
    return this.getPrimary();
  }

  getPrimary(): IOsc7501Record | null {
    let best: IOsc7501Record | null = null;
    for (const rec of this._records.values()) {
      if (!best) {
        best = rec;
        continue;
      }
      const pDiff = STATE_PRIORITY[rec.state] - STATE_PRIORITY[best.state];
      if (pDiff > 0 || (pDiff === 0 && rec.updatedAt >= best.updatedAt)) {
        best = rec;
      }
    }
    return best;
  }

  clear(): void {
    this._records.clear();
  }
}

const OSC7501_PREFIX = '\x1b]7501;';

/**
 * Extract raw OSC 7501 payloads from stdout text (used for hidden background
 * tabs whose xterm VT writes are deferred until shown).
 */
export function extractOsc7501Payloads(raw: string): string[] {
  if (!raw.includes(OSC7501_PREFIX)) {
    return [];
  }
  const payloads: string[] = [];
  let cursor = 0;
  while (cursor < raw.length) {
    const start = raw.indexOf(OSC7501_PREFIX, cursor);
    if (start === -1) {
      break;
    }
    const bodyStart = start + OSC7501_PREFIX.length;
    const belIdx = raw.indexOf('\x07', bodyStart);
    const stIdx = raw.indexOf('\x1b\\', bodyStart);
    let end: number;
    let nextCursor: number;
    if (belIdx !== -1 && (stIdx === -1 || belIdx < stIdx)) {
      end = belIdx;
      nextCursor = belIdx + 1;
    } else if (stIdx !== -1) {
      end = stIdx;
      nextCursor = stIdx + 2;
    } else {
      break;
    }
    if (end - bodyStart <= MAX_PAYLOAD_LEN) {
      payloads.push(raw.slice(bodyStart, end));
    }
    cursor = nextCursor;
  }
  return payloads;
}

export interface ILocalhostPortMatch {
  url: string;
  port: number;
  path: string;
  startIndex: number;
  endIndex: number;
}

const LOCALHOST_URL_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(\/[^\s"'<>)\]]*)?/gi;

/**
 * Find all `http(s)://localhost:<port>...` URLs in a terminal line.
 */
export function findLocalhostPortUrls(line: string): ILocalhostPortMatch[] {
  const matches: ILocalhostPortMatch[] = [];
  LOCALHOST_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOCALHOST_URL_RE.exec(line)) !== null) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      continue;
    }
    matches.push({
      url: m[0],
      port,
      path: m[2] || '/',
      startIndex: m.index,
      endIndex: m.index + m[0].length
    });
  }
  return matches;
}

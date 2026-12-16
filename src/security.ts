/*!
 * contentstack-webhook-listener
 * copyright (c) Contentstack LLC
 * MIT Licensed
 */

'use strict';

import { createHash, createHmac, timingSafeEqual } from 'crypto';

const SECRET_KEY = /pass|secret|token|key|auth|credential|signature|url|uri|proxy|dsn|cookie/i;
// the text is cut to a fixed length, and uri credentials are found with one linear scan
const MAX_TEXT = 4000;
// secret values shorter than this are masked by key only, never by value
const MIN_SECRET = 6;
const MASK = '[MASKED]';
// extra text masked past the cut, so a secret or uri that crosses the cut is still masked whole
const MARGIN = 1000;

/**
 * Collects every secret value of a config: all values under listener.basic_auth,
 * listener.headers and listener.signature.secret, and any string whose key name
 * looks like a secret. Used to mask the same value wherever it is printed.
 */
export function collectSecrets(config: any): string[] {
  const found = new Set<string>();
  const add = (v: any, min: number = MIN_SECRET) => {
    if (typeof v === 'number') {
      v = String(v);
    }
    if (typeof v === 'string' && v.length >= min) {
      found.add(v);
    }
  };
  const walk = (node: any, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 8) {
      return;
    }
    Object.keys(node).forEach((k) => {
      const v = node[k];
      if (typeof v === 'string' && SECRET_KEY.test(k)) {
        add(v);
      } else {
        walk(v, depth + 1);
      }
    });
  };
  walk(config, 0);
  const l = (config && config.listener) || {};
  if (l.basic_auth) {
    // the user name is not a secret by value
    add(l.basic_auth.pass);
  }
  Object.keys(l.headers || {}).forEach((k) => add(l.headers[k]));
  if (l.signature) {
    add(l.signature.secret);
  }
  return Array.from(found).sort((x, y) => y.length - x.length);
}

/**
 * One linear scan for uri credentials. After "://" the run up to the first "/" or white space is the
 * authority. When it has an "@", everything before the last "@" is masked. When the run reaches the
 * end of the text without an "@" (a credential cut by the window), the whole run is masked.
 */
function maskUriCredentials(text: string): string {
  let out = '';
  let pos = 0;
  let idx = text.indexOf('://', pos);
  while (idx !== -1) {
    // the scheme: up to 30 letters, digits, + . - right before "://"
    let s = idx;
    while (s > pos && idx - s < 30 && /[a-z0-9+.\-]/i.test(text[s - 1])) {
      s--;
    }
    const hasScheme = s < idx && /[a-z]/i.test(text[s]);
    const start = idx + 3;
    let end = start;
    while (end < text.length && text[end] !== '/' && !/\s/.test(text[end])) {
      end++;
    }
    const run = text.slice(start, end);
    const at = run.lastIndexOf('@');
    if (hasScheme && at !== -1) {
      out += text.slice(pos, start) + MASK + run.slice(at);
    } else if (hasScheme && end === text.length && run.indexOf('@') === -1 && run.indexOf(':') !== -1) {
      out += text.slice(pos, start) + MASK;
    } else {
      out += text.slice(pos, end);
    }
    pos = end;
    idx = text.indexOf('://', pos);
  }
  return out + text.slice(pos);
}

/**
 * Masks credentials inside a text: user info of any uri, and every known secret value.
 * The text is masked in a window of MAX_TEXT plus a margin, then cut to MAX_TEXT, so a secret
 * or uri that crosses the cut is masked whole. The cost has a fixed limit.
 */
export function maskText(text: string, secrets: string[] = []): string {
  const input = String(text);
  const longest = secrets.reduce((m, x) => Math.max(m, x.length), 0);
  const windowSize = MAX_TEXT + Math.max(MARGIN, longest);
  const cut = input.length > MAX_TEXT;
  let out = maskUriCredentials(cut ? input.slice(0, windowSize) : input);
  secrets.forEach((sec) => {
    if (sec) {
      out = out.split(sec).join(MASK);
    }
  });
  if (cut) {
    // The end of the window can hold a part of a secret. A mask shortens the text and can pull that part
    // under the limit, so the last "longest secret" characters are never printed.
    out = out.slice(0, Math.max(0, Math.min(MAX_TEXT, out.length - longest))) + '...[truncated]';
  }
  return out;
}

/**
 * Returns a deep copy of a value with secrets masked. A value is masked when its key
 * looks like a secret, when it sits under a "headers" key, or when it equals a known
 * secret. Strings also have uri credentials and secret values cut out.
 */
export function mask(value: any, secrets: string[] = [], depth = 0, underHeaders = false): any {
  if (typeof value === 'string') {
    return maskText(value, secrets);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth > 8) {
    return '[depth]';
  }
  if (value instanceof Error) {
    return maskText(value.message, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((v) => mask(v, secrets, depth + 1, underHeaders));
  }
  const out: any = {};
  Object.keys(value).forEach((k) => {
    const v = value[k];
    if (v !== undefined && v !== null && (underHeaders || SECRET_KEY.test(k))) {
      out[k] = MASK;
    } else {
      out[k] = mask(v, secrets, depth + 1, underHeaders || k === 'headers');
    }
  });
  return out;
}

/**
 * Constant time string compare. Both sides are hashed first, so the compare
 * is over equal length buffers whatever the input lengths are. An empty or
 * missing side never matches: an empty configured secret never authenticates.
 */
export function safeEqual(a: any, b: any): boolean {
  const sa = a === undefined || a === null ? '' : String(a);
  const sb = b === undefined || b === null ? '' : String(b);
  const equal = timingSafeEqual(
    createHash('sha256').update(sa).digest(),
    createHash('sha256').update(sb).digest(),
  );
  return equal && sa.length > 0 && sb.length > 0;
}

/**
 * Optional shared secret HMAC check over the raw body. This is a generic
 * scheme, not the Contentstack signature scheme (not verified).
 * Returns an error text when the request must be rejected, else undefined.
 */
export function checkSignature(cfg: any, headers: any, rawBody: Buffer | undefined): string | undefined {
  if (!cfg.secret) {
    return 'Signature secret is empty.';
  }
  if (!rawBody || !rawBody.length) {
    return 'Missing body for signature check.';
  }
  const headerName = String(cfg.header || 'x-webhook-signature').toLowerCase();
  const algorithm = cfg.algorithm || 'sha256';
  const encoding = cfg.encoding || 'hex';
  let received = headers[headerName];
  if (typeof received !== 'string' || !received) {
    return 'Missing signature header.';
  }
  const prefix = algorithm + '=';
  if (received.indexOf(prefix) === 0) {
    received = received.slice(prefix.length);
  }
  if (encoding === 'hex') {
    received = received.toLowerCase();
  }
  let signed: Buffer | string = rawBody;
  if (cfg.timestampHeader) {
    const ts = headers[String(cfg.timestampHeader).toLowerCase()];
    const tsNum = Number(ts);
    if (!ts || !isFinite(tsNum)) {
      return 'Missing timestamp header.';
    }
    const tolerance = typeof cfg.toleranceSeconds === 'number' ? cfg.toleranceSeconds : 300;
    // accept seconds or milliseconds
    const seconds = tsNum > 1e11 ? tsNum / 1000 : tsNum;
    if (Math.abs(Date.now() / 1000 - seconds) > tolerance) {
      return 'Timestamp outside the allowed window.';
    }
    signed = Buffer.concat([Buffer.from(String(ts) + '.'), rawBody]);
  }
  let expected: string;
  try {
    expected = createHmac(algorithm, String(cfg.secret)).update(signed).digest(encoding);
  } catch (e) {
    return 'Signature algorithm not supported.';
  }
  return safeEqual(received, expected) ? undefined : 'Signature mismatch.';
}

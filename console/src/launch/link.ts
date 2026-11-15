// Strict parser for  rivetconsole://connect?v=1&origin=<percent-encoded https origin>&code=<code>
// Contract: docs/design/rivet-console-contract.md section 1. The link is hostile input. Pure functions, no Electron, no logging:
// the link and the code must never reach a log, a window title or an error message.
import { domainToASCII, domainToUnicode } from 'url';

export const MAX_LINK_LENGTH = 512;
const CODE_RE = /^[A-Za-z0-9_-]{43,86}$/;
const PARAMS = ['v', 'origin', 'code'];

export interface ParsedLink {
  ok: true;
  /** Normalised ASCII origin: https://host[:port] (punycode, lowercase, default port removed). */
  origin: string;
  /** Same origin with the host in Unicode form, for display next to the punycode form. */
  originUnicode: string;
  /** True when the host is an IP literal; the user must approve that exact origin (always required anyway). */
  ipLiteral: boolean;
  code: string;
}
export type LinkFailure = { ok: false; reason: 'malformed' | 'version' };
export interface ParseOptions {
  /** Development/test only: allow http://localhost[:port] and http://127.0.0.1[:port] origins. The caller decides; see main.ts. */
  allowDevLocalhost?: boolean;
}

const fail = (reason: LinkFailure['reason']): LinkFailure => ({ ok: false, reason });

/** Normalise an origin string (already percent-decoded once). Returns null unless it is exactly scheme://host[:port]. */
export function normaliseOrigin(raw: string, opts: ParseOptions = {}): { origin: string; originUnicode: string; ipLiteral: boolean } | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  // Strict, case-sensitive scheme; no userinfo, path (not even '/'), query or fragment; no whitespace, backslash or '%'.
  const m = /^(https|http):\/\/(\[[0-9A-Fa-f:.]+\]|[^\s/?#@\\%:\[\]]+)(?::(\d{1,5}))?$/.exec(raw);
  if (!m) return null;
  const scheme = m[1];
  const hostRaw = m[2];
  let port = m[3] === undefined ? undefined : Number(m[3]);
  if (port !== undefined && (port < 1 || port > 65535 || String(port) !== m[3])) return null; // no leading zeros
  const isV6 = hostRaw.startsWith('[');
  let host: string;
  let ipLiteral = isV6;
  if (isV6) {
    let u: URL; try { u = new URL(`https://${hostRaw}/`); } catch { return null; }
    host = u.hostname; // [::1] normalised
  } else {
    if (hostRaw.endsWith('.') || hostRaw.startsWith('.') || hostRaw.includes('..')) return null;
    host = domainToASCII(hostRaw.normalize('NFC')); // '' on failure (invalid IDNA, forbidden code points)
    if (!host || host.length > 253) return null;
    if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith('-')) return null;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) { if (hostRaw !== host) return null; /* 0x7f.0.0.1, 127.1 etc. */ ipLiteral = true; if (host.split('.').some((o) => Number(o) > 255)) return null; }
    else if (/^[0-9.]+$/.test(host)) return null; // odd numeric forms such as 127.1 or 0x7f..: not accepted
  }
  if (scheme === 'http') {
    // Only the development exception, and only for loopback names.
    if (!opts.allowDevLocalhost || !(host === 'localhost' || host === '127.0.0.1')) return null;
  } else if (port === 443) port = undefined;
  const hp = (h: string) => `${scheme}://${h}${port !== undefined ? ':' + port : ''}`;
  const uni = isV6 || ipLiteral ? host : domainToUnicode(host) || host;
  return { origin: hp(host), originUnicode: hp(uni), ipLiteral };
}

/**
 * Validate a link in the order of contract section 1. Returns the normalised origin and the code, or a failure.
 * 'version' = well-formed envelope whose v is not exactly 1 ("Update Rivet Console"); everything else is 'malformed'.
 */
export function parseLink(raw: unknown, opts: ParseOptions = {}): ParsedLink | LinkFailure {
  // 1. scheme, host, shape, total length
  if (typeof raw !== 'string' || raw.length > MAX_LINK_LENGTH) return fail('malformed');
  if (!/^[\x21-\x7e]+$/.test(raw)) return fail('malformed'); // no spaces, control characters or non-ASCII
  if (raw.includes('#')) return fail('malformed'); // fragment
  const m = /^rivetconsole:\/\/connect\/?\?(.*)$/.exec(raw); // lowercase scheme only; no userinfo, port or extra path
  if (!m) return fail('malformed');
  // 2. params: each of v, origin, code exactly once; nothing else
  const seen = new Map<string, string>();
  let dup = false, unknown = false, shape = false;
  for (const part of m[1].split('&')) {
    const eq = part.indexOf('=');
    if (eq < 1) { shape = true; continue; } // empty segment (trailing '&'), or no key
    const k = part.slice(0, eq), v = part.slice(eq + 1);
    if (!PARAMS.includes(k)) { unknown = true; continue; }
    if (seen.has(k)) { dup = true; continue; }
    seen.set(k, v);
  }
  // A different version may legitimately carry other parameters: the version check comes first.
  const v = seen.get('v');
  if (v !== undefined && v !== '1') return fail('version');
  if (shape || dup || unknown || seen.size !== 3) return fail('malformed');
  const code = seen.get('code')!;
  if (!CODE_RE.test(code)) return fail('malformed'); // a '%' is outside the charset, so encoded codes fail here
  const encOrigin = seen.get('origin')!;
  if (!/^[A-Za-z0-9._~%:\-]+$/.test(encOrigin)) return fail('malformed');
  let decoded: string;
  try { decoded = decodeURIComponent(encOrigin); } catch { return fail('malformed'); }
  if (decoded.includes('%')) return fail('malformed'); // double encoding
  // 3. origin must be exactly scheme://host[:port]
  const o = normaliseOrigin(decoded, opts);
  if (!o) return fail('malformed');
  return { ok: true, origin: o.origin, originUnicode: o.originUnicode, ipLiteral: o.ipLiteral, code };
}

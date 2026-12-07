// Redeem a one-time code at Rivet Core and validate the response strictly (contract section 2.3).
// The code and the Mesh cookie live only in memory; neither is logged, persisted or put into an error message.
import { normaliseOrigin } from './link';
import { HttpError, Transport } from './http';
import * as net from 'net';
import { Capabilities, parseCapabilities } from './capabilities';

export const KINDS = ['desktop', 'terminal', 'terminal-ps', 'files'] as const;
export type LaunchKind = typeof KINDS[number];
export const REDEEM_PATH = '/api/v1/endpoint_console/redeem';
export const REDEEM_TIMEOUT_MS = 10_000;
export const REDEEM_MAX_BYTES = 64 * 1024;
/** Upper bound for "seconds to use this response", whatever Core says (Core defines 60). */
export const MAX_EXPIRES_IN = 300;

const NODE_RE = /^node\/([A-Za-z0-9_-]{0,32})\/[A-Za-z0-9@$_-]{20,100}$/;
const DOMAIN_RE = /^[A-Za-z0-9_-]{0,32}$/;
const USER_RE = /^user\/([A-Za-z0-9_-]{0,32})\/([\s\S]*)$/;
/** Contract 2.3: mesh.userid name is 1-128 characters, no control or format (bidi, zero-width, soft hyphen...) characters, no '/', no leading/trailing whitespace. */
const USER_NAME_BAD = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\p{Cf}/]', 'u');
export function validUserName(n: string): boolean {
  return Array.from(n).length >= 1 && Array.from(n).length <= 128 && !USER_NAME_BAD.test(n) && n === n.trim();
}
const COOKIE_RE = /^[A-Za-z0-9@$_+=/-]{20,4096}$/;

export interface RedeemResult {
  sessionId: string;
  node: string;
  kind: LaunchKind;
  technician: { username: string; display: string };
  mesh: { server: string; host: string; domain: string; cookie: string; userid: string };
  notice: null | 'notify';
  /** Seconds the console has to finish signing in to Mesh, counted from receipt of the response. */
  expiresIn: number;
  report: { url: string; token: string; paths: boolean };
  /** OPTIONAL (contract proposal): what Core allows beyond the kind. Absent = the console's safe defaults (see capabilities.ts). */
  capabilities?: Capabilities;
}

export type RedeemErrorCode = 'invalid_or_expired' | 'approval_required' | 'client_too_old' | 'rate_limited' | 'tls_required' | 'unavailable' | 'network' | 'timeout' | 'invalid_description' | 'failed';
export interface RedeemError { ok: false; code: RedeemErrorCode; message?: string; minVersion?: string; /** invalid_description only: NAME of the offending response field (never its value), for the log */ field?: string }

// Built from a string so the compiled output keeps the escapes (U+2028/2029 must not appear raw inside a regex literal).
// \p{Cf} is every Unicode format character (bidi marks and overrides incl. U+061C, zero-width, U+2060-2064, soft hyphen U+00AD, U+180E,
// interlinear annotation U+FFF9-FFFB, BOM); the explicit list repeats the important ones in case an ICU build lags.
export const CONTROL_RE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\p{Cf}\\u061c\\u00ad\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff\\ufff9-\\ufffb]', 'gu');

/** Untrusted text from Core, shown as plain text: strip control and bidi characters, cap the length. */
export function sanitiseText(s: unknown, max = 200): string {
  if (typeof s !== 'string') return '';
  // C0/C1 controls, line/paragraph separators, bidi embedding/override/isolate marks, zero-width characters, BOM.
  return s.replace(CONTROL_RE, '').trim().slice(0, max);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.length >= min && v.length <= max;

/**
 * Strictly validate a 200 response body. `approvedOrigin` is the normalised origin the user approved (report.url must match it).
 * Unknown extra fields are ignored; wrong types or values are refused. Returns a reason (no response content) on failure.
 */
export function validateRedeem(body: unknown, approvedOrigin: string, opts: { allowDevLocalhost?: boolean } = {}): { ok: true; value: RedeemResult } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason });
  if (!isObj(body) || body.ok !== true) return bad('not ok');
  if (!str(body.session_id, 1, 200)) return bad('session_id');
  if (!str(body.node, 1, 200)) return bad('node');
  const nm = NODE_RE.exec(body.node);
  if (!nm) return bad('node');
  if (typeof body.kind !== 'string' || !(KINDS as readonly string[]).includes(body.kind)) return bad('kind');
  if (!isObj(body.technician) || !str(body.technician.username, 1, 200)) return bad('technician');
  if (body.technician.display !== undefined && !str(body.technician.display, 0, 200)) return bad('technician');
  const mesh = body.mesh;
  if (!isObj(mesh)) return bad('mesh');
  if (!str(mesh.server, 9, 300) || !str(mesh.userid, 1, 300) || !str(mesh.cookie, 20, 4096) || typeof mesh.domain !== 'string') return bad('mesh');
  if (!DOMAIN_RE.test(mesh.domain)) return bad('mesh.domain');
  if (!COOKIE_RE.test(mesh.cookie)) return bad('mesh.cookie');
  // mesh.server: https, bare origin (no path, query, userinfo). Never the dev exception: Mesh sign-in is always TLS.
  const ms = /^https:\/\//.test(mesh.server) ? normaliseOrigin(mesh.server) : null;
  if (!ms || ms.origin !== mesh.server.replace(/:443$/, '')) return bad('mesh.server');
  const um = USER_RE.exec(mesh.userid);
  if (!um || !validUserName(um[2])) return bad('mesh.userid');
  if (!meshHostAllowed(new URL(ms.origin).hostname, !!opts.allowDevLocalhost)) return bad('mesh.server');
  if (nm[1] !== mesh.domain || um[1] !== mesh.domain) return bad('domain mismatch');
  const notice = body.notice === undefined ? null : body.notice;
  if (notice !== null && notice !== 'notify') return bad('notice');
  const ei = body.expires_in;
  if (typeof ei !== 'number' || !Number.isFinite(ei) || ei <= 0) return bad('expires_in');
  const rep = body.report;
  if (!isObj(rep) || !str(rep.url, 8, 600) || !str(rep.token, 8, 512) || typeof rep.paths !== 'boolean') return bad('report');
  if (!/^[\x21-\x7e]+$/.test(rep.token)) return bad('report.token');
  let ru: URL;
  try { ru = new URL(rep.url); } catch { return bad('report.url'); }
  if (ru.username || ru.password || ru.hash || ru.origin !== approvedOrigin) return bad('report.url');
  if (ru.protocol !== 'https:' && !(opts.allowDevLocalhost && ru.protocol === 'http:')) return bad('report.url');
  const caps = parseCapabilities(body.capabilities);
  if (!caps.ok) return bad(caps.field);
  const hostForPin = new URL(ms.origin).host;
  return {
    ok: true,
    value: {
      sessionId: body.session_id, node: body.node, kind: body.kind as LaunchKind,
      technician: { username: sanitiseText(body.technician.username), display: sanitiseText(body.technician.display ?? body.technician.username) },
      mesh: { server: ms.origin, host: hostForPin, domain: mesh.domain, cookie: mesh.cookie, userid: mesh.userid },
      notice: notice as null | 'notify', expiresIn: Math.min(ei, MAX_EXPIRES_IN),
      report: { url: ru.href, token: rep.token, paths: rep.paths },
      ...(caps.value ? { capabilities: caps.value } : {}),
    },
  };
}

const isIPv4 = (h: string) => net.isIPv4(h);
/** True for addresses a Mesh server must never be (loopback, private, link-local incl. cloud metadata, CGNAT, unspecified, multicast, reserved). */
export function isInternalAddress(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIPv4(h)) {
    const [a, b, c] = h.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (net.isIPv6(h)) {
    // URL normalises ::ffff:1.2.3.4 to ::ffff:102:304; expand to 8 groups to test prefixes.
    const parts = h.split('::'); const head = parts[0] ? parts[0].split(':') : []; const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
    const g = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail].map((x) => parseInt(x || '0', 16));
    if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true; // unparseable: refuse
    if (g.slice(0, 7).every((x) => x === 0)) return true;                          // :: and ::1
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isInternalAddress(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`); // v4-mapped / compatible
    if (g[0] === 0x64 && g[1] === 0xff9b) return true;                              // NAT64
    return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00 || g[0] === 0x2001 && g[1] === 0xdb8; // ULA, link-local, multicast, documentation
  }
  return false;
}
/**
 * Core names the Mesh server; nothing may be sent to it before the user approves, and it must not be a way to make this PC connect to
 * internal hosts. Refused: IP literals in internal ranges, and the names localhost / *.localhost / metadata.google.internal.
 * Development exception (unpackaged + dev flag only) for the test Mesh on localhost.
 */
export function meshHostAllowed(hostname: string, allowDev: boolean): boolean {
  if (allowDev) return true;
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h === 'metadata.google.internal') return false;
  return !isInternalAddress(h);
}

export interface ClientInfo { app: 'rivet-console'; version: string; platform: string }

/** Map a non-200 response to a user-facing error code. Only 403 approval_required and 426 min_version carry content. */
export function mapRedeemError(status: number, body: unknown): RedeemError {
  const o = isObj(body) ? body : {};
  if (status === 400) return { ok: false, code: 'invalid_or_expired' };
  if (status === 403 && o.error === 'approval_required') return { ok: false, code: 'approval_required', message: sanitiseText(o.message) || 'Approval is required before this session can start.' };
  if (status === 426) { const mv = typeof o.min_version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(o.min_version) ? o.min_version : undefined; return { ok: false, code: 'client_too_old', minVersion: mv }; }
  if (status === 429) return { ok: false, code: 'rate_limited' };
  // Core: 403 tls_required = the edition did not see the request as HTTPS (a proxy setting; not the user's fault);
  // 503 unavailable = Mesh is not configured at redeem time and the one-time code is ALREADY USED.
  if (status === 403 && o.error === 'tls_required') return { ok: false, code: 'tls_required' };
  if (status === 503 && o.error === 'unavailable') return { ok: false, code: 'unavailable' };
  return { ok: false, code: 'failed' };
}

/** POST {origin}/api/v1/endpoint_console/redeem. `receivedAt` is when the response arrived (the expires_in clock starts there). */
export async function redeem(origin: string, code: string, client: ClientInfo, transport: Transport, opts: { allowDevLocalhost?: boolean } = {}): Promise<{ ok: true; value: RedeemResult; receivedAt: number } | RedeemError> {
  let res;
  try {
    res = await transport({
      url: origin + REDEEM_PATH, method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ code, client }), timeoutMs: REDEEM_TIMEOUT_MS, maxBytes: REDEEM_MAX_BYTES,
    });
  } catch (e) {
    const k = e instanceof HttpError ? e.kind : 'network';
    return { ok: false, code: k === 'timeout' ? 'timeout' : k === 'network' ? 'network' : 'failed' };
  }
  const receivedAt = Date.now();
  let body: unknown;
  try { body = JSON.parse(res.body); } catch { body = undefined; }
  if (res.status !== 200) return mapRedeemError(res.status, body);
  const v = validateRedeem(body, origin, opts);
  if (!v.ok) return /^capabilities(\.|$)/.test(v.reason) ? { ok: false, code: 'invalid_description', field: v.reason } : { ok: false, code: 'failed' };
  return { ok: true, value: v.value, receivedAt };
}

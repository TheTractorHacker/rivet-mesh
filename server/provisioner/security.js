'use strict';
// Caller authentication and abuse protection: constant-time bearer check, IP allow list, per-IP rate limit with failure backoff.
const crypto = require('crypto');
const net = require('net');

/** True if the Authorization header carries exactly the secret. Both sides are hashed first so the comparison is constant-time and length-blind. */
function makeBearerCheck(secret) {
  const want = crypto.createHash('sha256').update(String(secret)).digest();
  return function check(header) {
    const m = typeof header === 'string' ? /^Bearer ([\x21-\x7e]{1,512})$/.exec(header) : null;
    const got = crypto.createHash('sha256').update(m ? m[1] : '').digest();
    const same = crypto.timingSafeEqual(got, want);
    return same && !!m;
  };
}

function normalizeIp(addr) {
  if (typeof addr !== 'string') return '';
  let a = addr.trim();
  const z = a.indexOf('%'); if (z >= 0) a = a.slice(0, z);
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(a);
  if (m) a = m[1];
  return net.isIP(a) ? a.toLowerCase() : '';
}

/** Matches an address against a list of {addr, family, prefix} entries (see config.addressList). */
function makeMatcher(entries) {
  const bl = new net.BlockList();
  for (const e of entries) { if (e.prefix === undefined) bl.addAddress(e.addr, e.family); else bl.addSubnet(e.addr, e.prefix, e.family); }
  return (ip) => { const a = normalizeIp(ip); if (!a) return false; try { return bl.check(a, net.isIP(a) === 4 ? 'ipv4' : 'ipv6'); } catch { return false; } };
}

/** The caller's address. The socket peer, unless it is a trusted proxy: then the right-most X-Forwarded-For entry that is not itself a trusted proxy. */
function clientIp(req, isTrustedProxy) {
  const peer = normalizeIp(req.socket && req.socket.remoteAddress);
  if (!peer || !isTrustedProxy(peer)) return peer;
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff !== 'string') return peer;
  const parts = xff.split(',').map((s) => s.trim());
  for (let i = parts.length - 1; i >= 0; i--) {
    const ip = normalizeIp(parts[i]);
    if (!ip) return peer;                 // malformed entry: do not guess
    if (!isTrustedProxy(ip)) return ip;
  }
  return peer;
}

/** Fixed-window request counter per caller plus an exponential lock-out after repeated authentication failures. */
class RateLimiter {
  constructor({ perMinute, now = Date.now, maxEntries = 10000, failFree = 5, maxLockMs = 15 * 60 * 1000 }) {
    this.perMinute = perMinute; this.now = now; this.maxEntries = maxEntries; this.failFree = failFree; this.maxLockMs = maxLockMs;
    this.map = new Map();
  }
  _entry(ip) {
    let e = this.map.get(ip);
    if (!e) {
      if (this.map.size >= this.maxEntries) this.map.delete(this.map.keys().next().value);   // oldest first: bounded memory under an address flood
      e = { windowStart: this.now(), count: 0, fails: 0, lockedUntil: 0 }; this.map.set(ip, e);
    }
    return e;
  }
  /** { ok:true } or { ok:false, retryAfter: seconds }. Counts the request. */
  check(ip) {
    const t = this.now(), e = this._entry(ip);
    if (e.lockedUntil > t) return { ok: false, retryAfter: Math.ceil((e.lockedUntil - t) / 1000) };
    if (t - e.windowStart >= 60000) { e.windowStart = t; e.count = 0; }
    if (++e.count > this.perMinute) return { ok: false, retryAfter: Math.max(1, Math.ceil((e.windowStart + 60000 - t) / 1000)) };
    return { ok: true };
  }
  failure(ip) {
    const e = this._entry(ip); e.fails++;
    if (e.fails >= this.failFree) e.lockedUntil = this.now() + Math.min(this.maxLockMs, 1000 * 2 ** (e.fails - this.failFree));
  }
  success(ip) { const e = this.map.get(ip); if (e) { e.fails = 0; e.lockedUntil = 0; } }
}

module.exports = { makeBearerCheck, makeMatcher, clientIp, normalizeIp, RateLimiter };

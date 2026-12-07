'use strict';
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { makeBearerCheck, makeMatcher, clientIp, normalizeIp, RateLimiter } = require('../provisioner/security');
const { addressList } = require('../provisioner/config');
let fails = 0;
const t = (n, f) => { try { f(); console.log('PASS ' + n); } catch (e) { fails++; console.log('FAIL ' + n + '  ' + e.message); } };
const SECRET = 'Zx9Qm4Lp7Rt2Vb6Nc8Hd3Jf5Kg1Ws0Ya';

t('bearer: exact secret accepted', () => assert.strictEqual(makeBearerCheck(SECRET)('Bearer ' + SECRET), true));
t('bearer: missing, wrong, short, long, other scheme all refused', () => {
  const c = makeBearerCheck(SECRET);
  for (const h of [undefined, '', 'Bearer', 'Bearer ', 'Bearer x', 'Bearer ' + SECRET.slice(1), 'Bearer ' + SECRET + 'x', 'bearer ' + SECRET, 'Basic ' + SECRET, SECRET, 'Bearer ' + SECRET + ' extra', 'Bearer ' + 'a'.repeat(100000), ['Bearer ' + SECRET], null, 5]) assert.strictEqual(c(h), false, String(h).slice(0, 30));
});
t('bearer: compare is constant-time (crypto.timingSafeEqual on fixed-length digests, no === on the secret)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'provisioner', 'security.js'), 'utf8');
  assert.ok(/timingSafeEqual/.test(src)); assert.ok(!/===\s*secret|secret\s*===|==\s*want|want\s*==/.test(src));
  // behavioural proxy: a secret differing in the first byte and one differing in the last byte are both refused through the same path
  const c = makeBearerCheck(SECRET); assert.strictEqual(c('Bearer X' + SECRET.slice(1)), false); assert.strictEqual(c('Bearer ' + SECRET.slice(0, -1) + 'X'), false);
});
t('normalizeIp: v4-mapped v6, zone ids, junk', () => { assert.strictEqual(normalizeIp('::ffff:10.0.0.5'), '10.0.0.5'); assert.strictEqual(normalizeIp('fe80::1%eth0'), 'fe80::1'); assert.strictEqual(normalizeIp('nope'), ''); assert.strictEqual(normalizeIp(undefined), ''); });
t('matcher: loopback-only default', () => { const m = makeMatcher(addressList('127.0.0.1,::1')); assert.ok(m('127.0.0.1')); assert.ok(m('::1')); assert.ok(m('::ffff:127.0.0.1')); assert.ok(!m('10.0.0.5')); assert.ok(!m('127.0.0.2')); assert.ok(!m('')); assert.ok(!m('garbage')); });
t('matcher: CIDR v4 and v6', () => { const m = makeMatcher(addressList('10.0.0.0/8,2001:db8::/32,192.0.2.7')); assert.ok(m('10.200.1.1')); assert.ok(!m('11.0.0.1')); assert.ok(m('2001:db8::5')); assert.ok(!m('2001:db9::5')); assert.ok(m('192.0.2.7')); assert.ok(!m('192.0.2.8')); });
const req = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });
t('clientIp: peer address when no trusted proxy; X-Forwarded-For ignored from strangers', () => { const none = makeMatcher([]); assert.strictEqual(clientIp(req('10.0.0.9', '1.2.3.4'), none), '10.0.0.9'); });
t('clientIp: trusted proxy gives the right-most untrusted forwarded address (client-supplied left entries cannot spoof)', () => {
  const trusted = makeMatcher(addressList('10.0.0.5'));
  assert.strictEqual(clientIp(req('10.0.0.5', '203.0.113.9'), trusted), '203.0.113.9');
  assert.strictEqual(clientIp(req('10.0.0.5', '6.6.6.6, 203.0.113.9'), trusted), '203.0.113.9');
  assert.strictEqual(clientIp(req('10.0.0.5', '203.0.113.9, 10.0.0.5'), trusted), '203.0.113.9');
  assert.strictEqual(clientIp(req('10.0.0.5', 'garbage'), trusted), '10.0.0.5');
  assert.strictEqual(clientIp(req('10.0.0.5'), trusted), '10.0.0.5');
});
t('rate limit: per-minute budget, then 429-style refusal with Retry-After, then a new window', () => {
  let now = 1000000; const rl = new RateLimiter({ perMinute: 3, now: () => now });
  assert.ok(rl.check('1.1.1.1').ok); assert.ok(rl.check('1.1.1.1').ok); assert.ok(rl.check('1.1.1.1').ok);
  const r = rl.check('1.1.1.1'); assert.strictEqual(r.ok, false); assert.ok(r.retryAfter >= 1 && r.retryAfter <= 60);
  assert.ok(rl.check('2.2.2.2').ok, 'other callers unaffected');
  now += 61000; assert.ok(rl.check('1.1.1.1').ok);
});
t('failure backoff: free failures, then growing lock-out capped, cleared by a success after the lock', () => {
  let now = 0; const rl = new RateLimiter({ perMinute: 1000, now: () => now, failFree: 5, maxLockMs: 60000 });
  for (let i = 0; i < 4; i++) { rl.failure('a'); assert.ok(rl.check('a').ok); }
  rl.failure('a');   // fifth failure: locked 1 s
  let r = rl.check('a'); assert.strictEqual(r.ok, false); assert.strictEqual(r.retryAfter, 1);
  now += 1100; assert.ok(rl.check('a').ok); rl.failure('a');   // sixth: 2 s
  r = rl.check('a'); assert.strictEqual(r.ok, false); assert.strictEqual(r.retryAfter, 2);
  for (let i = 0; i < 30; i++) { now += 70000; rl.check('a'); rl.failure('a'); }
  r = rl.check('a'); assert.ok(!r.ok && r.retryAfter <= 60, 'capped');
  now += 61000; assert.ok(rl.check('a').ok); rl.success('a'); rl.failure('a'); assert.ok(rl.check('a').ok, 'success reset the counter');
});
t('rate limiter memory is bounded under an address flood', () => { const rl = new RateLimiter({ perMinute: 5, maxEntries: 100 }); for (let i = 0; i < 1000; i++) rl.check('9.9.' + (i >> 8) + '.' + (i & 255)); assert.ok(rl.map.size <= 100); });
console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0);

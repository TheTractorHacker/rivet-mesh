'use strict';
const assert = require('assert');
const { parse, warnings, enabled, secretProblem, ProvisionerConfigError } = require('../provisioner/config');
const V = require('../provisioner/validate');
const { KeyedQueue } = require('../provisioner/queue');
let fails = 0;
const pending = [];
const t = (n, f) => pending.push((async () => { try { await f(); console.log('PASS ' + n); } catch (e) { fails++; console.log('FAIL ' + n + '  ' + e.message); } })());
const SECRET = 'Zx9Qm4Lp7Rt2Vb6Nc8Hd3Jf5Kg1Ws0Ya'.repeat(1);
const base = { RIVET_PROVISIONER_SECRET: SECRET, RIVET_MESH_HOSTNAME: 'mesh.example.com', RIVET_MESH_LOGIN_KEY: 'ab'.repeat(80), RIVET_MESH_TRUSTED_PROXY: '10.0.0.5' };
const bad = (n, env, re) => t(n, () => assert.throws(() => parse({ ...base, ...env }), (e) => e instanceof ProvisionerConfigError && re.test(e.message)));

t('off unless a secret is set', () => { assert.strictEqual(enabled({}), false); assert.strictEqual(enabled({ RIVET_PROVISIONER_SECRET: '' }), false); assert.strictEqual(enabled(base), true); assert.throws(() => parse({ ...base, RIVET_PROVISIONER_SECRET: '' }), ProvisionerConfigError); });
t('secure defaults: loopback bind, port 4440, loopback callers only', () => {
  const c = parse(base);
  assert.strictEqual(c.bind, '127.0.0.1'); assert.strictEqual(c.port, 4440); assert.deepStrictEqual(c.allow.map((a) => a.addr), ['127.0.0.1', '::1']); assert.deepStrictEqual(c.trustedProxy, []);
  assert.strictEqual(c.bodyLimit, 4096); assert.strictEqual(c.mesh.controlUrl, 'ws://127.0.0.1:4430/control.ashx?moreargs=1'); assert.strictEqual(c.mesh.tls, false);
});
t('selfsigned mode talks wss', () => { const c = parse({ ...base, RIVET_MESH_MODE: 'selfsigned', RIVET_MESH_TRUSTED_PROXY: '' }); assert.ok(c.mesh.controlUrl.startsWith('wss://127.0.0.1:')); assert.strictEqual(c.mesh.tls, true); });
t('allow list and trusted proxy accept IP and CIDR (v4 and v6)', () => { const c = parse({ ...base, RIVET_PROVISIONER_ALLOW: '10.0.0.0/8, 192.0.2.7,2001:db8::/32', RIVET_PROVISIONER_TRUSTED_PROXY: '10.0.0.5' }); assert.strictEqual(c.allow.length, 3); assert.strictEqual(c.trustedProxy.length, 1); });
bad('secret shorter than 32 refused', { RIVET_PROVISIONER_SECRET: 'a1B2c3D4e5F6g7H8' }, /32/);
bad('31 character secret refused', { RIVET_PROVISIONER_SECRET: SECRET.slice(0, 31) }, /32/);
bad('repeated-character secret refused', { RIVET_PROVISIONER_SECRET: 'a'.repeat(40) }, /random enough/);
bad('secret with spaces refused', { RIVET_PROVISIONER_SECRET: SECRET.slice(0, 20) + ' ' + SECRET.slice(21) }, /spaces|printable/);
t('error messages never contain the secret', () => { for (const s of ['short-secret-value', 'a'.repeat(40), 'x y'.repeat(20)]) { try { parse({ ...base, RIVET_PROVISIONER_SECRET: s }); } catch (e) { assert.ok(!e.message.includes(s), e.message); } } });
t('secretProblem accepts a good secret', () => assert.strictEqual(secretProblem(SECRET), null));
bad('bind must be an IP', { RIVET_PROVISIONER_BIND: 'localhost' }, /BIND/);
bad('port range', { RIVET_PROVISIONER_PORT: '80' }, /PORT/);
bad('port must be numeric', { RIVET_PROVISIONER_PORT: '44x0' }, /PORT/);
bad('port must differ from the Mesh port', { RIVET_PROVISIONER_PORT: '4430' }, /differ/);
bad('allow entry must be an IP', { RIVET_PROVISIONER_ALLOW: 'example.com' }, /not an IP/);
bad('allow prefix length checked', { RIVET_PROVISIONER_ALLOW: '10.0.0.0/33' }, /prefix/);
bad('allow with extra slash refused', { RIVET_PROVISIONER_ALLOW: '10.0.0.0/8/1' }, /not an IP/);
bad('rate limit range', { RIVET_PROVISIONER_RATE_LIMIT: '0' }, /RATE_LIMIT/);
bad('timeout range', { RIVET_PROVISIONER_TIMEOUT_MS: '5' }, /TIMEOUT/);
bad('Mesh settings are validated too (bad login key)', { RIVET_MESH_LOGIN_KEY: 'abcd' }, /160 hex/);

// names and presets
t('account names', () => { for (const ok of ['a', 'rivet-12', 'john.smith_2', '0abc', 'a'.repeat(64)]) assert.ok(V.isAccount(ok), ok); for (const no of ['', 'A', '-a', '.a', 'a b', 'a/b', 'a'.repeat(65), 'ä', 'a\n', 'user//x', '../x', 'a%2fb', null, 5]) assert.ok(!V.isAccount(no), String(no)); });
t('group names', () => { for (const ok of ['Acme', 'Acme Corp 2', 'a.b_c-d', 'A'.repeat(64)]) assert.ok(V.isGroup(ok), ok); for (const no of ['', ' x', 'x ', '-x', 'a/b', 'a'.repeat(65), 'x\ty', 'x;y', "x'y", '<b>', '../x', null]) assert.ok(!V.isGroup(no), String(no)); });
t('presets never carry group administration or user management and never the admin mask', () => {
  for (const [k, v] of Object.entries(V.PRESETS)) { assert.strictEqual(v & V.FORBIDDEN_PRESET_BITS, 0, k); assert.notStrictEqual(v >>> 0, 0xFFFFFFFF, k); assert.ok(v > 0); }
});
t('support preset: remote control, terminal/agent console, chat/notify, device details; no restriction bits', () => {
  const s = V.PRESETS.support; assert.ok(s & V.R.REMOTECONTROL); assert.ok(s & V.R.AGENTCONSOLE); assert.ok(s & V.R.CHATNOTIFY); assert.ok(s & V.R.REMOTECOMMAND); assert.ok(s & V.R.DEVICEDETAILS);
  assert.strictEqual(s & (V.R.REMOTEVIEWONLY | V.R.NOTERMINAL | V.R.NOFILES), 0); assert.strictEqual(s, 1196056);
});
t('view preset: view-only, no remote control, terminal/files/registry/software denied', () => {
  const v = V.PRESETS.view; assert.strictEqual(v & V.R.REMOTECONTROL, 0); assert.ok(v & V.R.REMOTEVIEWONLY); assert.ok(v & V.R.NOTERMINAL); assert.ok(v & V.R.NOFILES); assert.ok(v & V.R.NOREGISTRY); assert.ok(v & V.R.NOSOFTWARE); assert.strictEqual(v, 13633280);
});
t('technician site rights are only "no new groups"; provisionable mask excludes every administrative bit', () => {
  assert.strictEqual(V.TECH_SITE_RIGHTS, 64); assert.strictEqual(V.PROVISIONABLE_SITE_MASK, 32 | 64 | 128);
  for (const bit of [1, 2, 4, 8, 16, 256, 512, 1024, 2048, 4096]) assert.strictEqual(V.PROVISIONABLE_SITE_MASK & bit, 0, 'bit ' + bit);
});
t('decodeSegment rejects broken escapes', () => { assert.strictEqual(V.decodeSegment('a%20b'), 'a b'); assert.strictEqual(V.decodeSegment('%E0%A4%A'), null); });

// queue
t('keyed queue: same key runs in order, never overlapping', async () => {
  const q = new KeyedQueue(); let running = 0, max = 0; const order = [];
  const job = (n) => q.run(['k'], async () => { running++; max = Math.max(max, running); await new Promise((r) => setTimeout(r, 10)); order.push(n); running--; });
  await Promise.all([job(1), job(2), job(3)]); assert.strictEqual(max, 1); assert.deepStrictEqual(order, [1, 2, 3]); assert.strictEqual(q.size, 0, 'cleans up');
});
t('keyed queue: different keys run in parallel; multi-key waits for all', async () => {
  const q = new KeyedQueue(); let running = 0, max = 0; const slow = (k) => q.run([k], async () => { running++; max = Math.max(max, running); await new Promise((r) => setTimeout(r, 20)); running--; });
  await Promise.all([slow('a'), slow('b')]); assert.strictEqual(max, 2);
  const log = []; const a = q.run(['a'], async () => { await new Promise((r) => setTimeout(r, 20)); log.push('a'); }); const b = q.run(['b'], async () => { await new Promise((r) => setTimeout(r, 10)); log.push('b'); });
  const both = q.run(['a', 'b'], async () => { log.push('both'); }); await Promise.all([a, b, both]); assert.deepStrictEqual(log.slice(-1), ['both']);
});
t('keyed queue: a failing job does not block the next one', async () => {
  const q = new KeyedQueue(); const p1 = q.run(['k'], async () => { throw new Error('x'); }); await assert.rejects(p1); assert.strictEqual(await q.run(['k'], async () => 7), 7);
});
t('startup warning when RIVET_PROVISIONER_TRUSTED_PROXY is empty, none when it is set; max connections validated', () => {
  const w = warnings(parse({ ...base })); assert.strictEqual(w.length, 1); assert.match(w[0], /TRUSTED_PROXY/); assert.ok(!w[0].includes(SECRET));
  assert.deepStrictEqual(warnings(parse({ ...base, RIVET_PROVISIONER_TRUSTED_PROXY: '10.0.0.5' })), []);
  assert.strictEqual(parse({ ...base }).maxConnections, 64); assert.throws(() => parse({ ...base, RIVET_PROVISIONER_MAX_CONNECTIONS: '0' }), ProvisionerConfigError);
});
Promise.all(pending).then(() => { console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0); });

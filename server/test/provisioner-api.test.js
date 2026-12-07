'use strict';
// The HTTP API against a fake MeshCentral control channel (test/provisioner-fake.js): auth, abuse limits, route table, error shapes, idempotency, protection rules.
const assert = require('assert');
const http = require('http');
const { parse } = require('../provisioner/config');
const { createService } = require('../provisioner/service');
const { createServer } = require('../provisioner/server');
const { KeyedQueue } = require('../provisioner/queue');
const { MeshError } = require('../provisioner/mesh');
const V = require('../provisioner/validate');
const { FakeControl } = require('./provisioner-fake');

const SECRET = 'Zx9Qm4Lp7Rt2Vb6Nc8Hd3Jf5Kg1Ws0Ya';
const ENV = { RIVET_PROVISIONER_SECRET: SECRET, RIVET_MESH_HOSTNAME: 'mesh.example.com', RIVET_MESH_LOGIN_KEY: 'ab'.repeat(80), RIVET_MESH_TRUSTED_PROXY: '10.0.0.5', RIVET_PROVISIONER_PORT: '4449' };
let fails = 0; const pending = [];
const tests = [];
const t = (n, f) => tests.push([n, f]);

async function start(envExtra = {}, controlOpts = {}) {
  const cfg = parse({ ...ENV, ...envExtra }); cfg.port = 0;
  const control = new FakeControl(controlOpts), lines = [];
  const svc = createService({ control, queue: new KeyedQueue(), cfg: { serviceAccount: cfg.serviceAccount, bootstrapAccount: cfg.bootstrapAccount, hostname: cfg.mesh.hostname, aliasPort: cfg.mesh.aliasPort }, log: () => {}, now: () => Date.UTC(2030, 0, 1, 12, 0, 0) });
  const api = createServer({ cfg, svc, log: (e, f) => lines.push(JSON.stringify({ e, ...f })) });
  const addr = await api.listen();
  const call = (method, path, { headers = {}, body, auth = true, raw } = {}) => new Promise((resolve, reject) => {
    const data = raw !== undefined ? raw : (body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body)));
    const h = { ...(auth === true ? { authorization: 'Bearer ' + SECRET } : auth ? { authorization: auth } : {}), ...headers };
    if (data !== null && !h['content-type']) h['content-type'] = 'application/json';
    const r = http.request({ host: '127.0.0.1', port: addr.port, method, path, headers: data !== null ? { ...h, 'content-length': Buffer.byteLength(data) } : h, agent: false }, (res) => {
      const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => { const text = Buffer.concat(b).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject); if (data !== null) r.write(data); r.end();
  });
  return { cfg, control, lines, api, call, close: () => api.close() };
}
const wrap = (f) => async () => { const s = await start(); try { await f(s); } finally { await s.close(); } };
const wrapWith = (env, opts, f) => async () => { const s = await start(env, opts); try { await f(s); } finally { await s.close(); } };

// ---------- health, headers ----------
t('health needs no secret and reveals only a boolean', wrap(async (s) => {
  const r = await s.call('GET', '/v1/health', { auth: false }); assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.json, { ok: true, ready: true });
  s.control.connected = false; assert.deepStrictEqual((await s.call('GET', '/v1/health', { auth: false })).json, { ok: true, ready: false });
}));
t('every response: JSON, no-store, no CORS headers, nosniff', wrap(async (s) => {
  for (const r of [await s.call('GET', '/v1/health', { auth: false }), await s.call('GET', '/v1/groups'), await s.call('GET', '/v1/groups', { auth: false }), await s.call('GET', '/nope'), await s.call('OPTIONS', '/v1/groups', { headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } })]) {
    assert.strictEqual(r.headers['cache-control'], 'no-store'); assert.match(r.headers['content-type'], /^application\/json/); assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
    assert.ok(!Object.keys(r.headers).some((k) => k.startsWith('access-control-')), 'no CORS: ' + Object.keys(r.headers));
  }
}));

// ---------- authentication ----------
t('missing / wrong / short / malformed secret: 401 with a generic body', async () => {
  for (const a of [false, 'Bearer wrong', 'Bearer ' + SECRET.slice(0, 10), 'Bearer ' + SECRET + 'x', 'Basic ' + SECRET, SECRET, 'Bearer']) {
    const s = await start();   // a fresh server each time: five failures from one address would (rightly) start the lock-out
    try { const r = await s.call('GET', '/v1/groups', { auth: a }); assert.strictEqual(r.status, 401, String(a)); assert.deepStrictEqual(r.json, { ok: false, error: 'unauthorized' }); assert.strictEqual(r.headers['www-authenticate'], 'Bearer'); assert.strictEqual(s.control.calls.length, 0, 'nothing reached Mesh'); } finally { await s.close(); }
  }
});
t('auth is checked before the route: unknown paths and wrong methods give 401, not 404/405, without a secret', wrap(async (s) => {
  for (const [m, p] of [['GET', '/nope'], ['POST', '/v1/groups'], ['DELETE', '/v1/health2']]) assert.strictEqual((await s.call(m, p, { auth: false })).status, 401);
}));
t('repeated bad secrets lock out bad guesses, but NEVER the caller with the right secret (shared address, no trusted proxy)', wrap(async (s) => {
  for (let i = 0; i < 5; i++) assert.strictEqual((await s.call('GET', '/v1/groups', { auth: 'Bearer bad' + i })).status, 401);
  const bad = await s.call('GET', '/v1/groups', { auth: 'Bearer bad6' }); assert.strictEqual(bad.status, 429); assert.deepStrictEqual(bad.json, { ok: false, error: 'rate_limited' }); assert.ok(Number(bad.headers['retry-after']) >= 1);
  const noAuth = await s.call('GET', '/v1/groups', { auth: false }); assert.strictEqual(noAuth.status, 429);
  for (let i = 0; i < 3; i++) assert.strictEqual((await s.call('GET', '/v1/groups')).status, 200, 'right secret still works during an attacker lock-out');
  assert.strictEqual((await s.call('GET', '/v1/health', { auth: false })).status, 200, 'health probe is not locked by failures either');
}));
t('the per-minute rate limit still applies to right-secret callers', wrapWith({ RIVET_PROVISIONER_RATE_LIMIT: '3' }, {}, async (s) => {
  for (let i = 0; i < 5; i++) await s.call('GET', '/v1/groups', { auth: 'Bearer bad' + i });
  assert.deepStrictEqual([(await s.call('GET', '/v1/groups')).status, (await s.call('GET', '/v1/groups')).status, (await s.call('GET', '/v1/groups')).status, (await s.call('GET', '/v1/groups')).status], [200, 200, 200, 429]);
}));
t('rate limit: more than the per-minute budget gets 429', wrapWith({ RIVET_PROVISIONER_RATE_LIMIT: '5' }, {}, async (s) => {
  const codes = []; for (let i = 0; i < 8; i++) codes.push((await s.call('GET', '/v1/groups')).status);
  assert.deepStrictEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429]);
}));
t('caller IP allow list: a caller outside it gets 403 before any secret is looked at', wrapWith({ RIVET_PROVISIONER_ALLOW: '10.0.0.0/8' }, {}, async (s) => {
  const r = await s.call('GET', '/v1/groups'); assert.strictEqual(r.status, 403); assert.deepStrictEqual(r.json, { ok: false, error: 'forbidden' });
  assert.strictEqual((await s.call('GET', '/v1/health', { auth: false })).status, 403, 'health too');
}));
t('behind a trusted proxy the allow list applies to the forwarded client address', wrapWith({ RIVET_PROVISIONER_ALLOW: '203.0.113.0/24', RIVET_PROVISIONER_TRUSTED_PROXY: '127.0.0.1' }, {}, async (s) => {
  assert.strictEqual((await s.call('GET', '/v1/groups', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 200);
  assert.strictEqual((await s.call('GET', '/v1/groups', { headers: { 'x-forwarded-for': '198.51.100.1' } })).status, 403);
  assert.strictEqual((await s.call('GET', '/v1/groups', { headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.1, 127.0.0.1' } })).status, 403, 'right-most untrusted entry wins');
  assert.strictEqual((await s.call('GET', '/v1/groups')).status, 403, 'no header: the proxy itself is not an allowed caller');
}));
t('without a trusted proxy, X-Forwarded-For is ignored', wrapWith({ RIVET_PROVISIONER_ALLOW: '203.0.113.0/24' }, {}, async (s) => {
  assert.strictEqual((await s.call('GET', '/v1/groups', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 403);
}));

// ---------- body, media type ----------
t('body over 4 KB: 413 (declared length and chunked)', wrap(async (s) => {
  const big = JSON.stringify({ preset: 'support', pad: 'x'.repeat(5000) });
  const r = await s.call('PUT', '/v1/groups/Acme/members/bob', { body: big }); assert.strictEqual(r.status, 413); assert.deepStrictEqual(r.json, { ok: false, error: 'body_too_large' });
  const chunked = await new Promise((resolve) => { const rq = http.request({ host: '127.0.0.1', port: s.api.server.address().port, method: 'PUT', path: '/v1/groups/Acme/members/bob', headers: { authorization: 'Bearer ' + SECRET, 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, agent: false }, (res) => { const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(b).toString() })); }); rq.on('error', () => resolve({ status: 'closed' })); rq.write('x'.repeat(3000)); rq.write('y'.repeat(3000)); rq.end(); });
  assert.ok(chunked.status === 413 || chunked.status === 'closed', String(chunked.status));
  assert.strictEqual(s.control.calls.length, 0);
}));
t('body of exactly the limit is accepted (4096 bytes)', wrap(async (s) => {
  await s.call('PUT', '/v1/groups/Acme'); await s.call('PUT', '/v1/accounts/bob');
  const pad = 4096 - JSON.stringify({ preset: 'support', x: '' }).length; const body = JSON.stringify({ preset: 'support', x: 'y'.repeat(pad) }); assert.strictEqual(body.length, 4096);
  assert.strictEqual((await s.call('PUT', '/v1/groups/Acme/members/bob', { body })).status, 400, 'size ok, but the unknown key is refused (not 413)');
}));
t('not JSON: 415 for another media type, 400 for broken JSON, arrays and scalars', wrap(async (s) => {
  const p = '/v1/groups/Acme/members/bob';
  assert.strictEqual((await s.call('PUT', p, { body: 'preset=support', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.strictEqual((await s.call('PUT', p, { body: '{"preset":"support"}', headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.strictEqual((await s.call('PUT', p, { body: '{"preset":' })).json.error, 'invalid_json');
  for (const b of ['[]', '"x"', '5', 'null']) assert.strictEqual((await s.call('PUT', p, { body: b })).json.error, 'invalid_body', b);
  assert.strictEqual((await s.call('PUT', p, { body: '{"preset":"support"}', headers: { 'content-type': 'application/json; charset=utf-8' } })).status, 404, 'charset parameter is fine (group does not exist yet)');
}));
t('strict bodies: unknown keys, wrong types, unknown presets, bodies on bodiless routes', wrap(async (s) => {
  const p = '/v1/groups/Acme/members/bob';
  assert.strictEqual((await s.call('PUT', p, { body: { preset: 'support', admin: true } })).json.error, 'invalid_body');
  assert.strictEqual((await s.call('PUT', p, { body: { preset: 5 } })).json.error, 'invalid_body');
  assert.strictEqual((await s.call('PUT', p, { body: {} })).json.error, 'invalid_body');
  assert.strictEqual((await s.call('PUT', p)).json.error, 'invalid_body', 'no body at all');
  for (const preset of ['admin', 'ADMIN', 'support ', '__proto__', 'toString', 'constructor', 'hasOwnProperty']) assert.strictEqual((await s.call('PUT', p, { body: { preset } })).json.error, 'invalid_preset', preset);
  assert.strictEqual((await s.call('PUT', '/v1/groups/Acme', { body: { a: 1 } })).json.error, 'unexpected_body');
  assert.strictEqual((await s.call('PUT', '/v1/accounts/bob', { body: '{}' })).json.error, 'unexpected_body');
  assert.strictEqual(s.control.calls.length, 0);
}));

// ---------- route table, path and query hygiene ----------
t('unknown path 404, wrong method 405 with Allow, OPTIONS/HEAD/POST/PATCH not offered', wrap(async (s) => {
  assert.deepStrictEqual((await s.call('GET', '/v1/nope')).json, { ok: false, error: 'not_found' });
  assert.strictEqual((await s.call('GET', '/')).status, 404); assert.strictEqual((await s.call('GET', '/v2/groups')).status, 404);
  const r = await s.call('POST', '/v1/groups'); assert.strictEqual(r.status, 405); assert.strictEqual(r.headers.allow, 'GET'); assert.deepStrictEqual(r.json, { ok: false, error: 'method_not_allowed' });
  assert.strictEqual((await s.call('GET', '/v1/accounts/bob')).status, 405); assert.strictEqual((await s.call('GET', '/v1/accounts/bob')).headers.allow, 'PUT, DELETE');
  for (const m of ['OPTIONS', 'PATCH', 'POST', 'TRACE']) assert.strictEqual((await s.call(m, '/v1/groups/Acme')).status, 405, m);
  assert.strictEqual((await s.call('DELETE', '/v1/groups/Acme')).status, 405, 'groups are never deleted through this API');
  assert.strictEqual((await s.call('GET', '/v1/groups/Acme/agent-link/x')).status, 404);
}));
t('hostile paths and names are refused with 400 and never reach Mesh', wrap(async (s) => {
  const paths = ['/v1/accounts/Bob', '/v1/accounts/-bob', '/v1/accounts/' + 'a'.repeat(65), '/v1/accounts/bob%2F..%2Fx', '/v1/accounts/%00', '/v1/accounts/%E0%A4%A', '/v1/accounts/bob;x', '/v1/accounts/user%2F%2Fbob',
    '/v1/groups/%2e%2e', '/v1/groups/..', '/v1/groups//Acme', '/v1/groups/Acme%20', '/v1/groups/%3Cscript%3E', '/v1/groups/a%0d%0ab', '/v1/groups/' + 'x'.repeat(65), '/v1/groups/Acme/members/Bob'];
  for (const p of paths) { const r = await s.call('PUT', p); assert.strictEqual(r.status, 400, p + ' -> ' + r.status + ' ' + r.text); }
  assert.strictEqual(s.control.calls.length, 0);
  assert.strictEqual((await s.call('GET', '/v1/groups/Acme%00/agent-link?os=windows')).status, 400);
}));
t('query strings: only the documented parameters, no duplicates', wrap(async (s) => {
  assert.strictEqual((await s.call('GET', '/v1/groups?x=1')).json.error, 'invalid_query');
  assert.strictEqual((await s.call('PUT', '/v1/accounts/bob?force=1')).json.error, 'invalid_query');
  assert.strictEqual((await s.call('GET', '/v1/groups/Acme/agent-link?os=windows&os=windows')).json.error, 'invalid_query');
  assert.strictEqual((await s.call('GET', '/v1/groups/Acme/agent-link?os=windows&__proto__=1')).json.error, 'invalid_query');
}));
t('a path with trailing slash works; very long targets are refused', wrap(async (s) => {
  assert.strictEqual((await s.call('GET', '/v1/groups/')).status, 200); assert.strictEqual((await s.call('GET', '/v1/' + 'a'.repeat(2000))).status, 400);
}));

// ---------- accounts ----------
t('PUT account: created (201), then idempotent (200); technician rights are "no new groups" only; random password requested, none supplied', wrap(async (s) => {
  const a = await s.call('PUT', '/v1/accounts/rivet-12'); assert.strictEqual(a.status, 201); assert.deepStrictEqual(a.json, { ok: true, userid: 'user//rivet-12', created: true });
  const b = await s.call('PUT', '/v1/accounts/rivet-12'); assert.strictEqual(b.status, 200); assert.strictEqual(b.json.created, false);
  const add = s.control.calls.filter((c) => c.action === 'adduser'); assert.strictEqual(add.length, 1);
  assert.strictEqual(add[0].params.randomPassword, true); assert.strictEqual(add[0].params.siteadmin, 64); assert.ok(!('pass' in add[0].params)); assert.ok(!('email' in add[0].params));
}));
t('concurrent PUTs of one account create it once', wrapWith({}, { delayMs: 15 }, async (s) => {
  const rs = await Promise.all(Array.from({ length: 8 }, () => s.call('PUT', '/v1/accounts/dup')));
  assert.strictEqual(rs.filter((r) => r.status === 201).length, 1); assert.strictEqual(rs.filter((r) => r.status === 200).length, 7); assert.strictEqual(s.control.calls.filter((c) => c.action === 'adduser').length, 1);
}));
t('DELETE account: removes, repeat is a harmless no-op; unknown account is not an error', wrap(async (s) => {
  await s.call('PUT', '/v1/accounts/bob');
  assert.deepStrictEqual((await s.call('DELETE', '/v1/accounts/bob')).json, { ok: true, userid: 'user//bob', deleted: true });
  const again = await s.call('DELETE', '/v1/accounts/bob'); assert.strictEqual(again.status, 200); assert.strictEqual(again.json.deleted, false);
  assert.strictEqual((await s.call('DELETE', '/v1/accounts/never-existed')).status, 200);
}));
t('an account the operator locked by hand is still managed (can be deleted); there is no "disable" mode', wrap(async (s) => {
  s.control.users['user//locked'] = { _id: 'user//locked', name: 'locked', siteadmin: 64 | 32, realname: V.MANAGED_REALNAME };
  assert.strictEqual((await s.call('PUT', '/v1/accounts/locked')).json.created, false); assert.strictEqual((await s.call('DELETE', '/v1/accounts/locked?mode=disable')).json.error, 'invalid_query');
  assert.strictEqual((await s.call('DELETE', '/v1/accounts/locked')).json.deleted, true);
}));
t('protection: administrators, the service account, the bootstrap account and accounts with extra site rights are never touched', wrap(async (s) => {
  s.control.users['user//manager'] = { _id: 'user//manager', name: 'manager', siteadmin: 2 | 64 };
  s.control.users['user//backup'] = { _id: 'user//backup', name: 'backup', siteadmin: 1 };
  s.control.users['user//root'].siteadmin = 0xFFFFFFFF;
  for (const name of ['root', 'rivet-provisioner', 'rivet-provisioner-boot', 'manager', 'backup']) {
    for (const [m, p] of [['PUT', '/v1/accounts/' + name], ['DELETE', '/v1/accounts/' + name], ['PUT', '/v1/groups/Acme/members/' + name], ['DELETE', '/v1/groups/Acme/members/' + name]]) {
      await s.call('PUT', '/v1/groups/Acme');
      const r = await s.call(m, p, { body: m === 'PUT' && p.includes('members') ? { preset: 'support' } : undefined }); assert.strictEqual(r.status, 409, `${m} ${p} -> ${r.status} ${r.text}`); assert.deepStrictEqual(r.json, { ok: false, error: 'protected_account' });
    }
  }
  assert.ok(!s.control.calls.some((c) => ['deleteuser', 'edituser', 'addmeshuser', 'removemeshuser', 'adduser'].includes(c.action)), 'no write reached Mesh');
  assert.ok(s.control.users['user//root'] && s.control.users['user//manager'] && s.control.users['user//rivet-provisioner']);
}));

t('human accounts (site rights 0 or undefined, any realname but the marker) are protected: no delete, no re-create, no link, no unlink', wrap(async (s) => {
  s.control.users['user//alice'] = { _id: 'user//alice', name: 'alice', siteadmin: 0 };
  s.control.users['user//carol'] = { _id: 'user//carol', name: 'carol' };
  s.control.users['user//dave'] = { _id: 'user//dave', name: 'dave', siteadmin: 64 };                                   // right bit, no marker
  s.control.users['user//erin'] = { _id: 'user//erin', name: 'erin', siteadmin: 0, realname: V.MANAGED_REALNAME };     // marker, no technician right
  s.control.users['user//frank'] = { _id: 'user//frank', name: 'frank', realname: 'Frank Human', siteadmin: 0 };
  await s.call('PUT', '/v1/groups/Acme');
  const before = JSON.stringify(s.control.users), nWrites = () => s.control.calls.filter((c) => ['deleteuser', 'edituser', 'addmeshuser', 'removemeshuser', 'adduser'].includes(c.action)).length;
  for (const name of ['alice', 'carol', 'dave', 'erin', 'frank']) {
    for (const [m, p] of [['PUT', '/v1/accounts/' + name], ['DELETE', '/v1/accounts/' + name], ['PUT', '/v1/groups/Acme/members/' + name], ['DELETE', '/v1/groups/Acme/members/' + name]]) {
      const r = await s.call(m, p, { body: m === 'PUT' && p.includes('members') ? { preset: 'support' } : undefined }); assert.strictEqual(r.status, 409, `${m} ${p} -> ${r.status} ${r.text}`); assert.deepStrictEqual(r.json, { ok: false, error: 'protected_account' });
    }
  }
  assert.strictEqual(nWrites(), 0, 'no write reached Mesh'); assert.strictEqual(JSON.stringify(s.control.users), before);
}));
t('accounts created by the provisioner carry the marker realname and exactly the technician site right', wrap(async (s) => {
  await s.call('PUT', '/v1/accounts/bob'); const add = s.control.calls.find((c) => c.action === 'adduser'); assert.strictEqual(add.params.realname, V.MANAGED_REALNAME); assert.strictEqual(add.params.siteadmin, 64);
}));

// ---------- groups ----------
t('PUT group: created (201) then found (200); name lookup, never a duplicate; list shows names and ids only', wrap(async (s) => {
  const a = await s.call('PUT', '/v1/groups/Acme%20Corp'); assert.strictEqual(a.status, 201); assert.strictEqual(a.json.created, true); assert.match(a.json.meshid, /^mesh\/\/fake\d+$/);
  const b = await s.call('PUT', '/v1/groups/Acme%20Corp'); assert.strictEqual(b.status, 200); assert.deepStrictEqual(b.json, { ok: true, meshid: a.json.meshid, created: false });
  const cm = s.control.calls.filter((c) => c.action === 'createmesh'); assert.strictEqual(cm.length, 1); assert.strictEqual(cm[0].params.meshtype, 2); assert.strictEqual(cm[0].params.meshname, 'Acme Corp');
  const l = await s.call('GET', '/v1/groups'); assert.deepStrictEqual(l.json, { ok: true, groups: [{ name: 'Acme Corp', meshid: a.json.meshid }] });
}));
t('concurrent PUTs of one group name never create duplicates (and the fake would, without the queue)', wrapWith({}, { delayMs: 15 }, async (s) => {
  const rs = await Promise.all(Array.from({ length: 10 }, () => s.call('PUT', '/v1/groups/Race')));
  assert.strictEqual(rs.filter((r) => r.status === 201).length, 1); assert.strictEqual(Object.keys(s.control.meshes).length, 1); assert.strictEqual(new Set(rs.map((r) => r.json.meshid)).size, 1);
  const raw = new FakeControl({ delayMs: 15 }); const naive = async () => { const m = (await raw.request('meshes')).meshes; if (!m.some((g) => g.name === 'Race')) await raw.request('createmesh', { meshname: 'Race', meshtype: 2 }); };
  await Promise.all([naive(), naive(), naive()]); assert.ok(Object.keys(raw.meshes).length > 1, 'sanity: without serialisation the same code duplicates');
}));
t('pre-existing duplicate group names are reported, never guessed at', wrap(async (s) => {
  s.control.meshes['mesh//a'] = { _id: 'mesh//a', name: 'Twin', mtype: 2, links: {} }; s.control.meshes['mesh//b'] = { _id: 'mesh//b', name: 'Twin', mtype: 2, links: {} };
  for (const [m, p, b] of [['PUT', '/v1/groups/Twin'], ['GET', '/v1/groups/Twin/agent-link?os=windows'], ['GET', '/v1/groups/Twin/members']]) { const r = await s.call(m, p, { body: b }); assert.strictEqual(r.status, 409); assert.strictEqual(r.json.error, 'group_ambiguous'); }
  await s.call('PUT', '/v1/accounts/bob'); assert.strictEqual((await s.call('PUT', '/v1/groups/Twin/members/bob', { body: { preset: 'view' } })).json.error, 'group_ambiguous');
  assert.ok(!s.control.calls.some((c) => c.action === 'createmesh' || c.action === 'addmeshuser'));
}));
t('non-agent groups (other types) with the same name are ignored', wrap(async (s) => {
  s.control.meshes['mesh//amt'] = { _id: 'mesh//amt', name: 'Acme', mtype: 1, links: {} };
  const r = await s.call('PUT', '/v1/groups/Acme'); assert.strictEqual(r.status, 201);
}));

// ---------- memberships ----------
t('PUT member: stores exactly the preset rights, idempotent, preset change updates, readable back', wrap(async (s) => {
  await s.call('PUT', '/v1/accounts/bob'); const g = (await s.call('PUT', '/v1/groups/Acme')).json.meshid;
  const a = await s.call('PUT', '/v1/groups/Acme/members/bob', { body: { preset: 'support' } }); assert.strictEqual(a.status, 201); assert.deepStrictEqual(a.json, { ok: true, group: 'Acme', account: 'bob', preset: 'support', rights: V.PRESETS.support, changed: true });
  assert.strictEqual(s.control.meshes[g].links['user//bob'].rights, V.PRESETS.support);
  const b = await s.call('PUT', '/v1/groups/Acme/members/bob', { body: { preset: 'support' } }); assert.strictEqual(b.status, 200); assert.strictEqual(b.json.changed, false);
  assert.strictEqual(s.control.calls.filter((c) => c.action === 'addmeshuser').length, 1, 'no second write');
  const c = await s.call('PUT', '/v1/groups/Acme/members/bob', { body: { preset: 'view' } }); assert.strictEqual(c.json.changed, true); assert.strictEqual(s.control.meshes[g].links['user//bob'].rights, V.PRESETS.view);
  const l = await s.call('GET', '/v1/groups/Acme/members'); assert.ok(l.json.members.some((m) => m.account === 'bob' && m.preset === 'view'));
  for (const call of s.control.calls.filter((c) => c.action === 'addmeshuser')) { assert.strictEqual(call.params.meshadmin & V.FORBIDDEN_PRESET_BITS, 0); assert.notStrictEqual(call.params.meshadmin, 0xFFFFFFFF); }
}));
t('member of a missing group or account: 404 with a precise code', wrap(async (s) => {
  await s.call('PUT', '/v1/accounts/bob'); assert.strictEqual((await s.call('PUT', '/v1/groups/Nope/members/bob', { body: { preset: 'view' } })).json.error, 'group_not_found');
  await s.call('PUT', '/v1/groups/Acme'); assert.strictEqual((await s.call('PUT', '/v1/groups/Acme/members/ghost', { body: { preset: 'view' } })).json.error, 'account_not_found');
  assert.strictEqual((await s.call('DELETE', '/v1/groups/Nope/members/bob')).json.error, 'group_not_found');
}));
t('DELETE member: removes, repeat and unknown account are no-ops', wrap(async (s) => {
  await s.call('PUT', '/v1/accounts/bob'); const g = (await s.call('PUT', '/v1/groups/Acme')).json.meshid; await s.call('PUT', '/v1/groups/Acme/members/bob', { body: { preset: 'support' } });
  const a = await s.call('DELETE', '/v1/groups/Acme/members/bob'); assert.deepStrictEqual(a.json, { ok: true, group: 'Acme', account: 'bob', removed: true }); assert.ok(!s.control.meshes[g].links['user//bob']);
  assert.strictEqual((await s.call('DELETE', '/v1/groups/Acme/members/bob')).json.removed, false); assert.strictEqual((await s.call('DELETE', '/v1/groups/Acme/members/ghost')).json.removed, false);
  assert.strictEqual(s.control.calls.filter((c) => c.action === 'removemeshuser').length, 1);
}));
t('a failed read-back of the stored rights is an error, not a success', wrap(async (s) => {
  await s.call('PUT', '/v1/accounts/bob'); await s.call('PUT', '/v1/groups/Acme');
  const orig = s.control.request.bind(s.control); s.control.request = async (a, p) => { const r = await orig(a, p); if (a === 'addmeshuser') for (const m of Object.values(s.control.meshes)) m.links['user//bob'].rights = 0xFFFFFFFF; return r; };
  const r = await s.call('PUT', '/v1/groups/Acme/members/bob', { body: { preset: 'support' } }); assert.strictEqual(r.status, 502); assert.deepStrictEqual(r.json, { ok: false, error: 'mesh_error' });
}));

// ---------- agent link ----------
t('agent link: windows only, default 1 hour, max 24, built from the public hostname, no secret or cookie logged', wrap(async (s) => {
  await s.call('PUT', '/v1/groups/Acme');
  const r = await s.call('GET', '/v1/groups/Acme/agent-link?os=windows'); assert.strictEqual(r.status, 200); assert.strictEqual(r.json.ok, true);
  assert.match(r.json.url, /^https:\/\/mesh\.example\.com\/agentinvite\?c=[A-Za-z0-9@$+\/=_-]{20,}$/); assert.strictEqual(r.json.expires, '2030-01-01T13:00:00.000Z'); assert.strictEqual(r.json.expires_hours, 1);
  const inv = s.control.calls.find((c) => c.action === 'createInviteLink'); assert.strictEqual(inv.params.expire, 1); assert.strictEqual(inv.params.agents, 1); assert.strictEqual(inv.params.flags, 0);
  const r24 = await s.call('GET', '/v1/groups/Acme/agent-link?os=windows&expires_hours=24'); assert.strictEqual(r24.json.expires, '2030-01-02T12:00:00.000Z');
  for (const bad of ['0', '25', '-1', '1.5', 'abc', '', '001x', '99999']) assert.strictEqual((await s.call('GET', '/v1/groups/Acme/agent-link?os=windows&expires_hours=' + bad)).json.error, 'invalid_expiry', bad);
  assert.strictEqual((await s.call('GET', '/v1/groups/Acme/agent-link')).json.error, 'invalid_os');
  assert.strictEqual((await s.call('GET', '/v1/groups/Acme/agent-link?os=linux')).json.error, 'unsupported_os');
  assert.strictEqual((await s.call('GET', '/v1/groups/Nope/agent-link?os=windows')).json.error, 'group_not_found');
  assert.ok(!s.lines.join('\n').includes('AAAA@BBBB'), 'cookie never logged');
}));
t('a non-default public port appears in the link', wrapWith({ RIVET_MESH_ALIAS_PORT: '8443' }, {}, async (s) => {
  await s.call('PUT', '/v1/groups/Acme'); assert.match((await s.call('GET', '/v1/groups/Acme/agent-link?os=windows')).json.url, /^https:\/\/mesh\.example\.com:8443\/agentinvite\?c=/);
}));

// ---------- error shapes ----------
t('Mesh failures become generic codes; Mesh text and internals never reach the caller', wrap(async (s) => {
  s.control.failNext = new MeshError('mesh_unavailable', 'connect ECONNREFUSED 127.0.0.1:4430'); let r = await s.call('PUT', '/v1/groups/Acme'); assert.strictEqual(r.status, 503); assert.deepStrictEqual(r.json, { ok: false, error: 'mesh_unavailable' });
  s.control.failNext = new MeshError('mesh_timeout', 'users'); r = await s.call('PUT', '/v1/groups/Acme'); assert.strictEqual(r.status, 504); assert.deepStrictEqual(r.json, { ok: false, error: 'mesh_timeout' });
  s.control.failNext = new TypeError('Cannot read properties of undefined (reading secretThing)'); r = await s.call('PUT', '/v1/groups/Acme'); assert.strictEqual(r.status, 500); assert.deepStrictEqual(r.json, { ok: false, error: 'internal_error' });
  const orig = s.control.request.bind(s.control); s.control.request = async (a, p) => (a === 'createmesh' ? { action: a, result: 'Permission denied: user secret-internal-detail' } : orig(a, p));
  r = await s.call('PUT', '/v1/groups/Acme'); assert.strictEqual(r.status, 502); assert.deepStrictEqual(r.json, { ok: false, error: 'mesh_error' }); assert.ok(!r.text.includes('internal-detail'));
}));
t('every error body has exactly {"ok":false,"error":<code>}', wrap(async (s) => {
  const rs = [await s.call('GET', '/x'), await s.call('GET', '/v1/groups', { auth: false }), await s.call('PUT', '/v1/accounts/BAD'), await s.call('POST', '/v1/groups'), await s.call('PUT', '/v1/groups/Acme/members/bob', { body: 'zz' })];
  for (const r of rs) { assert.deepStrictEqual(Object.keys(r.json).sort(), ['error', 'ok']); assert.strictEqual(r.json.ok, false); assert.match(r.json.error, /^[a-z_]+$/); }
}));

// ---------- logging hygiene ----------
t('logs never contain the secret, the Authorization header, bodies, cookies or generated values', wrap(async (s) => {
  await s.call('GET', '/v1/groups', { auth: 'Bearer ' + 'WRONG-' + SECRET }); await s.call('PUT', '/v1/accounts/bob'); await s.call('PUT', '/v1/groups/Acme'); await s.call('PUT', '/v1/groups/Acme/members/bob', { body: { preset: 'support' } });
  await s.call('GET', '/v1/groups/Acme/agent-link?os=windows'); await s.call('PUT', '/v1/groups/Acme/members/bob', { body: '{bad json with token=abc123' });
  const all = s.lines.join('\n'); assert.ok(s.lines.length >= 6); for (const needle of [SECRET, 'WRONG-', 'Bearer', 'abc123', 'AAAA@BBBB', 'authorization', 'password']) assert.ok(!all.includes(needle), 'leaked: ' + needle);
  for (const l of s.lines) { const o = JSON.parse(l); assert.ok(['request', 'mesh_problem', 'internal_error'].includes(o.e)); }
}));

t('request log records validated op, account/group names and the result; never secrets', wrap(async (s) => {
  await s.call('PUT', '/v1/accounts/bob'); await s.call('PUT', '/v1/groups/Acme'); await s.call('PUT', '/v1/groups/Acme/members/bob', { body: { preset: 'support' } });
  await s.call('GET', '/v1/groups/Acme/agent-link?os=windows'); await s.call('DELETE', '/v1/groups/Acme/members/bob'); await s.call('DELETE', '/v1/accounts/bob'); await s.call('PUT', '/v1/accounts/rivet-provisioner');
  await s.call('PUT', '/v1/accounts/BAD%20NAME');
  const reqs = s.lines.map((l) => JSON.parse(l)).filter((o) => o.e === 'request');
  const find = (op) => reqs.find((o) => o.op === op);
  assert.deepStrictEqual([find('account.create').account, find('account.create').result, find('account.create').status], ['bob', 'created=true', 201]);
  assert.deepStrictEqual([find('group.create').group, find('group.create').result], ['Acme', 'created=true']);
  const link = find('member.link'); assert.deepStrictEqual([link.group, link.account, link.result], ['Acme', 'bob', 'changed=true']);
  assert.strictEqual(find('agent-link.create').group, 'Acme'); assert.strictEqual(find('member.unlink').result, 'removed=true'); assert.strictEqual(find('account.delete').result, 'deleted=true');
  assert.ok(reqs.some((o) => o.op === 'account.create' && o.account === 'rivet-provisioner' && o.result === 'protected_account' && o.status === 409), 'refusals are logged with their code');
  assert.ok(!reqs.some((o) => String(o.account).includes('BAD')), 'unvalidated names are never logged');
  const all = s.lines.join('\n'); assert.ok(!all.includes('AAAA@BBBB') && !all.includes(SECRET));
}));
t('server.maxConnections is set (default 64, configurable)', async () => {
  let s = await start(); try { assert.strictEqual(s.api.server.maxConnections, 64); } finally { await s.close(); }
  s = await start({ RIVET_PROVISIONER_MAX_CONNECTIONS: '5' }); try { assert.strictEqual(s.api.server.maxConnections, 5); } finally { await s.close(); }
});
t('a burst of concurrent list calls costs one Mesh call per list, never one per request; a read after a write sees the write', async () => {
  const s = await start({}, { delayMs: 20 }); try {
    await s.call('PUT', '/v1/groups/Acme'); s.control.calls.length = 0; s.control.maxActive = 0;
    const rs = await Promise.all(Array.from({ length: 40 }, () => s.call('GET', '/v1/groups'))); assert.ok(rs.every((r) => r.status === 200));
    const lists = s.control.calls.filter((c) => c.action === 'meshes').length; assert.ok(lists <= 3, 'meshes list calls: ' + lists + ' for 40 requests');
    assert.ok(s.control.maxActive <= 2, 'in-flight Mesh calls: ' + s.control.maxActive);
    const [created, listed] = [await s.call('PUT', '/v1/groups/Beta'), await s.call('GET', '/v1/groups')]; assert.strictEqual(created.status, 201); assert.ok(listed.json.groups.some((g) => g.name === 'Beta'));
  } finally { await s.close(); }
});

(async () => {
  for (const [n, f] of tests) { try { await f(); console.log('PASS ' + n); } catch (e) { fails++; console.log('FAIL ' + n + '  ' + (e && e.message)); } }
  console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();

'use strict';
// The control-channel client against a local WebSocket server that speaks the same first-frame protocol as MeshCentral.
const assert = require('assert');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { MeshControl, MeshError, mintCookie } = require('../provisioner/mesh');
const KEY = 'ab'.repeat(80);
let fails = 0; const tests = []; const t = (n, f) => tests.push([n, f]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decrypt(cookie) {
  const b = Buffer.from(cookie.replace(/@/g, '+').replace(/\$/g, '/'), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(KEY, 'hex').subarray(0, 32), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(d.update(b.subarray(28), undefined, 'utf8') + d.final('utf8'));
}
// behaviour: 'ok' answers userinfo; 'noauth' answers close/noauth; 'silent' never answers; 'echo' replies to actions
async function fakeServer(behaviour = () => 'ok') {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }); const seen = { cookies: [], conns: 0, actions: [] };
  await new Promise((r) => wss.on('listening', r));
  wss.on('connection', (ws) => {
    const n = ++seen.conns; let authed = false;
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (!authed) {
        assert.strictEqual(m.action, 'urlargs'); const c = m.args.auth; seen.cookies.push(c); const o = decrypt(c); const b = behaviour(n);
        if (b === 'noauth') return ws.send(JSON.stringify({ action: 'close', cause: 'noauth' }));
        if (b === 'silent') return;
        authed = true; ws.send(JSON.stringify({ action: 'serverinfo', serverinfo: {} })); return ws.send(JSON.stringify({ action: 'userinfo', userinfo: { _id: b === 'wrongid' ? 'user//someone-else' : o.u, siteadmin: 2 } }));
      }
      seen.actions.push(m);
      if (m.action === 'users') ws.send(JSON.stringify({ action: 'users', users: [], tag: m.tag }));                       // list replies carry the tag only
      else if (m.action === 'adduser') ws.send(JSON.stringify({ action: 'adduser', responseid: m.responseid, result: 'ok' })); // writes carry the responseid
      else if (m.action === 'drop') ws.terminate();
      else if (m.action === 'event-noise') { ws.send(JSON.stringify({ action: 'event', event: {} })); ws.send(JSON.stringify({ action: 'adduser', responseid: 'other', result: 'bad' })); ws.send(JSON.stringify({ action: 'event-noise', responseid: m.responseid, result: 'ok' })); }
    });
  });
  return { wss, seen, url: `ws://127.0.0.1:${wss.address().port}/control.ashx?moreargs=1`, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }) };
}
const mk = (srv, extra = {}) => new MeshControl({ url: srv.url, tls: false, loginKey: KEY, account: 'rivet-provisioner', timeoutMs: 600, ...extra });

t('cookie: AES-256-GCM in Mesh format, carries the user id, a fresh value every time', () => {
  const a = mintCookie(KEY, 'user//x'), b = mintCookie(KEY, 'user//x');
  assert.notStrictEqual(a, b); const o = decrypt(a); assert.strictEqual(o.u, 'user//x'); assert.strictEqual(o.a, 3); assert.ok(Math.abs(o.time - Date.now() / 1000) < 5);
  assert.ok(!/[+\/]/.test(a), 'Mesh alphabet'); assert.throws(() => { const bad = Buffer.from(a.replace(/@/g, '+').replace(/\$/g, '/'), 'base64'); bad[30] ^= 1; const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(KEY, 'hex').subarray(0, 32), bad.subarray(0, 12)); d.setAuthTag(bad.subarray(12, 28)); d.update(bad.subarray(28)); d.final(); });
});
t('sign-in: first frame is urlargs with a cookie for the service account; userinfo completes it', async () => {
  const srv = await fakeServer(); const c = mk(srv);
  try { const ui = await c.connect(); assert.strictEqual(ui._id, 'user//rivet-provisioner'); assert.strictEqual(srv.seen.cookies.length, 1); assert.strictEqual(decrypt(srv.seen.cookies[0]).u, 'user//rivet-provisioner'); assert.ok(c.connected); } finally { c.close(); await srv.close(); }
});
t('a connection is reused; concurrent callers share one sign-in', async () => {
  const srv = await fakeServer(); const c = mk(srv);
  try { await Promise.all([c.connect(), c.connect(), c.request('users'), c.request('users')]); assert.strictEqual(srv.seen.conns, 1); } finally { c.close(); await srv.close(); }
});
t('replies are matched by responseid or by tag; unrelated events and other ids are ignored', async () => {
  const srv = await fakeServer(); const c = mk(srv);
  try {
    assert.deepStrictEqual((await c.request('users')).users, []); assert.strictEqual((await c.request('adduser', { username: 'x' })).result, 'ok');
    const r = await c.request('event-noise'); assert.strictEqual(r.result, 'ok');
  } finally { c.close(); await srv.close(); }
});
t('a refused sign-in is mesh_unavailable, and the client backs off instead of hammering', async () => {
  let clock = 1000000; const srv = await fakeServer(() => 'noauth'); const c = mk(srv, { now: () => clock });
  try {
    await assert.rejects(c.connect(), (e) => e instanceof MeshError && e.code === 'mesh_unavailable'); const n = srv.seen.conns;
    await assert.rejects(c.connect(), (e) => e.code === 'mesh_unavailable'); assert.strictEqual(srv.seen.conns, n, 'no new connection during back-off');
    clock += 31000; await assert.rejects(c.connect()); assert.strictEqual(srv.seen.conns, n + 1, 'retries after the back-off');
  } finally { c.close(); await srv.close(); }
});
t('a server that answers as a different user is refused', async () => {
  const srv = await fakeServer(() => 'wrongid'); const c = mk(srv, { timeoutMs: 300 });
  try { await assert.rejects(c.connect(), (e) => e.code === 'mesh_unavailable'); } finally { c.close(); await srv.close(); }
});
t('sign-in and calls time out (mesh_timeout / mesh_unavailable)', async () => {
  const srv = await fakeServer(() => 'silent'); const c = mk(srv, { timeoutMs: 200 });
  try { await assert.rejects(c.connect(), (e) => e.code === 'mesh_unavailable'); } finally { c.close(); await srv.close(); }
  const srv2 = await fakeServer(); const c2 = mk(srv2, { timeoutMs: 200 });
  try { await c2.connect(); await assert.rejects(c2.request('never-answered'), (e) => e instanceof MeshError && e.code === 'mesh_timeout'); } finally { c2.close(); await srv2.close(); }
});
t('connection loss fails pending calls, and the next call reconnects with a NEW cookie', async () => {
  const srv = await fakeServer(); const c = mk(srv);
  try {
    await c.connect(); const first = srv.seen.cookies[0];
    await assert.rejects(c.request('drop'), (e) => e.code === 'mesh_unavailable'); await sleep(50); assert.ok(!c.connected);
    await c.request('users'); assert.strictEqual(srv.seen.conns, 2); assert.notStrictEqual(srv.seen.cookies[1], first);
  } finally { c.close(); await srv.close(); }
});
t('nothing listening: mesh_unavailable, quickly', async () => {
  const c = new MeshControl({ url: 'ws://127.0.0.1:1/control.ashx?moreargs=1', tls: false, loginKey: KEY, account: 'x', timeoutMs: 500 }); const t0 = Date.now();
  try { await assert.rejects(c.connect(), (e) => e.code === 'mesh_unavailable'); assert.ok(Date.now() - t0 < 1500); } finally { c.close(); }
});
(async () => {
  for (const [n, f] of tests) { try { await f(); console.log('PASS ' + n); } catch (e) { fails++; console.log('FAIL ' + n + '  ' + (e && e.message)); } }
  console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();

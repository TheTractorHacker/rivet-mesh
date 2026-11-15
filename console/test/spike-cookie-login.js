// Spike: can a MeshCentral auth cookie (no password) sign the console in via the urlargs first frame, and open a tunnel?
// Usage: node test/spike-cookie-login.js <cookie>   (cookie minted with: node meshcentral --logintoken user//<name>, test server stopped)
// Against the throwaway test server only (https://localhost:4431). Never prints the cookie.
const crypto = require('crypto');
const WebSocket = require('ws');
const { probeCert } = require('../dist/mesh.js');
const { openTunnel } = require('../dist/tunnel.js');
const cookie = process.argv[2]; const S = 'https://localhost:4431';
const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) process.exitCode = 1; };
(async () => {
  const p = await probeCert(S); const pin = p.hash;
  const wsOpts = () => ({ rejectUnauthorized: false, checkServerIdentity: (_h, cert) => (crypto.createHash('sha384').update(cert.raw).digest('hex') === pin ? undefined : new Error('pin')) });
  const ws = new WebSocket('wss://localhost:4431/control.ashx?moreargs=1', wsOpts());
  const waiters = []; let serverinfo = null, userinfo = null, closed = null;
  ws.on('open', () => ws.send(JSON.stringify({ action: 'urlargs', args: { auth: cookie } })));
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.action === 'close') { closed = m; return; }
    if (m.action === 'serverinfo') serverinfo = m; if (m.action === 'userinfo') userinfo = m.userinfo;
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].match(m)) { waiters[i].res(m); waiters.splice(i, 1); }
  });
  const wait = (match, ms = 10000) => new Promise((res, rej) => { waiters.push({ match, res }); setTimeout(() => rej(new Error('timeout waiting for reply')), ms); });
  await new Promise((r) => setTimeout(r, 2000));
  if (closed) { ok('signed in with cookie only', false, `server closed: ${closed.cause} ${closed.msg}`); process.exit(1); }
  ok('signed in with an auth cookie ONLY (first-frame auth, no password, no header)', !!serverinfo);
  ok('server identifies the technician', !!(userinfo && userinfo._id), userinfo && userinfo._id);
  const shim = {
    server: S, domainPrefix: '', wsUrl: (e, q) => `wss://localhost:4431/${e}${q ? '?' + q : ''}`, send: (o) => ws.send(JSON.stringify(o)), wsOptions: wsOpts,
    authCookie: async () => { const w = wait((m) => m.action === 'authcookie'); ws.send(JSON.stringify({ action: 'authcookie' })); const r = await w; return { cookie: r.cookie, rcookie: r.rcookie }; },
  };
  const nw = wait((m) => m.action === 'nodes'); ws.send(JSON.stringify({ action: 'meshes' })); await new Promise((r) => setTimeout(r, 500)); ws.send(JSON.stringify({ action: 'nodes' }));
  const nodes = await nw; const list = Object.values(nodes.nodes).flat();
  ok('device list over the cookie session', list.length >= 1, `devices=${list.length}`);
  const t = await openTunnel(shim, list[0]._id, 1, { cols: 80, rows: 24 }); let out = '';
  t.on('binary', (b) => { out += b.toString(); });
  await new Promise((r) => setTimeout(r, 1200)); t.sendText('echo COOKIE_$((6*7))\n'); await new Promise((r) => setTimeout(r, 1800));
  ok('terminal tunnel opened and used with the cookie session', out.includes('COOKIE_42'));
  t.close(); ws.close(); process.exit(process.exitCode || 0);
})().catch((e) => { console.log('ERROR', e.message); process.exit(1); });

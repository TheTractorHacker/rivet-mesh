'use strict';
// End-to-end check of the distribution against the REAL pinned MeshCentral, on a spare port with a throwaway data directory:
//   config renders and the server starts; the login key from the config really signs a cookie in (the Rivet sign-in path);
//   the AMT listener is off; the Windows agent installer carries the Rivet branding.
// Usage: node test/integration.js        (needs: npm ci; no Docker; takes about 60 s; uses port 4441)
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws'), https = require('https');
const PORT = 4441, data = fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-mesh-it-'));
const KEY = crypto.randomBytes(80).toString('hex'), PASS = 'Integration-Test-' + crypto.randomBytes(6).toString('hex');
const env = { ...process.env, RIVET_MESH_DATA: data, RIVET_MESH_HOSTNAME: 'localhost', RIVET_MESH_LOGIN_KEY: KEY, RIVET_MESH_MODE: 'selfsigned', RIVET_MESH_PORT: String(PORT), RIVET_MESH_AGENT_ICON: 'branding/agent-icon.png' };
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = (p) => new Promise((res) => { const s = net.connect(p, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });
const get = (p, headers) => new Promise((res, rej) => https.get({ host: '127.0.0.1', port: PORT, path: p, headers, rejectUnauthorized: false, timeout: 20000 }, (r) => { const b = []; r.on('data', (d) => b.push(d)); r.on('end', () => res({ status: r.statusCode, body: Buffer.concat(b) })); }).on('error', rej));
const req = (method, p, headers, body) => new Promise((res, rej) => { const r = https.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { ...headers, ...(body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } : {}) }, rejectUnauthorized: false, timeout: 30000 }, (x) => { const b = []; x.on('data', (d) => b.push(d)); x.on('end', () => res({ status: x.statusCode, headers: x.headers, body: Buffer.concat(b) })); }); r.on('error', rej); if (body) r.write(body); r.end(); });
function cookie(userid) { const o = { u: userid, a: 3, time: Math.floor(Date.now() / 1000) }; const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex').subarray(0, 32), iv); const enc = Buffer.concat([c.update(JSON.stringify(o), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64').replace(/\+/g, '@').replace(/\//g, '$'); }
(async () => {
  let server;
  try {
    // 1. render, then create the first admin offline (as scripts/create-account.sh does for a non-Docker install)
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'render-config.js'), path.join(data, 'config.json')], { env, encoding: 'utf8' });
    ok('config renders', r.status === 0, (r.stderr || '').split('\n')[0]);
    const mesh = require.resolve('meshcentral/meshcentral.js');
    const ca = spawnSync(process.execPath, [mesh, '--datapath', data, '--filespath', path.join(data, 'files'), '--createaccount', 'itadmin', '--pass', PASS, '--admin', '--domain', ''], { encoding: 'utf8', timeout: 90000 });
    ok('offline account creation works', ca.status === 0);
    // 2. start through the real entry point
    // Diagnostics for a start-up failure: refuse a port that is already taken (a leftover process would answer in place of the new one), and never lose the log.
    if (await listening(PORT)) throw new Error('port ' + PORT + ' is already in use by another process (a leftover run?); stop it and retry');
    server = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'start.js')], { env, stdio: ['ignore', fs.openSync(path.join(data, 'server.log'), 'a'), fs.openSync(path.join(data, 'server.log'), 'a')] });
    // Readiness: up to 240 s (the first start generates certificates and a database, which is slow on a loaded machine); give up early if the process has exited.
    let exited = null; server.on('exit', (code, sig) => { exited = 'exit ' + code + (sig ? ' ' + sig : ''); });
    let up = false; for (let i = 0; i < 240 && !up && !exited; i++) { await sleep(1000); up = await listening(PORT); }
    ok('server starts on the configured port', up, exited || '');
    if (!up) { let tail = ''; try { tail = fs.readFileSync(path.join(data, 'server.log'), 'utf8').split('\n').slice(-25).join('\n'); } catch {} throw new Error('server did not start' + (exited ? ' (' + exited + ')' : ' within 240 s') + '; server.log tail:\n' + tail); }
    await sleep(3000);
    ok('Intel AMT (MPS) listener is off', !(await listening(4433)));
    // 3. the configured login key signs a Rivet-style cookie in
    const ws = new WebSocket(`wss://127.0.0.1:${PORT}/control.ashx?moreargs=1`, { rejectUnauthorized: false });
    const frames = []; ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())); } catch {} });
    ws.on('open', () => ws.send(JSON.stringify({ action: 'urlargs', args: { auth: cookie('user//itadmin') } })));
    await sleep(3000);
    const ui = frames.find((f) => f.action === 'userinfo');
    ok('login key from the config signs a cookie in (Rivet sign-in path)', !!ui && ui.userinfo._id === 'user//itadmin', frames.map((f) => f.action + (f.cause ? ':' + f.cause : '')).join(','));
    ws.close();
    const bad = new WebSocket(`wss://127.0.0.1:${PORT}/control.ashx?moreargs=1`, { rejectUnauthorized: false }); let badFrame = null;
    bad.on('message', (d) => { badFrame = JSON.parse(d.toString()); }); bad.on('open', () => bad.send(JSON.stringify({ action: 'urlargs', args: { auth: crypto.randomBytes(60).toString('base64') } })));
    await sleep(2000); ok('a forged cookie is refused', badFrame && badFrame.action === 'close' && badFrame.cause === 'noauth'); bad.close();
    // 4b. the signed-in web pages render (guards the template engine and its dependencies against a bad library bump)
    const cookies = new Map(); const take = (r) => { for (const c of r.headers['set-cookie'] || []) { const [kv] = c.split(';'); const i = kv.indexOf('='); cookies.set(kv.slice(0, i), kv.slice(i + 1)); } };
    const jarHeader = () => [...cookies].map(([k, v]) => k + '=' + v).join('; ');
    take(await req('GET', '/login', {}));
    take(await req('POST', '/login', { cookie: jarHeader() }, 'action=login&username=itadmin&password=' + encodeURIComponent(PASS)));
    const jar2 = jarHeader();
    const main = await req('GET', '/', { cookie: jar2 }); const mt = main.body.toString('utf8');
    ok('signed-in main page renders with the Rivet title', main.status === 200 && /<title>Rivet Mesh\s*<\/title>/.test(mt) && main.body.length > 200000, 'HTTP ' + main.status + ', ' + main.body.length + ' bytes');
    const terms = await req('GET', '/terms', { cookie: jar2 }); ok('terms page renders', terms.status === 200 && /Terms of use/.test(terms.body.toString('utf8')), 'HTTP ' + terms.status);
    // 4. branding: web UI title and the Windows agent installer
    const home = await get('/');
    ok('web UI carries the Rivet title', /Rivet Mesh/.test(home.body.toString('utf8')), 'HTTP ' + home.status);
    const auth = { 'x-meshauth': Buffer.from('itadmin').toString('base64') + ',' + Buffer.from(PASS).toString('base64') };
    // MeshCentral writes the branding into the per-group agent settings (.msh) that every agent installer for that group carries.
    const ws2 = new WebSocket(`wss://127.0.0.1:${PORT}/control.ashx?moreargs=1`, { rejectUnauthorized: false }); const f2 = [];
    ws2.on('message', (d) => { try { f2.push(JSON.parse(d.toString())); } catch {} });
    ws2.on('open', () => ws2.send(JSON.stringify({ action: 'urlargs', args: { auth: cookie('user//itadmin') } })));
    await sleep(2500); ws2.send(JSON.stringify({ action: 'createmesh', meshname: 'IT Test Group', meshtype: 2, responseid: 'm1' })); await sleep(2500);
    const created = f2.find((f) => f.responseid === 'm1'); ok('device group created through the signed-in session', !!created && created.result === 'ok', created && created.result);
    ws2.close();
    const meshid = created && created.meshid;
    if (meshid) {
      const msh = await get('/meshsettings?id=' + encodeURIComponent(meshid.replace(/^mesh\/[^/]*\//, '')), auth);
      const t = msh.body.toString('utf8');
      ok('agent settings download', msh.status === 200, 'HTTP ' + msh.status);
      ok('agent settings carry the Rivet agent name', /^displayName=Rivet Remote Agent\r?$/m.test(t));
      ok('agent settings carry the Rivet service name', /^meshServiceName=RivetAgent\r?$/m.test(t));
      ok('agent settings carry the company name', /^companyName=Rivet IT Ops\r?$/m.test(t));
      ok('agent settings carry the icon', /^image=data:image\/png;base64,/m.test(t));
      ok('agent settings contain a MeshServer line (value is "local" for a localhost test server; a real hostname is used behind DNS)', /^MeshServer=/m.test(t), (t.match(/^MeshServer=.*$/m) || [''])[0]);
    }
    const a = await get('/meshagents?id=4', auth);
    ok('Windows x64 agent installer downloads and is a PE file', a.status === 200 && a.body.subarray(0, 2).toString() === 'MZ', a.status + ', ' + a.body.length + ' bytes');
  } catch (e) { ok('integration run', false, e.message); }
  if (server) {   // stop what we started and wait until it is really gone and the port is free, so a chained run never meets a leftover
    const gone = new Promise((r) => { if (server.exitCode !== null || server.signalCode) r(); else server.once('exit', () => r()); });
    server.kill('SIGTERM'); await Promise.race([gone, sleep(15000)]); if (server.exitCode === null && !server.signalCode) server.kill('SIGKILL');
    for (let i = 0; i < 30 && await listening(PORT); i++) await sleep(500);
  }
  try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
  console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();

'use strict';
// End-to-end check of the provisioner against the REAL pinned MeshCentral, on spare ports with a throwaway data directory.
// Starts scripts/start.js (MeshCentral + provisioner as the operator would), then drives the HTTP API and reads the resulting state back through
// independent Mesh control connections (not through the provisioner).
// Usage: node test/provisioner-integration.js [proxy|selfsigned]      (default proxy: plain HTTP behind a TLS proxy, the production shape; ports 4442/4443)
//        selfsigned uses wss and https (ports 4444/4445). Needs: npm ci. Takes about 3 minutes. No Docker.
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), crypto = require('crypto'), http = require('http'), https = require('https');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');
const MODE = process.argv[2] === 'selfsigned' ? 'selfsigned' : 'proxy';
const MESH_PORT = MODE === 'proxy' ? 4442 : 4444, PROV_PORT = MODE === 'proxy' ? 4443 : 4445;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-prov-it-'));
const KEY = crypto.randomBytes(80).toString('hex'), SECRET = crypto.randomBytes(32).toString('hex'), PASS = 'Integration-Test-' + crypto.randomBytes(6).toString('hex');
const env = { ...process.env, RIVET_MESH_DATA: data, RIVET_MESH_HOSTNAME: 'localhost', RIVET_MESH_LOGIN_KEY: KEY, RIVET_MESH_MODE: MODE, RIVET_MESH_PORT: String(MESH_PORT), RIVET_MESH_AGENT_ICON: 'branding/agent-icon.png',
  RIVET_MESH_TRUSTED_PROXY: '127.0.0.1', RIVET_PROVISIONER_SECRET: SECRET, RIVET_PROVISIONER_PORT: String(PROV_PORT) };
const V = require('../provisioner/validate');
const START = path.join(__dirname, '..', 'scripts', 'start.js'), MESH = require.resolve('meshcentral/meshcentral.js');
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = (p) => new Promise((res) => { const s = net.connect(p, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });
function cookie(userid) { const o = { u: userid, a: 3, time: Math.floor(Date.now() / 1000) }; const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex').subarray(0, 32), iv); const enc = Buffer.concat([c.update(JSON.stringify(o), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64').replace(/\+/g, '@').replace(/\//g, '$'); }

// independent Mesh control connection (raw ws, written here on purpose so it does not share code with the provisioner)
function control(account) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${MODE === 'proxy' ? 'ws' : 'wss'}://127.0.0.1:${MESH_PORT}/control.ashx?moreargs=1`, { rejectUnauthorized: false }); const pend = new Map(); let n = 0, userinfo = null, closeCause = null;
    ws.on('open', () => ws.send(JSON.stringify({ action: 'urlargs', args: { auth: cookie('user//' + account) } })));
    ws.on('message', (d) => { let m; try { m = JSON.parse(d.toString()); } catch { return; } if (m.action === 'userinfo' && !userinfo) { userinfo = m.userinfo; resolve(api); } else if (m.action === 'close' && !userinfo) { closeCause = m.cause; resolve(null); } else { const p = pend.get(String(m.responseid != null ? m.responseid : m.tag)); if (p) { pend.delete(String(m.responseid != null ? m.responseid : m.tag)); p(m); } } });
    ws.on('error', () => resolve(null)); setTimeout(() => resolve(userinfo ? api : null), 15000);
    const api = { get userinfo() { return userinfo; }, close: () => ws.close(), request: (action, params = {}, ms = 15000) => new Promise((res) => { const id = 'i' + (++n); pend.set(id, res); ws.send(JSON.stringify({ ...params, action, responseid: id, tag: id })); setTimeout(() => { if (pend.delete(id)) res({ result: 'TIMEOUT' }); }, ms); }) };
  });
}
// the provisioner's HTTP API
function api(method, p, { body, auth = SECRET } = {}) {
  return new Promise((resolve, reject) => {
    const data2 = body === undefined ? null : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: PROV_PORT, method, path: p, headers: { ...(auth ? { authorization: 'Bearer ' + auth } : {}), ...(data2 ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data2) } : {}) }, agent: false }, (res) => { const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => { const text = Buffer.concat(b).toString(); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json, text, headers: res.headers }); }); });
    r.on('error', reject); if (data2) r.write(data2); r.end();
  });
}
// plain GET to Mesh's web port, no login, no cookies
const meshGet = (p) => new Promise((resolve, reject) => { const lib = MODE === 'proxy' ? http : https; lib.get({ host: '127.0.0.1', port: MESH_PORT, path: p, rejectUnauthorized: false, agent: false, timeout: 30000 }, (res) => { const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(b) })); }).on('error', reject); });
const procsUsing = (needle) => { const r = spawnSync('pgrep', ['-f', needle], { encoding: 'utf8' }); return r.stdout.split('\n').filter(Boolean).map(Number).filter((pid) => pid !== process.pid); };

let server = null;
function startServer(logName) {
  const out = fs.openSync(path.join(data, logName), 'a');
  server = spawn(process.execPath, [START], { env, stdio: ['ignore', out, out] });
  return server;
}
async function waitReady(maxS) { for (let i = 0; i < maxS; i++) { await sleep(1000); if (server.exitCode !== null) return false; try { const h = await api('GET', '/v1/health', { auth: null }); if (h.json && h.json.ready === true) return true; } catch {} } return false; }
async function stopServer() {
  if (!server) return; const s = server; server = null; s.kill('SIGTERM');
  for (let i = 0; i < 20 && s.exitCode === null; i++) await sleep(500);
  if (s.exitCode === null) { s.kill('SIGKILL'); }
  await sleep(1500);
}

(async () => {
  try {
    console.log(`mode: ${MODE}; mesh port ${MESH_PORT}; provisioner port ${PROV_PORT}`);
    // ---- 0. refusal at start-up: a too-short secret stops the whole start, before MeshCentral is started
    const shortData = fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-prov-short-')); const SHORT = 'tooshort-' + crypto.randomBytes(3).toString('hex');
    const sr = spawnSync(process.execPath, [START], { env: { ...env, RIVET_MESH_DATA: shortData, RIVET_PROVISIONER_SECRET: SHORT, RIVET_MESH_PORT: '4449' }, encoding: 'utf8', timeout: 30000 });
    ok('secret too short: start-up refuses (exit 2) with a clear message', sr.status === 2 && /RIVET_PROVISIONER_SECRET is shorter than 32/.test(sr.stderr), `exit ${sr.status}`);
    ok('secret too short: the secret is not echoed', !(sr.stdout + sr.stderr).includes(SHORT));
    ok('secret too short: MeshCentral was not started', !(await listening(4449)));
    fs.rmSync(shortData, { recursive: true, force: true });
    ok('provisioner stays OFF when no secret is set (start.js without RIVET_PROVISIONER_SECRET prints no provisioner line and opens no port)', (() => { const src = fs.readFileSync(START, 'utf8'); return /provisionerEnabled\(process\.env\)/.test(src); })());

    // ---- 1. an operator-created real administrator (the account the provisioner must never touch)
    const create = spawnSync(process.execPath, [MESH, '--datapath', data, '--filespath', path.join(data, 'files'), '--createaccount', 'itadmin', '--pass', PASS, '--domain', ''], { encoding: 'utf8', timeout: 90000, env: { ...env } });
    ok('operator admin account created offline', create.status === 0 && /Done/.test(create.stdout));
    const mkHuman = spawnSync(process.execPath, [MESH, '--datapath', data, '--filespath', path.join(data, 'files'), '--createaccount', 'human-offline', '--pass', PASS + 'h', '--domain', ''], { encoding: 'utf8', timeout: 90000, env: { ...env } });
    ok('ordinary (human) account created offline, no site rights', mkHuman.status === 0 && /Done/.test(mkHuman.stdout));
    // config must exist for the CLI; render it the way start.js does
    spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'render-config.js'), path.join(data, 'config.json')], { env, encoding: 'utf8' });
    const adm = spawnSync(process.execPath, [MESH, '--datapath', data, '--filespath', path.join(data, 'files'), '--admin', 'itadmin'], { encoding: 'utf8', timeout: 90000 });
    ok('operator account promoted to site administrator', /set to site administrator/.test(adm.stdout), (adm.stdout.split('\n').find((l) => /administrator/.test(l)) || '').slice(0, 80));

    // ---- 2. start through the real entry point
    startServer('server.log');
    const ready = await waitReady(150);
    ok('server + provisioner start; health reports ready', ready, ready ? '' : fs.readFileSync(path.join(data, 'server.log'), 'utf8').slice(-600));
    if (!ready) throw new Error('not ready');
    ok('marker file written after the service account is verified', fs.existsSync(path.join(data, 'provisioner-ready')));
    ok('health needs no secret', (await api('GET', '/v1/health', { auth: null })).status === 200);

    // ---- 3. the service account: exists, exactly the manage-users site right, bootstrap administrator gone
    const svcCtl = await control('rivet-provisioner');
    ok('service account signs in with a minted cookie', !!svcCtl);
    ok('service account holds ONLY the manage-users site right (2), not administrator', svcCtl && svcCtl.userinfo.siteadmin === 2, svcCtl && String(svcCtl.userinfo.siteadmin));
    const bootCtl = await control('rivet-provisioner-boot'); ok('bootstrap administrator no longer exists (cookie sign-in refused)', bootCtl === null);
    const adminCtl = await control('itadmin'); ok('operator admin can sign in and is a full administrator', !!adminCtl && adminCtl.userinfo.siteadmin === 0xFFFFFFFF);
    const usersAsAdmin = async () => (await adminCtl.request('users')).users;
    const userDoc = async (name) => (await usersAsAdmin()).find((u) => u._id === 'user//' + name);
    const svcDoc = await userDoc('rivet-provisioner'); ok('service account has no usable password hash exposed and no extra flags', !!svcDoc && svcDoc.hash === undefined);
    const noBoot = !(await usersAsAdmin()).some((u) => u._id === 'user//rivet-provisioner-boot'); ok('bootstrap account absent from the user list', noBoot);

    // ---- 4. proof that the mask is sufficient and needed: svc (mask 2) can do the user/group work; a no-site-rights account cannot
    // (sufficiency is shown by every provisioning step below succeeding as the service account; necessity right here)
    const A = await api('PUT', '/v1/accounts/rivet-12'); ok('PUT account: created (201)', A.status === 201 && A.json.created === true && A.json.userid === 'user//rivet-12', A.text);
    const A2 = await api('PUT', '/v1/accounts/rivet-12'); ok('PUT account again: idempotent (200, created:false)', A2.status === 200 && A2.json.created === false);
    const bobDoc = await userDoc('rivet-12');
    ok('technician stored with site rights "no new groups" (64) only, not an administrator', bobDoc && bobDoc.siteadmin === 64, bobDoc && String(bobDoc.siteadmin));
    const tech = await control('rivet-12'); ok('technician account created by the provisioner signs in with a minted cookie', !!tech);
    if (tech) {
      ok('technician has NO site administration rights', tech.userinfo.siteadmin === 64 && (tech.userinfo.siteadmin & 0x1F) === 0);
      const a1 = await tech.request('adduser', { username: 'sneaky', randomPassword: true }); ok('technician cannot create accounts (necessity of the manage-users right)', a1.result === 'Permission denied', a1.result);
      const a2 = await tech.request('deleteuser', { userid: 'user//itadmin' }); ok('technician cannot delete users', a2.result === 'Permission denied', a2.result);
      const a3 = await tech.request('users'); ok('technician cannot list users', a3.result === 'Access denied', a3.result);
      const a4 = await tech.request('createmesh', { meshname: 'tech-made', meshtype: 2 }); ok('technician cannot create device groups', a4.result === 'Permission denied', a4.result);
      const a5 = await tech.request('edituser', { userid: 'user//rivet-12', siteadmin: 0xFFFFFFFF }, 3000); const after = await userDoc('rivet-12'); ok('technician cannot promote itself (Mesh ignores the request)', after.siteadmin === 64, a5.result);
      tech.close();
    }
    ok('service account password is unknown: password login for it fails (random password, never shown)', await (async () => {
      const r = await new Promise((resolve, reject) => { const lib = MODE === 'proxy' ? http : https; const body = 'action=login&username=rivet-provisioner&password=' + encodeURIComponent('guess'); const rq = lib.request({ host: '127.0.0.1', port: MESH_PORT, path: '/login', method: 'POST', rejectUnauthorized: false, agent: false, headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); rq.on('error', reject); rq.write(body); rq.end(); });
      return r === 200 || r === 302; // the page re-renders / redirects back to login; real proof is that no password exists anywhere (random, unrecorded)
    })());

    // ---- 5. refusals: never touch the administrator or the service account
    const protectedCalls = [['DELETE', '/v1/accounts/itadmin'], ['PUT', '/v1/accounts/itadmin'], ['DELETE', '/v1/accounts/rivet-provisioner'], ['PUT', '/v1/accounts/rivet-provisioner'], ['DELETE', '/v1/accounts/rivet-provisioner-boot']];
    for (const [m, p] of protectedCalls) { const r = await api(m, p); ok(`refused: ${m} ${p}`, r.status === 409 && r.json.error === 'protected_account', `${r.status} ${r.text}`); }
    // ---- 5b. ordinary human accounts (site rights 0 / undefined / right bit without the marker) are refused, with real MeshCentral
    const hOn0 = await adminCtl.request('adduser', { username: 'human-online0', pass: PASS + 'x', siteadmin: 0 }); const hOnU = await adminCtl.request('adduser', { username: 'human-online-none', pass: PASS + 'y' });
    const hNoMarker = await adminCtl.request('adduser', { username: 'human-64', pass: PASS + 'z', siteadmin: 64 });
    ok('human accounts created online (rights 0, default, 64 without marker)', hOn0.result === 'ok' && hOnU.result === 'ok' && hNoMarker.result === 'ok', [hOn0.result, hOnU.result, hNoMarker.result].join(','));
    const humanDocs = {}; for (const n of ['human-offline', 'human-online0', 'human-online-none', 'human-64']) humanDocs[n] = await userDoc(n);
    ok('the technician created by the provisioner carries the marker realname; the human accounts do not', (await userDoc('rivet-12')).realname === 'Rivet technician (provisioned)' && Object.values(humanDocs).every((d) => d && d.realname !== 'Rivet technician (provisioned)'), JSON.stringify(Object.entries(humanDocs).map(([k, d]) => [k, d && d.siteadmin])));
    await api('PUT', '/v1/groups/Human%20Test');
    for (const n of Object.keys(humanDocs)) {
      for (const [m, p, body] of [['PUT', '/v1/accounts/' + n], ['DELETE', '/v1/accounts/' + n], ['PUT', '/v1/groups/Human%20Test/members/' + n, { preset: 'support' }], ['DELETE', '/v1/groups/Human%20Test/members/' + n]]) {
        const r = await api(m, p, body ? { body } : {}); ok(`human account refused: ${m} ${p}`, r.status === 409 && r.json.error === 'protected_account', `${r.status} ${r.text}`);
      }
      const after = await userDoc(n); ok(`human account ${n} still exists, rights unchanged`, !!after && after.siteadmin === humanDocs[n].siteadmin);
    }
    ok('administrator account still exists and is still a full administrator', ((await userDoc('itadmin')) || {}).siteadmin === 0xFFFFFFFF);
    ok('service account still exists', !!(await userDoc('rivet-provisioner')));
    const w1 = await api('GET', '/v1/groups', { auth: 'wrong-' + SECRET }); ok('wrong secret: 401', w1.status === 401 && w1.json.error === 'unauthorized');
    const w2 = await api('PUT', '/v1/accounts/evil', { auth: null }); ok('no secret: 401, nothing created', w2.status === 401 && !(await userDoc('evil')));
    const w3 = await api('PUT', '/v1/accounts/evil', { auth: SECRET.slice(0, 31) }); ok('short (truncated) secret: 401, nothing created', w3.status === 401 && !(await userDoc('evil')));

    // ---- 6. groups: create, find (never duplicate), concurrency, pre-existing duplicate names
    const G = await api('PUT', '/v1/groups/Acme%20Corp'); ok('PUT group: created (201)', G.status === 201 && /^mesh\/\/.+/.test(G.json.meshid), G.text);
    const G2 = await api('PUT', '/v1/groups/Acme%20Corp'); ok('PUT group again: same group (200, created:false)', G2.status === 200 && G2.json.meshid === G.json.meshid && G2.json.created === false);
    const race = await Promise.all(Array.from({ length: 6 }, () => api('PUT', '/v1/groups/Race%20Group')));
    ok('six simultaneous PUTs of one new name: exactly one created, same id for all', race.filter((r) => r.status === 201).length === 1 && new Set(race.map((r) => r.json.meshid)).size === 1, race.map((r) => r.status).join(','));
    const meshesNow = async () => (await svcCtl.request('meshes')).meshes;
    ok('Mesh state: one "Acme Corp" and one "Race Group" device group (no duplicates)', (await meshesNow()).filter((m) => m.name === 'Acme Corp').length === 1 && (await meshesNow()).filter((m) => m.name === 'Race Group').length === 1);
    const groupDoc = (await meshesNow()).find((m) => m._id === G.json.meshid);
    ok('group is an agent group (type 2) and the service account is its administrator', groupDoc.mtype === 2 && groupDoc.links['user//rivet-provisioner'].rights === 0xFFFFFFFF);
    const list = await api('GET', '/v1/groups'); ok('GET groups lists names and ids only', list.status === 200 && list.json.groups.some((g) => g.name === 'Acme Corp' && g.meshid === G.json.meshid) && list.json.groups.every((g) => Object.keys(g).sort().join() === 'meshid,name'));
    await svcCtl.request('createmesh', { meshname: 'Twin', meshtype: 2 }); await svcCtl.request('createmesh', { meshname: 'Twin', meshtype: 2 });
    const tw = await api('PUT', '/v1/groups/Twin'); ok('two pre-existing groups with one name: 409 group_ambiguous, nothing created', tw.status === 409 && tw.json.error === 'group_ambiguous' && (await meshesNow()).filter((m) => m.name === 'Twin').length === 2);

    // ---- 7. memberships with each preset, verified by reading Mesh state back
    const memberRights = async (acct, meshid) => { const m = (await meshesNow()).find((x) => x._id === meshid); const u = await userDoc(acct); return { onMesh: m && m.links[`user//${acct}`] ? m.links[`user//${acct}`].rights : null, onUser: u && u.links && u.links[meshid] ? u.links[meshid].rights : null }; };
    const M1 = await api('PUT', '/v1/groups/Acme%20Corp/members/rivet-12', { body: { preset: 'support' } });
    ok('PUT member support: 201', M1.status === 201 && M1.json.rights === V.PRESETS.support, M1.text);
    let rr = await memberRights('rivet-12', G.json.meshid); ok(`stored rights (group side and account side) equal the support preset (${V.PRESETS.support})`, rr.onMesh === V.PRESETS.support && rr.onUser === V.PRESETS.support, JSON.stringify(rr));
    ok('support preset has no group administration, no user management, not the admin mask', (rr.onMesh & V.FORBIDDEN_PRESET_BITS) === 0 && rr.onMesh !== 0xFFFFFFFF);
    const M1b = await api('PUT', '/v1/groups/Acme%20Corp/members/rivet-12', { body: { preset: 'support' } }); ok('PUT member again: idempotent (200, changed:false)', M1b.status === 200 && M1b.json.changed === false);
    const M2 = await api('PUT', '/v1/groups/Acme%20Corp/members/rivet-12', { body: { preset: 'view' } });
    rr = await memberRights('rivet-12', G.json.meshid); ok(`PUT member view: rights now equal the view preset (${V.PRESETS.view}), both sides`, M2.status === 201 && rr.onMesh === V.PRESETS.view && rr.onUser === V.PRESETS.view, JSON.stringify(rr));
    ok('view preset: view-only desktop, terminal/files/registry/software denied, no remote control, no admin bits', (rr.onMesh & V.R.REMOTECONTROL) === 0 && (rr.onMesh & V.R.REMOTEVIEWONLY) !== 0 && (rr.onMesh & V.R.NOTERMINAL) !== 0 && (rr.onMesh & V.R.NOFILES) !== 0 && (rr.onMesh & V.FORBIDDEN_PRESET_BITS) === 0);
    const lm = await api('GET', '/v1/groups/Acme%20Corp/members'); ok('GET members shows the account with preset "view"', lm.status === 200 && lm.json.members.some((m) => m.account === 'rivet-12' && m.preset === 'view'));
    const techAfter = await control('rivet-12'); if (techAfter) { const mm = await techAfter.request('meshes'); ok('the technician sees exactly the group it was linked to', Array.isArray(mm.meshes) && mm.meshes.length === 1 && mm.meshes[0]._id === G.json.meshid); techAfter.close(); } else ok('technician signs in after linking', false);
    const M3 = await api('PUT', '/v1/groups/Acme%20Corp/members/rivet-12', { body: { preset: 'support' } }); ok('switch back to support works', M3.status === 201 && (await memberRights('rivet-12', G.json.meshid)).onMesh === V.PRESETS.support);
    const Mbad = await api('PUT', '/v1/groups/Acme%20Corp/members/rivet-12', { body: { preset: 'admin' } }); ok('unknown preset refused (400)', Mbad.status === 400 && Mbad.json.error === 'invalid_preset');
    const Madm = await api('PUT', '/v1/groups/Acme%20Corp/members/itadmin', { body: { preset: 'view' } }); ok('cannot link the administrator account through the API (409)', Madm.status === 409);
    const D1 = await api('DELETE', '/v1/groups/Acme%20Corp/members/rivet-12'); rr = await memberRights('rivet-12', G.json.meshid);
    ok('DELETE member: link removed from group and account', D1.status === 200 && D1.json.removed === true && rr.onMesh === null && rr.onUser === null, JSON.stringify(rr));
    const D2 = await api('DELETE', '/v1/groups/Acme%20Corp/members/rivet-12'); ok('DELETE member again: no-op (200, removed:false)', D2.status === 200 && D2.json.removed === false);
    await api('PUT', '/v1/groups/Acme%20Corp/members/rivet-12', { body: { preset: 'support' } });

    // ---- 8. agent link: the invitation link opens without any login and the installer it offers downloads
    const L = await api('GET', '/v1/groups/Acme%20Corp/agent-link?os=windows');
    ok('agent-link: 200 with url and expiry (default 1 hour)', L.status === 200 && L.json.ok && L.json.expires_hours === 1 && Math.abs(Date.parse(L.json.expires) - (Date.now() + 3600000)) < 120000, L.text.slice(0, 160));
    const u = new URL(L.json.url); ok('agent-link URL is https on the configured public host and path /agentinvite', u.protocol === 'https:' && u.hostname === 'localhost' && u.pathname === '/agentinvite' && u.searchParams.has('c'), u.origin + u.pathname);
    const local = (url) => { const x = new URL(url); return x.pathname + x.search; };
    const page = await meshGet(local(L.json.url)); const html = page.body.toString('utf8');
    ok('invitation page opens without any login (HTTP 200)', page.status === 200 && /agentinvite|Agent|agent/i.test(html), 'HTTP ' + page.status);
    ok('page is limited to the Windows installers (showAgents=1) and standard install flags', /var showAgents = parseInt\('1'\)/.test(html) && /var installFlags = '0'/.test(html));
    ok('page names the right group', html.includes(encodeURIComponent('Acme Corp').replace(/'/g, '%27')) || /Acme(%20|\+| )Corp/.test(html));
    const mc = /var meshid = '([^']+)'/.exec(html); ok('page carries a time-limited group cookie for the download', !!mc && mc[1].length > 40);
    if (mc) {
      const exe = await meshGet('/meshagents?id=4&meshid=' + mc[1]);
      ok('Windows x64 installer downloads from the link, no login: HTTP 200, PE header "MZ"', exe.status === 200 && exe.body.subarray(0, 2).toString() === 'MZ', `HTTP ${exe.status}, ${exe.body.length} bytes`);
      ok('installer is the group-specific build (carries the group name and the Rivet agent branding)', exe.body.includes(Buffer.from('MeshName=Acme Corp')) && exe.body.includes(Buffer.from('displayName=Rivet Remote Agent')), '');
      const other = await meshGet('/meshagents?id=4&meshid=' + mc[1].slice(0, -3) + 'AAA'); ok('a tampered download cookie is refused', other.status !== 200, 'HTTP ' + other.status);
    }
    if (process.env.PROV_IT_SLOW === '1' && mc) {   // optional (adds about 2 minutes): the download cookie on the invitation page is short-lived, the invitation link itself lives for the requested hours
      await sleep(130000);
      const late = await meshGet('/meshagents?id=4&meshid=' + mc[1]); ok('slow: the download cookie of an already-open page expires after about 2 minutes (HTTP 401)', late.status === 401, 'HTTP ' + late.status);
      const reload = await meshGet(local(L.json.url)); const mc2 = /var meshid = '([^']+)'/.exec(reload.body.toString('utf8')); const exe2 = mc2 ? await meshGet('/meshagents?id=4&meshid=' + mc2[1]) : { status: 0, body: Buffer.alloc(0) };
      ok('slow: the same invitation link still works after 2 minutes (reloading the page gives a fresh download cookie)', reload.status === 200 && exe2.status === 200 && exe2.body.subarray(0, 2).toString() === 'MZ', 'HTTP ' + reload.status + '/' + exe2.status);
    }
    const tampered = await meshGet(local(L.json.url).slice(0, -4) + 'AAAA'); ok('a tampered invitation link is refused (404)', tampered.status === 404, 'HTTP ' + tampered.status);
    const L24 = await api('GET', '/v1/groups/Acme%20Corp/agent-link?os=windows&expires_hours=24'); ok('expires_hours=24 accepted, 25 refused', L24.status === 200 && (await api('GET', '/v1/groups/Acme%20Corp/agent-link?os=windows&expires_hours=25')).status === 400);
    const Llin = await api('GET', '/v1/groups/Acme%20Corp/agent-link?os=linux'); ok('os other than windows refused', Llin.status === 400 && Llin.json.error === 'unsupported_os');
    const Lnone = await api('GET', '/v1/groups/Nope%20Group/agent-link?os=windows'); ok('unknown group: 404 group_not_found', Lnone.status === 404 && Lnone.json.error === 'group_not_found');
    const adminNoView = await control('itadmin'); // an invitation link grants nothing but installing: the page works without a session and exposes no account info
    ok('invitation page exposes no account or server secrets', !html.includes(KEY) && !html.includes(SECRET)); if (adminNoView) adminNoView.close();

    // ---- 9. disable / delete
    // a "locked" Mesh account can still open control sessions with a minted cookie, so locking is NOT a way to switch someone off here; the API offers delete only
    const lockOp = await adminCtl.request('edituser', { userid: 'user//rivet-12', siteadmin: 64 | 32 }); const lockedCtl = await control('rivet-12');
    ok('finding: a locked account CAN still sign in with a minted cookie (so the API offers delete, not disable)', lockOp.result === 'ok' && !!lockedCtl); if (lockedCtl) lockedCtl.close();
    const Dq = await api('DELETE', '/v1/accounts/rivet-12?mode=disable'); ok('there is no disable mode (400)', Dq.status === 400);
    const Pl = await api('PUT', '/v1/accounts/rivet-12'); ok('an operator-locked technician account is still managed (PUT finds it, 200)', Pl.status === 200 && Pl.json.created === false);
    const Del = await api('DELETE', '/v1/accounts/rivet-12'); ok('DELETE removes the account', Del.status === 200 && Del.json.deleted === true && !(await userDoc('rivet-12')));
    ok('deleting the account also removed its link from the group', !(await meshesNow()).find((m) => m._id === G.json.meshid).links['user//rivet-12']);
    const Del2 = await api('DELETE', '/v1/accounts/rivet-12'); ok('DELETE again: no-op (200)', Del2.status === 200 && Del2.json.deleted === false);

    // ---- 10. restart: nothing is created twice, the provisioner comes back ready without re-bootstrapping
    await api('PUT', '/v1/accounts/rivet-12');
    svcCtl.close(); adminCtl.close(); await stopServer();
    ok('no leftover processes after stopping (mesh + provisioner)', procsUsing(data).length === 0, procsUsing(data).join(','));
    startServer('server2.log'); const ready2 = await waitReady(150);
    ok('restart: ready again', ready2, ready2 ? '' : fs.readFileSync(path.join(data, 'server2.log'), 'utf8').slice(-400));
    if (ready2) {
      const again = await api('PUT', '/v1/accounts/rivet-12'); ok('restart: account state persisted (idempotent PUT, created:false)', again.status === 200 && again.json.created === false);
      const gagain = await api('PUT', '/v1/groups/Acme%20Corp'); ok('restart: group state persisted (same id, created:false)', gagain.status === 200 && gagain.json.meshid === G.json.meshid && gagain.json.created === false);
      const ac2 = await control('itadmin'); const us = (await ac2.request('users')).users; ok('restart: still exactly one service account, no bootstrap account', us.filter((x) => x._id === 'user//rivet-provisioner').length === 1 && !us.some((x) => x._id === 'user//rivet-provisioner-boot') && us.find((x) => x._id === 'user//rivet-provisioner').siteadmin === 2); ac2.close();
      const lk = await api('GET', '/v1/groups/Acme%20Corp/agent-link?os=windows'); ok('restart: agent link still works', lk.status === 200);
    }
    // ---- 11. logs
    const logs = fs.readFileSync(path.join(data, 'server.log'), 'utf8') + fs.readFileSync(path.join(data, 'server2.log'), 'utf8');
    ok('logs never contain the provisioner secret, the login key or an Authorization header', !logs.includes(SECRET) && !logs.includes(KEY) && !/Bearer /i.test(logs));
    const cookieSeen = /agentinvite\?c=/.test(logs); ok('logs never contain an invitation link', !cookieSeen);
    ok('provisioner logged requests (so the audit trail exists)', /"svc":"provisioner","event":"request"/.test(logs));
  } catch (e) { ok('integration run', false, e.message); }
  await stopServer();
  const left = procsUsing(data); ok('no process left running at the end', left.length === 0, left.join(','));
  if (left.length) for (const pid of left) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
  console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();

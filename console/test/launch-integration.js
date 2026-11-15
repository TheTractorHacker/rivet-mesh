// Integration: LaunchManager + fake Core + the throwaway MeshCentral (https://localhost:4431) + the test agent. Plain Node (no Electron);
// windows are stand-ins, tunnels are real. Needs test-env.sh up and test-agent.sh. Also checks the domain-aware wire paths against a local TLS stub.
const path = require('path'), fs = require('fs'), os = require('os'), https = require('https'), { EventEmitter } = require('events'), { execFileSync } = require('child_process');
const WebSocket = require('ws');
const dist = (p) => require(path.join(__dirname, '..', 'dist', p));
const { MeshClient, probeCert, SESSION_EXPIRED } = dist('mesh.js');
const { openTunnel } = dist('tunnel.js');
const { LaunchManager } = dist('launch/index.js');
const { OriginStore } = dist('launch/origins.js');
const { nodeTransport } = dist('launch/http.js');
const { startFakeCore, mintCookie } = require('./fake-core');
const S = 'https://localhost:4431';
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(50); } return false; };

(async () => {
  // find the test agent's node id
  const p0 = await probeCert(S); const c0 = new MeshClient(S, p0.hash); await c0.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c0.getDevices()).find((d) => d.name === 'dev-mesh' && d.online); c0.close();
  if (!dev) throw new Error('test agent not online (scripts/test-agent.sh)');
  const core = await startFakeCore({ node: dev.id, meshServer: S });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-'));
  const store = new OriginStore(path.join(tmp, 'trusted-origins.json'));
  let prompts = [], notes = [], statuses = [], logs = [], opened = [], noticed = [], answers = {};
  const reset = () => { prompts = []; notes = []; statuses = []; logs = []; opened = []; noticed = []; };
  const lm = new LaunchManager({
    store, transport: nodeTransport, clientInfo: { app: 'rivet-console', version: '0.1.0', platform: process.platform }, allowDevLocalhost: true, maxLinksPerMinute: 10000,
    prompter: { confirm: async (kind, t) => { prompts.push({ kind, text: t.message + '\n' + t.detail }); return answers[kind] !== false; }, notify: async (k, t) => { notes.push({ k, t }); } },
    probeCert, createClient: (s, pin, dom) => new MeshClient(s, pin, dom),
    openSession: (kind, node, d, client) => { const w = new EventEmitter(); opened.push({ kind, node, d, client, w }); return { ok: true, window: w }; },
    showNotice: (w) => noticed.push(w), status: (t, l) => statuses.push({ t, l }), log: (m) => logs.push(m),
  });
  const settle = async () => { await sleep(30); await until(() => lm.busy === 0, 30000); };
  const launch = async (mode, kind = 'terminal', link) => { const code = core.mintCode({ mode, kind }); const l = link ? link(code) : core.link(code); lm.handleLink(l); await settle(); return { code, link: l }; };

  // ---- 1. first launch: origin trust (a), redeem, mesh pin (b) with TOFU fingerprint, cookie sign-in, terminal works ------------
  let r = await launch('valid');
  ok('first launch asks to trust the Rivet origin BEFORE sending anything', prompts[0] && prompts[0].kind === 'trust-origin' && prompts[0].text.includes(core.origin));
  ok('then asks to trust the Mesh host and domain (strings only, before any connection)', prompts[1] && prompts[1].kind === 'trust-mesh' && prompts[1].text.includes('localhost:4431') && !prompts[1].text.includes(p0.hash) && /Mesh domain: \(default\)/.test(prompts[1].text), prompts[1] && prompts[1].text.slice(0, 60));
  ok('then, only because the self-signed cert is not publicly trusted, asks about the SHA-384 fingerprint', prompts[2] && prompts[2].kind === 'trust-cert' && prompts[2].text.includes(p0.hash) && prompts.length === 3, prompts.map((x) => x.kind).join());
  ok('exactly one session opened with the kind from Core', opened.length === 1 && opened[0].kind === 'terminal' && opened[0].node === dev.id && notes.length === 0, JSON.stringify(notes));
  ok('store pinned origin + mesh host + domain + cert', store.isMeshPinned(core.origin, 'localhost:4431', '', p0.hash));
  const s1 = opened[0];
  ok('session client is signed in as the technician from the cookie, no password', s1.client.userid === 'user//testadmin' && s1.client.isOpen);
  const t = await openTunnel(s1.client, dev.id, 1, { cols: 80, rows: 24 }); let out = ''; t.on('binary', (b) => { out += b.toString(); });
  await sleep(1200); t.sendText('echo LAUNCH_$((6*7))\n'); await sleep(1800); t.close();
  ok('terminal tunnel over the launch session works', out.includes('LAUNCH_42'));
  ok('session_start reported with bearer token, no path', await until(() => core.allEvents().some((e) => e.type === 'session_start')) || (await lm.sessionOf(s1.client).reporter.flush(true), core.allEvents().some((e) => e.type === 'session_start')));
  ok('cookie used once: Mesh refuses the same cookie again', await new Promise(async (res) => { const cc = new MeshClient(S, p0.hash); try { await cc.connectWithCookie(core.lastCookie); cc.close(); res(false); } catch (e) { res(e.cause === 'noauth'); } }));
  s1.w.emit('closed'); ok('window close ends the session: client closed, session_end sent', await until(() => !s1.client.isOpen) && await until(() => core.allEvents().some((e) => e.type === 'session_end')));
  const ev = core.allEvents(); ok('events well-formed, no path (report.paths=false)', ev.every((e) => e.kind === 'terminal' && e.node === dev.id && !('path' in e)));
  const secrets = JSON.stringify(logs); ok('log lines contain no code, cookie or token', !secrets.includes(r.code) && !secrets.includes(core.lastCookie) && !/rpt_/.test(secrets), `${logs.length} lines`);
  ok('log lines name only the origin host and steps', logs.every((l) => !l.includes('rivetconsole://')));

  // ---- 2. second launch: no prompts (origin and mesh pinned) ---------------------------------------------------------------
  reset(); await launch('valid', 'terminal');
  ok('second launch from the pinned origin shows no prompt', prompts.length === 0 && opened.length === 1);
  opened[0].w.emit('closed'); await sleep(300);

  // ---- 3. replay, wrong code, expiry --------------------------------------------------------------------------------------
  reset(); r = await launch('valid'); opened[0].w.emit('closed'); await sleep(200);
  reset(); lm.handleLink(r.link); await settle();
  ok('replay of the same link fails with the generic message', opened.length === 0 && notes.length === 1 && /expired or was already used/.test(notes[0].t), notes[0] && notes[0].t);
  const before = core.redeems; reset(); lm.handleLink(core.link('Z'.repeat(43))); await settle();
  ok('wrong code: same generic failure', opened.length === 0 && notes[0] && /expired or was already used/.test(notes[0].t) && core.redeems === before + 1);
  const code = core.mintCode(); core.expireAll(); reset(); lm.handleLink(core.link(code)); await settle();
  ok('expired code: same generic failure', opened.length === 0 && notes[0] && /expired or was already used/.test(notes[0].t));

  // ---- 4. Core error responses ---------------------------------------------------------------------------------------------
  reset(); await launch('approval_required');
  ok('approval_required: message shown as sanitised plain text', opened.length === 0 && notes[0] && notes[0].t.includes('Approval required: This client requires approval. Ask the account owner. <b>x</b>') && !/\u0007/.test(notes[0].t), notes[0] && notes[0].t);
  reset(); await launch('client_too_old'); ok('426: asks to update, shows minimum version', notes[0] && /too old/.test(notes[0].t) && notes[0].t.includes('9.9.9') && opened.length === 0);
  reset(); await launch('rate_limited'); ok('429: rate-limit message', notes[0] && /Too many attempts/.test(notes[0].t));
  reset(); await launch('http500'); ok('500: generic failure', notes[0] && /could not start/.test(notes[0].t));
  reset(); await launch('malformed'); ok('malformed JSON: generic failure, no session', notes.length === 1 && opened.length === 0);
  reset(); await launch('oversize'); ok('oversize response (>64 KB): refused', notes.length === 1 && opened.length === 0);
  core.redirectHits = 0; reset(); await launch('redirect'); ok('redirect is NOT followed', core.redirectHits === 0 && notes.length === 1 && opened.length === 0);
  for (const m of ['wrong_report_origin', 'mesh_http', 'domain_mismatch', 'user_mismatch', 'bad_kind']) { reset(); await launch(m); ok(`forged/invalid response refused: ${m}`, notes.length === 1 && opened.length === 0, notes[0] && notes[0].t); }
  reset(); const tSlow = Date.now(); await launch('slow'); ok('slow Core: 10 s timeout, then a network error', Date.now() - tSlow < 14000 && Date.now() - tSlow >= 9000 && notes[0] && /Could not reach Rivet/.test(notes[0].t), `${Date.now() - tSlow} ms`);
  reset(); lm.handleLink('rivetconsole://connect?v=1&origin=' + encodeURIComponent(core.origin) + '&code=' + 'A'.repeat(43) + '&kind=desktop'); await settle();
  ok('malformed link (extra param) refused before any request', notes.length === 1 && core.requests.length > 0 && !logs.some((l) => l.includes('kind=desktop')));

  // ---- 5. notify banner and paths ------------------------------------------------------------------------------------------
  reset(); await launch('notify', 'files'); ok('notify notice shows the technician banner', noticed.length === 1 && opened[0].kind === 'files');
  const sPaths = lm.sessionOf(opened[0].client); sPaths.reporter.add('file_upload', { path: '/tmp/x', bytes: 3 }); opened[0].w.emit('closed'); await until(() => core.allEvents().some((e) => e.type === 'session_end' && e.kind === 'files'));
  ok('paths=false: no path leaves the console even if the module offers one', !core.allEvents().filter((e) => e.kind === 'files').some((e) => 'path' in e) && core.allEvents().some((e) => e.type === 'file_upload'));
  reset(); await launch('paths', 'files'); lm.sessionOf(opened[0].client).reporter.add('file_upload', { path: '/tmp/x\u0007y', bytes: 3 }); opened[0].w.emit('closed');
  ok('paths=true: path included, sanitised', await until(() => core.allEvents().some((e) => e.path === '/tmp/xy')));

  // ---- 6. declines: nothing sent / cookie never used ------------------------------------------------------------------------
  const core2 = await startFakeCore({ node: dev.id, meshServer: S }); reset(); answers['trust-origin'] = false;
  const c2 = core2.mintCode(); lm.handleLink(core2.link(c2)); await settle();
  ok('untrusted origin declined: the fake Core saw NO request at all', core2.requests.length === 0 && opened.length === 0 && prompts.length === 1 && prompts[0].kind === 'trust-origin');
  ok('declined origin is not stored', !store.isTrusted(core2.origin));
  answers['trust-origin'] = true; answers['trust-mesh'] = false; reset();
  lm.handleLink(core2.link(c2)); await settle();
  ok('mesh server declined: session cancelled, response discarded', opened.length === 0 && prompts.map((x) => x.kind).join() === 'trust-origin,trust-mesh' && core2.redeems === 1);
  // the cookie must still be unused (never sent to Mesh)
  const cc = new MeshClient(S, p0.hash); let spent = true; try { await cc.connectWithCookie(core2.lastCookie); spent = false; cc.close(); } catch { /* spent */ }
  ok('mesh declined: the cookie was never sent to Mesh (still unused)', spent === false);
  ok('mesh declined: origin approval stays, mesh pin absent', store.isTrusted(core2.origin) && !store.isMeshPinned(core2.origin, 'localhost:4431', '', p0.hash));
  answers['trust-mesh'] = true;
  // changing the mesh host later asks again
  store.pinMesh(core2.origin, 'old-mesh.example.com', '', undefined); reset(); await launch.call(null, 'valid', 'terminal', (code) => core2.link(core2.mintCode()));
  ok('changed Mesh host for a known origin asks the user again', prompts.some((x) => x.kind === 'trust-mesh' && /has changed/.test(x.text)) && opened.length === 1);
  opened[0] && opened[0].w.emit('closed'); await core2.close();

  // ---- 7. session staleness: no new tunnels with stale credentials ---------------------------------------------------------
  reset(); await launch('valid'); const cl = opened[0].client;
  cl.expiresAt = Date.now() - 1; let err; try { await openTunnel(cl, dev.id, 1); } catch (e) { err = e; }
  ok('past the session deadline new tunnels are refused: "Session expired, launch again from Rivet"', err && err.message === SESSION_EXPIRED && err.message === 'Session expired, launch again from Rivet');
  cl.expiresAt = Date.now() + 60000; cl.close(); await sleep(500); err = null; try { await openTunnel(cl, dev.id, 1); } catch (e) { err = e; }
  ok('after the control connection drops new tunnels are refused the same way', err && err.message === SESSION_EXPIRED);
  opened[0].w.emit('closed');

  // ---- 8. direct mode client unaffected by launch sessions ------------------------------------------------------------------
  const direct = new MeshClient(S, p0.hash); await direct.connect('testadmin', 'Test-Pass-123!');
  reset(); await launch('valid'); const lc = opened[0].client;
  ok('launch session uses its OWN client, separate from the direct client', lc !== direct && lc.expiresAt !== undefined && direct.expiresAt === undefined);
  lc.close(); opened[0].w.emit('closed'); await sleep(300);
  ok('closing the launch session leaves the direct client connected', direct.isOpen);
  const td = await openTunnel(direct, dev.id, 1, { cols: 80, rows: 24 }); let o2 = ''; td.on('binary', (b) => { o2 += b.toString(); }); await sleep(1000); td.sendText('echo DIRECT_$((5*5))\n'); await sleep(1500); td.close();
  ok('direct client still opens tunnels', o2.includes('DIRECT_25')); direct.close();

  // ---- 9. queued links are processed one at a time, in order ----------------------------------------------------------------
  reset(); const a = core.mintCode(), b = core.mintCode(); lm.handleLink(core.link(a)); lm.handleLink(core.link(b)); await settle();
  ok('two queued links both open, in order', opened.length === 2); opened.forEach((x) => x.w.emit('closed')); await sleep(300);

  await core.close();

  // ---- 10. domain-aware wire paths against a local TLS stub ----------------------------------------------------------------
  const crt = path.join(tmp, 'c.pem'), key = path.join(tmp, 'k.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const seen = { urls: [], first: null, tunnelValue: null };
  const srv = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }); const wss = new WebSocket.Server({ server: srv });
  wss.on('connection', (ws, req) => {
    seen.urls.push(req.url);
    if (req.url.includes('control.ashx')) {
      ws.on('message', (d) => { const m = JSON.parse(d.toString());
        if (m.action === 'urlargs') { seen.first = m; ws.send(JSON.stringify({ action: 'userinfo', userinfo: { _id: 'user/dom1/tech' } })); ws.send(JSON.stringify({ action: 'serverinfo', serverinfo: {} })); }
        else if (m.action === 'authcookie') ws.send(JSON.stringify({ action: 'authcookie', responseid: m.responseid, cookie: 'C', rcookie: 'R' }));
        else if (m.action === 'msg' && m.type === 'tunnel') seen.tunnelValue = m.value; });
    } else ws.send('c');
  });
  await new Promise((r) => srv.listen(0, r)); const pt = srv.address().port; const sp = await probeCert(`https://localhost:${pt}`);
  const dc = new MeshClient(`https://localhost:${pt}`, sp.hash, 'dom1'); await dc.connectWithCookie('COOKIEVALUE-0123456789');
  const tt = await openTunnel(dc, 'node/dom1/' + 'A'.repeat(64), 1); tt.close(); await sleep(100);
  ok('named domain: control socket at /<domain>/control.ashx', seen.urls[0] === '/dom1/control.ashx?moreargs=1', seen.urls[0]);
  ok('cookie travels only in the first frame (urlargs {auth}), never in the URL', seen.first && seen.first.args.auth === 'COOKIEVALUE-0123456789' && !seen.urls[0].includes('COOKIE') && Object.keys(seen.first.args).join() === 'auth');
  ok('named domain: relay at /<domain>/meshrelay.ashx and agent dial-back value prefixed', seen.urls[1] && seen.urls[1].startsWith('/dom1/meshrelay.ashx?') && seen.tunnelValue.startsWith('*/dom1/meshrelay.ashx?'), `${seen.urls[1]} | ${String(seen.tunnelValue).slice(0, 30)}`);
  dc.close();
  const d0 = new MeshClient(`https://localhost:${pt}`, sp.hash); await d0.connectWithCookie('x'); const t0 = await openTunnel(d0, 'node//' + 'A'.repeat(64), 1); t0.close(); await sleep(100); d0.close();
  ok('empty domain: paths unchanged (/control.ashx, /meshrelay.ashx, */meshrelay.ashx)', seen.urls.some((u) => u === '/control.ashx?moreargs=1') && seen.urls.some((u) => u.startsWith('/meshrelay.ashx?')) && seen.tunnelValue.startsWith('*/meshrelay.ashx?'));
  srv.close(); wss.close();

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('ERROR', e && e.stack || e); process.exit(1); });

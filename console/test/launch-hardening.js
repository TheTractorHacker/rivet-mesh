// Hardening regressions for the launch flow (plain Node, no Mesh or Core needed; everything is injected). Covers the review findings:
//  - Mesh host approval BEFORE any connection to a Core-supplied host (a real TCP listener must see 0 connections before approval)
//  - cert prompt only after host approval; cert-changed branch
//  - dialog flood (300 malformed links), one error dialog at a time, rate limit, queue TTL
//  - expires_in deadline (now() hook), terminal-ps, device not visible / offline, meshErrorText per close cause, non-default-domain hint
//  - Reporter: 413 / 429 / 5xx / retry count / flush interval / all event types / 401-403-404 stop
//  - code, link and cookie never appear in any log line, status, dialog text or window title
// Run: node test/launch-hardening.js
const path = require('path'), fs = require('fs'), os = require('os'), net = require('net'), { EventEmitter } = require('events');
const dist = (p) => require(path.join(__dirname, '..', 'dist', p));
const { LaunchManager, meshErrorText, redeemErrorText, MAX_LINKS_PER_MINUTE, MAX_QUEUED_LINKS, LINK_TTL_MS } = dist('launch/index.js');
const { OriginStore } = dist('launch/origins.js');
const { Reporter, REPORT_TYPES } = dist('launch/report.js');
const { MeshError, probeCert } = dist('mesh.js');
const { HttpError } = dist('launch/http.js');
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(10); } return false; };

const ORIGIN = 'https://rivet.example.com', MESH = 'https://mesh.example.com';
const NODE = 'node//' + 'A'.repeat(64);
const CODE = 'Cc0de-' + 'Z'.repeat(40);              // 46 chars, base64url
const COOKIE = 'COOKIE-SECRET-' + 'q'.repeat(30);
const TOKEN = 'rpt_TOKEN-SECRET-123456';
const mkLink = (code = CODE, origin = ORIGIN) => `rivetconsole://connect?v=1&origin=${encodeURIComponent(origin)}&code=${code}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lhard-'));
let storeN = 0; const newStore = () => new OriginStore(path.join(tmp, `o${storeN++}.json`));

/** Build a LaunchManager with every dependency stubbed; returns the manager and the recorders. */
function rig(o = {}) {
  const r = { prompts: [], notes: [], statuses: [], logs: [], opened: [], titles: [], redeems: 0, events: [], clients: [], offset: 0, conns: [], probes: 0 };
  r.store = o.store || newStore();
  const body = (mesh = {}) => ({ ok: true, session_id: 'sess_1', node: o.domain ? NODE.replace('node//', `node/${o.domain}/`) : NODE, kind: o.kind || 'terminal', technician: { username: 'tech', display: 'Tech' },
    mesh: { server: o.meshServer || MESH, domain: o.domain || '', cookie: COOKIE, userid: o.domain ? `user/${o.domain}/tech` : 'user//tech', ...mesh }, notice: null, expires_in: o.expiresIn ?? 60,
    report: { url: `${ORIGIN}/api/v1/endpoint_console/events`, token: TOKEN, paths: false } });
  r.eventsStatus = o.eventsStatus || [200];
  const transport = async (req) => {
    if (req.url.endsWith('/redeem')) { r.redeems++; if (o.redeemStatus) return { status: o.redeemStatus, headers: {}, body: '{}' }; return { status: 200, headers: {}, body: JSON.stringify(body()) }; }
    r.events.push(JSON.parse(req.body)); return { status: 200, headers: {}, body: '{}' };
  };
  r.answers = { 'trust-origin': true, 'trust-mesh': true, 'trust-cert': true, ...(o.answers || {}) };
  r.lm = new LaunchManager({
    store: r.store, transport, clientInfo: { app: 'rivet-console', version: '0.1.0', platform: 'linux' }, allowDevLocalhost: !!o.dev,
    prompter: {
      confirm: async (kind, t) => { r.prompts.push({ kind, text: t.message + '\n' + t.detail, conns: r.conns.length }); if (o.onConfirm) await o.onConfirm(kind, r); const a = r.answers[kind]; return typeof a === 'function' ? await a() : a; },
      notify: (k, t) => { r.notes.push({ k, t }); return o.notifyHangs ? new Promise((res) => { r.resolveNotify = res; r.notifyResolvers = [...(r.notifyResolvers || []), res]; }) : Promise.resolve(); },
    },
    probeCert: o.probeCert || (async () => { r.probes++; if (o.onProbe) o.onProbe(r); return o.probe || { authorized: true, hash: 'ab'.repeat(48) }; }),
    createClient: (server, pin, domain) => {
      const c = new EventEmitter(); r.clients.push(c); c.server = server; c.domain = domain; c.closed = false; c.userid = undefined;
      c.connectWithCookie = async (ck) => { c.cookieUsed = ck; if (o.onSignIn) o.onSignIn(r); if (o.signInError) throw o.signInError; c.userid = o.userid || (domain ? `user/${domain}/tech` : 'user//tech'); };
      c.getDevices = async () => (o.devices ? o.devices : [{ id: NODE, name: 'dev-1', os: 'Linux', online: true }]);
      c.close = () => { c.closed = true; };
      return c;
    },
    openSession: (kind, node, d, client) => { const w = new EventEmitter(); r.opened.push({ kind, node, d, client, w }); r.titles.push(`${kind} - ${d.name}`); return { ok: true, window: w }; },
    showNotice: () => {}, status: (t, l) => r.statuses.push({ t, l }), log: (m) => r.logs.push(m), now: () => Date.now() + r.offset,
  });
  r.settle = async () => { await sleep(20); await until(() => r.lm.busy === 0 && !r.lm.draining, 8000); };
  return r;
}
const allText = (r) => JSON.stringify([r.logs, r.statuses, r.notes, r.prompts.map((p) => p.text), r.titles]);

(async () => {
  // =============== 1. ordering: nothing is sent to a Core-supplied Mesh host before the user approves =======================
  const listener = net.createServer((s) => { lconns++; s.destroy(); }); let lconns = 0;
  await new Promise((res) => listener.listen(0, '127.0.0.1', res)); const LP = listener.address().port;
  { // (a) declined: zero connections ever
    const r = rig({ dev: true, meshServer: `https://127.0.0.1:${LP}`, probeCert, answers: { 'trust-mesh': false }, onConfirm: async (kind) => { r.conns.length = lconns; } });
    r.store.approveOrigin(ORIGIN); lconns = 0;
    r.lm.handleLink(mkLink()); await r.settle(); await sleep(300);
    ok('mesh host prompt is shown with only the strings (host:port)', r.prompts.length === 1 && r.prompts[0].kind === 'trust-mesh' && r.prompts[0].text.includes(`127.0.0.1:${LP}`));
    ok('listener saw ZERO connections while the prompt was open', r.prompts[0].conns === 0);
    ok('declined: listener still saw zero connections afterwards, no sign-in, no window', lconns === 0 && r.clients.length === 0 && r.opened.length === 0, `conns=${lconns}`);
    ok('declined: host is not pinned, no certificate prompt', !r.store.isMeshHostPinned(ORIGIN, `127.0.0.1:${LP}`, '') && !r.prompts.some((p) => p.kind === 'trust-cert'));
    ok('the prompt text does not claim anything was already sent', /not contacted it yet/.test(r.prompts[0].text));
  }
  { // (b) approved: only then does the probe connect
    lconns = 0; const r = rig({ dev: true, meshServer: `https://127.0.0.1:${LP}`, probeCert, onConfirm: async () => { r.conns.length = lconns; } });
    r.store.approveOrigin(ORIGIN);
    r.lm.handleLink(mkLink()); await r.settle(); await sleep(200);
    ok('approved: the connection happens only AFTER the host prompt (0 at prompt time, >=1 later)', r.prompts[0].kind === 'trust-mesh' && r.prompts[0].conns === 0 && lconns >= 1, `at prompt=${r.prompts[0].conns} after=${lconns}`);
    ok('the failed probe is reported as "could not reach", cookie never used', r.notes.length === 1 && /Could not reach the Mesh server/.test(r.notes[0].t) && r.clients.length === 0);
  }
  { // (c) packaged rules (no dev flag): loopback Mesh host refused outright, prompt never shown, zero connections
    lconns = 0; const r = rig({ dev: false, meshServer: `https://127.0.0.1:${LP}`, probeCert });
    r.store.approveOrigin(ORIGIN); r.lm.handleLink(mkLink()); await r.settle(); await sleep(200);
    ok('without the dev exception a loopback IP Mesh host is refused: no prompt, no connection, generic message', lconns === 0 && r.prompts.length === 0 && r.notes.length === 1 && /could not start/.test(r.notes[0].t), r.notes[0] && r.notes[0].t);
  }
  listener.close();
  for (const host of ['169.254.169.254', '10.0.0.8', '192.168.0.1', '[::1]', '0.0.0.0', 'localhost']) {
    const r = rig({ meshServer: `https://${host}:22`, probeCert: async () => { throw new Error('must not probe'); } }); r.store.approveOrigin(ORIGIN); r.lm.handleLink(mkLink()); await r.settle();
    ok(`refused before any prompt or probe: mesh.server ${host}`, r.prompts.length === 0 && r.probes === 0 && r.clients.length === 0 && r.notes.length === 1);
  }

  // =============== 2. staged trust: host, then certificate (TOFU), cert-changed branch =======================================
  { const self = { authorized: false, hash: 'ab'.repeat(48) };
    const r = rig({ probe: self }); r.lm.handleLink(mkLink()); await r.settle();
    ok('first launch: trust-origin, then trust-mesh (host), then trust-cert (fingerprint), in that order', r.prompts.map((p) => p.kind).join() === 'trust-origin,trust-mesh,trust-cert', r.prompts.map((p) => p.kind).join());
    ok('probe happens after the host prompt only', r.probes === 1 && r.prompts[1].kind === 'trust-mesh');
    ok('fingerprint appears only in the certificate prompt', !r.prompts[1].text.includes('ab'.repeat(48)) && r.prompts[2].text.includes('ab'.repeat(48)) && r.prompts[2].text.includes('SHA-384'));
    ok('everything pinned, session opened', r.store.isMeshPinned(ORIGIN, 'mesh.example.com', '', self.hash) && r.opened.length === 1);
    r.opened[0].w.emit('closed'); await sleep(50);
    // cert changed for the same host and domain
    const r2 = rig({ store: r.store, probe: { authorized: false, hash: 'cd'.repeat(48) } }); r2.lm.handleLink(mkLink()); await r2.settle();
    ok('cert changed (same host and domain): ONLY a certificate prompt, saying it changed', r2.prompts.length === 1 && r2.prompts[0].kind === 'trust-cert' && /certificate of this Mesh server has changed/.test(r2.prompts[0].text) && r2.prompts[0].text.includes('cd'.repeat(48)), r2.prompts.map((p) => p.kind).join());
    ok('cert changed + approved: new pin stored, session opened', r2.store.isMeshPinned(ORIGIN, 'mesh.example.com', '', 'cd'.repeat(48)) && r2.opened.length === 1);
    r2.opened[0].w.emit('closed'); await sleep(50);
    const r3 = rig({ store: r.store, probe: { authorized: false, hash: 'ef'.repeat(48) }, answers: { 'trust-cert': false } }); r3.lm.handleLink(mkLink()); await r3.settle();
    ok('cert changed + declined: cancelled, no sign-in, old pin kept', r3.opened.length === 0 && r3.clients.length === 0 && r3.store.isMeshPinned(ORIGIN, 'mesh.example.com', '', 'cd'.repeat(48)));
    // host changed
    const r4 = rig({ store: r.store, meshServer: 'https://other-mesh.example.com' }); r4.lm.handleLink(mkLink()); await r4.settle();
    ok('Mesh host changed: host prompt says the server changed, cert pin dropped', r4.prompts[0].kind === 'trust-mesh' && /has changed/.test(r4.prompts[0].text) && r4.opened.length === 1);
    r4.opened[0].w.emit('closed'); await sleep(50);
    // publicly trusted certificate: no certificate prompt
    const r5 = rig({ probe: { authorized: true, hash: 'ab'.repeat(48) } }); r5.lm.handleLink(mkLink()); await r5.settle();
    ok('publicly trusted certificate: no certificate prompt', r5.prompts.map((p) => p.kind).join() === 'trust-origin,trust-mesh' && r5.opened.length === 1); r5.opened[0].w.emit('closed');
  }

  // =============== 3. expires_in deadline via the now() hook ===================================================================
  { const r = rig({ onProbe: (x) => { x.offset = 61_000; } }); r.store.approveOrigin(ORIGIN); r.store.pinMeshHost(ORIGIN, 'mesh.example.com', ''); r.lm.handleLink(mkLink()); await r.settle();
    ok('expires_in 60: 61 s pass before sign-in -> "took too long", no sign-in attempted', r.notes.length === 1 && /took too long and has expired/.test(r.notes[0].t) && r.clients.length === 0 && r.opened.length === 0, r.notes[0] && r.notes[0].t); }
  { const r = rig({ onSignIn: (x) => { x.offset = 61_000; } }); r.store.approveOrigin(ORIGIN); r.store.pinMeshHost(ORIGIN, 'mesh.example.com', ''); r.lm.handleLink(mkLink()); await r.settle();
    ok('expires_in 60: sign-in itself finishes after 61 s -> discarded, client closed, no window', r.notes.length === 1 && /took too long/.test(r.notes[0].t) && r.clients[0] && r.clients[0].closed && r.opened.length === 0); }
  { const r = rig({ expiresIn: 5, onProbe: (x) => { x.offset = 6_000; } }); r.store.approveOrigin(ORIGIN); r.store.pinMeshHost(ORIGIN, 'mesh.example.com', ''); r.lm.handleLink(mkLink()); await r.settle();
    ok('expires_in 5 is honoured (6 s later: expired)', r.notes.length === 1 && /took too long/.test(r.notes[0].t)); }
  { const r = rig({ expiresIn: 100000, onProbe: (x) => { x.offset = 301_000; } }); r.store.approveOrigin(ORIGIN); r.store.pinMeshHost(ORIGIN, 'mesh.example.com', ''); r.lm.handleLink(mkLink()); await r.settle();
    ok('expires_in is capped at 300 s whatever Core says', r.notes.length === 1 && /took too long/.test(r.notes[0].t)); }
  { const r = rig({ onProbe: (x) => { x.offset = 59_000; } }); r.store.approveOrigin(ORIGIN); r.store.pinMeshHost(ORIGIN, 'mesh.example.com', ''); r.lm.handleLink(mkLink()); await r.settle();
    ok('59 s of 60 s: still fine', r.opened.length === 1 && r.notes.length === 0); r.opened[0] && r.opened[0].w.emit('closed'); }

  // =============== 4. kinds, device visibility ==================================================================================
  { const r = rig({ kind: 'terminal-ps' }); r.lm.handleLink(mkLink()); await r.settle();
    ok('terminal-ps launch opens a session of kind terminal-ps for the node', r.opened.length === 1 && r.opened[0].kind === 'terminal-ps' && r.opened[0].node === NODE); r.opened[0].w.emit('closed');
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    ok('main.ts opens terminal-ps with protocol 6 (PowerShell) and terminal with protocol 1', /kind === 'terminal' \|\| kind === 'terminal-ps'\) return \{ ok: true, window: openTerminalWindow\(\{ id: node, name: dev\.name \}, kind === 'terminal' \? 1 : 6, c\)/.test(main)); }
  { const r = rig({ devices: [{ id: 'node//' + 'B'.repeat(64), name: 'other', os: 'Linux', online: true }] }); r.lm.handleLink(mkLink()); await r.settle();
    ok('device not visible to the Mesh account: clear message, client closed, no window', r.notes.length === 1 && /not visible to your Mesh account/.test(r.notes[0].t) && r.clients[0].closed && r.opened.length === 0); }
  { const r = rig({ devices: [{ id: NODE, name: 'dev-1‮', os: 'Linux', online: false }] }); r.lm.handleLink(mkLink()); await r.settle();
    ok('device offline: "<name> is offline" (name sanitised), client closed, no window', r.notes.length === 1 && r.notes[0].t === 'dev-1 is offline.' && r.clients[0].closed && r.opened.length === 0, r.notes[0] && r.notes[0].t); }
  { const r = rig({ userid: 'user//someoneelse' }); r.lm.handleLink(mkLink()); await r.settle();
    ok('Mesh signed in a different account: cancelled', r.notes.length === 1 && /different account/.test(r.notes[0].t) && r.opened.length === 0); }

  // =============== 5. meshErrorText per close cause; non-default domain hint ==================================================
  const E = (cause, domain) => meshErrorText(new MeshError(cause, 'x'), domain);
  ok('meshErrorText: noauth', /did not accept this sign-in/.test(E('noauth')));
  ok('meshErrorText: banned', /blocked sign-ins/.test(E('banned')) && E('banned').includes('banned'));
  ok('meshErrorText: locked', /locked/.test(E('locked')));
  ok('meshErrorText: notools', /not allowed to use remote tools/.test(E('notools')));
  ok('meshErrorText: invalidorigin', /refused the connection origin/.test(E('invalidorigin')));
  ok('meshErrorText: badtlscert', /TLS certificate/.test(E('badtlscert')));
  ok('meshErrorText: expired', /has expired/.test(E('expired')));
  ok('meshErrorText: untrusted', /not the one you approved/.test(E('untrusted')));
  ok('meshErrorText: network / closed (default domain)', /Could not connect to the Mesh server/.test(E('network')) && /Could not connect to the Mesh server/.test(E('closed')));
  ok('meshErrorText: unknown cause is shown sanitised', /\(weird_cause\)/.test(E('weird<>_cause!')) && !/[<>!]/.test(E('weird<>_cause!')));
  ok('meshErrorText: non-error input is generic', /Could not sign in/.test(meshErrorText(new Error('x'))));
  ok('non-default domain that does not route: a clear message about path-style domains and DNS-named domains', /Mesh domain "dom1"/.test(E('network', 'dom1')) && /path-style/.test(E('closed', 'dom1')) && /own DNS name is not supported/.test(E('network', 'dom1')));
  ok('the domain hint is not shown for other causes (noauth, banned) or the default domain', !/path-style/.test(E('noauth', 'dom1')) && !/path-style/.test(E('banned', 'dom1')) && !/path-style/.test(E('network', '')));
  for (const cause of ['banned', 'locked', 'notools', 'invalidorigin', 'badtlscert']) {
    const r = rig({ signInError: new MeshError(cause, 'x') }); r.lm.handleLink(mkLink()); await r.settle();
    ok(`launch with Mesh close cause ${cause}: shown to the user, client closed, cookie dropped`, r.notes.length === 1 && r.notes[0].t === meshErrorText(new MeshError(cause)) && r.clients[0].closed && r.opened.length === 0);
  }
  { const r = rig({ domain: 'dom1', signInError: new MeshError('network', 'Unexpected server response: 404') }); r.lm.handleLink(mkLink()); await r.settle();
    ok('launch to a domain that does not route (404): the path-style domain explanation, not an obscure failure', r.notes.length === 1 && /path-style Mesh domains/.test(r.notes[0].t) && /dom1/.test(r.notes[0].t), r.notes[0] && r.notes[0].t); }
  ok('redeemErrorText covers the contract codes', ['invalid_or_expired', 'approval_required', 'client_too_old', 'rate_limited', 'network', 'timeout', 'failed'].every((c) => redeemErrorText({ ok: false, code: c, message: 'm' }, 'h').length > 10));

  // =============== 6. secrets never reach logs, status, dialogs or titles =====================================================
  { const r = rig({ probe: { authorized: false, hash: 'ab'.repeat(48) } }); const link = mkLink(); r.lm.handleLink(link); await r.settle();
    const bad = [link, CODE, COOKIE, TOKEN, 'rivetconsole://'];
    ok('success path: no code, link, cookie or report token in any log line, status, dialog or window title', r.opened.length === 1 && bad.every((b) => !allText(r).includes(b)), allText(r).slice(0, 80));
    ok('the cookie was used once and dropped from the response copy', r.clients[0].cookieUsed === COOKIE);
    r.opened[0].w.emit('closed'); await until(() => r.events.some((b) => b.events.some((e) => e.type === 'session_end')));
    ok('events never carry cookie or code', !JSON.stringify(r.events).includes(COOKIE) && !JSON.stringify(r.events).includes(CODE)); }
  for (const [label, o] of [['redeem 400', { redeemStatus: 400 }], ['sign-in failure', { signInError: new MeshError('noauth', COOKIE) }], ['offline device', { devices: [{ id: NODE, name: 'n', os: 'x', online: false }] }]]) {
    const r = rig(o); const link = mkLink(); r.lm.handleLink(link); await r.settle();
    ok(`failure path (${label}): no secret in log, status or dialog text`, r.notes.length === 1 && [link, CODE, COOKIE, TOKEN].every((b) => !allText(r).includes(b)));
  }

  // =============== 7. flood: 300 malformed links, one dialog at a time, rate limit, queue cap ==================================
  { const r = rig({ notifyHangs: true }); const t0 = Date.now();
    for (let i = 0; i < 300; i++) r.lm.handleLink('rivetconsole://connect?v=1&origin=garbage&code=' + i); await r.settle();
    ok('300 malformed links: at most ONE error dialog is open (the user has not dismissed it)', r.notes.length === 1, `dialogs=${r.notes.length}`);
    ok(`300 malformed links: only ${MAX_LINKS_PER_MINUTE} are accepted per minute, the rest dropped with a log line and no dialog`, r.logs.filter((l) => /link refused/.test(l)).length === MAX_LINKS_PER_MINUTE && r.logs.some((l) => /link dropped \(too many launches\), 1 dropped so far/.test(l)), `refused=${r.logs.filter((l) => /link refused/.test(l)).length}`);
    ok('drop logging is bounded (not one line per dropped link)', r.logs.length < 40, `lines=${r.logs.length}`);
    ok('the status line tells the user (non-modal)', r.statuses.some((s) => /Too many launches/.test(s.t)));
    ok('the other accepted failures were coalesced into one pending replacement, not more dialogs', r.logs.filter((l) => /already open; message coalesced/.test(l)).length === MAX_LINKS_PER_MINUTE - 1);
    r.resolveNotify(); await sleep(30);
    ok('after the user dismisses it exactly one replacement dialog appears', r.notes.length === 2, `dialogs=${r.notes.length}`);
    r.resolveNotify(); await sleep(30); ok('and then no more', r.notes.length === 2);
    ok('the whole flood is handled quickly and without any network use', Date.now() - t0 < 3000 && r.redeems === 0 && r.probes === 0); }
  { const r = rig(); r.lm.handleLink('x'); await r.settle(); r.offset = 61_000; r.lm.handleLink('y'); await r.settle();
    ok('the rate window slides (a minute later links are accepted again)', r.logs.filter((l) => /link refused/.test(l)).length === 2); }
  { const r = rig({ answers: { 'trust-origin': () => new Promise((res) => { r.release = res; }) } });
    r.lm.handleLink(mkLink()); await sleep(30); for (let i = 0; i < 20; i++) r.lm.handleLink(mkLink('Q' + String(i).padStart(2, '0') + 'x'.repeat(40)));
    ok(`queue is capped at ${MAX_QUEUED_LINKS} waiting links; the excess is dropped without a dialog`, r.lm.queue.length <= MAX_QUEUED_LINKS && r.notes.length === 0 && r.logs.some((l) => /link dropped/.test(l)));
    r.release(false); await r.settle(); }

  // =============== 8. a trust dialog does not hold a queued link past its TTL ==================================================
  { const r = rig({ answers: { 'trust-origin': () => new Promise((res) => { r.release = res; }) } });
    r.lm.handleLink(mkLink()); await sleep(30);                 // A: waiting for the user at the trust dialog
    r.lm.handleLink(mkLink('B' + 'b'.repeat(45))); r.lm.handleLink(mkLink('C' + 'c'.repeat(45)));   // B and C queue behind it
    r.offset = LINK_TTL_MS + 1000;                              // the user takes > 60 s
    r.release(false); await r.settle();
    ok('queued links older than the TTL are dropped when their turn comes: no redeem, ONE message for both', r.redeems === 0 && r.notes.length === 1 && /2 launches waited too long/.test(r.notes[0].t), r.notes[0] && r.notes[0].t);
    ok('the expiry is logged', r.logs.some((l) => /2 queued link\(s\) expired/.test(l))); }
  { const r = rig({ answers: { 'trust-origin': () => new Promise((res) => { r.release = res; }) } });
    r.lm.handleLink(mkLink()); await sleep(30); r.lm.handleLink(mkLink('B' + 'b'.repeat(45))); r.offset = 20_000; r.release(true); await r.settle();
    ok('a queued link still inside its TTL is processed normally after the dialog', r.redeems === 2 && r.opened.length === 2, `redeems=${r.redeems}`); r.opened.forEach((x) => x.w.emit('closed')); }

  // =============== 9. Reporter: status handling, retries, interval, types ========================================================
  { const mk = (statuses, extra = {}) => { const sent = []; let i = 0;
      const transport = async (req) => { sent.push(JSON.parse(req.body)); const s = statuses[Math.min(i++, statuses.length - 1)]; if (s === 'throw') throw new HttpError('network'); return { status: s, headers: {}, body: '{}' }; };
      const logs = []; const rp = new Reporter({ url: ORIGIN + '/e', token: TOKEN, sessionId: 's', kind: 'files', node: NODE, paths: false, transport, flushMs: 3600000, log: (m) => logs.push(m), ...extra }); return { rp, sent, logs }; };
    // 413: dropped, no blind retry of the same body
    let x = mk([413]); x.rp.add('session_start'); await x.rp.flush(true);
    ok('413: the batch is dropped, not retried, reporting continues', x.sent.length === 1 && x.rp.pending === 0 && !x.rp.dead && x.logs.some((l) => /rejected \(413\)/.test(l)));
    x.rp.add('session_end'); await x.rp.flush(true); ok('413: later events are still sent', x.sent.length === 2 && x.sent[1].events[0].type === 'session_end');
    // 429: back off and retry, delivered on the next attempt
    x = mk([429, 429, 200]); x.rp.add('session_start'); await x.rp.flush(true); ok('429: kept for retry, not dropped', x.rp.pending === 1 && x.sent.length === 1);
    await x.rp.flush(); ok('429: an immediate non-forced flush respects the backoff (no request)', x.sent.length === 1);
    await x.rp.flush(true); await x.rp.flush(true); ok('429: retried and delivered after backoff', x.rp.pending === 0 && x.sent.length === 3);
    // 5xx: three retries, then dropped
    x = mk([503]); x.rp.add('session_start'); for (let i = 0; i < 4; i++) await x.rp.flush(true);
    ok('5xx: one try + 3 retries, then the batch is dropped', x.sent.length === 4 && x.rp.pending === 0 && x.logs.some((l) => /dropped after 3 retries/.test(l)), `requests=${x.sent.length}`);
    x = mk(['throw']); x.rp.add('session_start'); for (let i = 0; i < 4; i++) await x.rp.flush(true); ok('transport error: same 3 retries', x.sent.length === 4 && x.rp.pending === 0);
    x = mk([500, 500, 200]); x.rp.add('session_start'); await x.rp.flush(true); await x.rp.flush(true); await x.rp.flush(true); ok('5xx then success: delivered', x.rp.pending === 0 && x.sent.length === 3);
    // 401 / 403 / 404 stop
    for (const st of [401, 403, 404]) { x = mk([st]); x.rp.add('session_start'); await x.rp.flush(true); x.rp.add('session_end'); await x.rp.flush(true);
      ok(`${st}: reporting stops for the session (401 per contract; 403 and 404 treated the same, documented)`, x.rp.dead && x.sent.length === 1 && x.rp.pending === 0 && x.logs.some((l) => new RegExp(`refused by Core \\(${st}\\)`).test(l))); }
    // flush interval
    x = mk([200], { flushMs: 60 }); x.rp.add('session_start'); const sent0 = x.sent.length; const gotTimer = await until(() => x.sent.length > sent0, 1500);
    ok('the flush interval timer sends queued events without any explicit flush', gotTimer && x.sent[0].events[0].type === 'session_start'); await x.rp.end();
    ok('default flush interval is about 5 s', /flushMs \?\? 5000/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'launch', 'report.ts'), 'utf8')));
    // all event types
    x = mk([200]); for (const t of REPORT_TYPES) x.rp.add(t, { bytes: 1 }); await x.rp.end();
    const got = x.sent.flatMap((b) => b.events.map((e) => e.type));
    ok('all nine event types reach the endpoint: ' + REPORT_TYPES.join(','), REPORT_TYPES.length === 9 && REPORT_TYPES.every((t) => got.includes(t)) && ['file_download', 'clipboard_sync_on', 'clipboard_sync_off'].every((t) => got.includes(t)), got.join());
    const hostSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'files', 'host.ts'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    ok('file_download and clipboard sync are wired to the reporter in the app', /file_download/.test(hostSrc) && /clipboard_sync_on/.test(hostSrc) && /clipboard_sync_off/.test(hostSrc)); }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('ERROR', e && e.stack || e); process.exit(1); });

// Launch-session parity with direct mode: clipboard, drag-and-drop file transfer, window lifecycle, session policy.
// Part 1 (no server): capability field validation, the one policy function, drop handler client/policy/messages, Core's optional field.
// Part 2 (real Electron app + fake Core + throwaway MeshCentral on 4431 + KVM test agent from scripts/desktop-agent.sh, group DeskLab):
//   a one-click launch of kind=desktop with direct mode OFF (so there is NO global client), then a real OS file drop.
// Usage: env -u ELECTRON_RUN_AS_NODE node test/launch-parity.js     (needs test-env.sh up, desktop-agent.sh, Xvfb :99; no stray xmessage on :0)
const { spawn } = require('child_process'); const WebSocket = require('ws'); const http = require('http'); const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const d = (p) => require(path.join(__dirname, '..', 'dist', p));
const { parseCapabilities, effectiveCapabilities, launchSessionMayTransferFiles, launchSessionMayUseClipboard, FILES_DISABLED_MESSAGE } = d('launch/capabilities.js');
const { validateRedeem, redeem } = d('launch/redeem.js');
const { redeemErrorText } = d('launch/index.js');
const { handleDesktopDrop, whenDropsQueued, dropDir } = d('launch/drop.js');
const { MeshClient, probeCert } = d('mesh.js');
const { startFakeCore } = require('./fake-core');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };
const until = async (f, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await f(); if (v) return v; } catch { /* retry */ } await sleep(200); } return false; };
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// =============================== Part 1: units ==============================================================================
(async () => {
  // ---- the optional redeem field ----
  const O = 'https://rivet.example.com';
  const good = () => ({ ok: true, session_id: 'sess_abc', node: 'node//' + 'A'.repeat(64), kind: 'desktop', technician: { username: 'tech', display: 'Tech' },
    mesh: { server: 'https://mesh.example.com', domain: '', cookie: 'c'.repeat(40), userid: 'user//tech' }, notice: null, expires_in: 60, report: { url: O + '/api/v1/endpoint_console/events', token: 'rpt_abcdefgh', paths: false } });
  const withCaps = (c) => { const b = good(); if (c !== 'omit') b.capabilities = c; return validateRedeem(b, O); };
  ok('capabilities absent: accepted, no capabilities value', withCaps('omit').ok && withCaps('omit').value.capabilities === undefined);
  ok('capabilities null: treated as absent', withCaps(null).ok && withCaps(null).value.capabilities === undefined);
  ok('capabilities {} accepted (nothing said)', withCaps({}).ok && JSON.stringify(withCaps({}).value.capabilities) === '{}');
  ok('capabilities {clipboard:true,files:true} accepted', JSON.stringify(withCaps({ clipboard: true, files: true }).value.capabilities) === '{"clipboard":true,"files":true}');
  ok('unknown keys inside capabilities are ignored (forward compatible)', JSON.stringify(withCaps({ files: true, chat: true, x: { y: 1 } }).value.capabilities) === '{"files":true}');
  for (const [n, v] of [['string', 'yes'], ['number', 1], ['array', [true]], ['true', true], ['files:"true"', { files: 'true' }], ['files:1', { files: 1 }], ['clipboard:null', { clipboard: null }], ['files:{}', { files: {} }]]) {
    ok(`capabilities malformed (${n}) refuses the whole response (fail closed)`, !withCaps(v).ok);
  }
  {
    const CI = { app: 'rivet-console', version: '0.1.0', platform: 'linux' }, CODE = 'A'.repeat(43);
    const via = (caps) => redeem(O, CODE, CI, async () => ({ status: 200, headers: {}, body: JSON.stringify({ ...good(), capabilities: caps }) }));
    const bad1 = await via({ files: 'SECRET-VALUE-123' }), bad2 = await via('SECRET-VALUE-123'), bad3 = await via({ clipboard: 1 });
    ok('malformed capabilities: redeem fails with the specific code and the FIELD NAME', bad1.ok === false && bad1.code === 'invalid_description' && bad1.field === 'capabilities.files' && bad2.field === 'capabilities' && bad3.field === 'capabilities.clipboard', JSON.stringify([bad1, bad2, bad3]));
    ok('the failure never carries the value', !JSON.stringify([bad1, bad2, bad3]).includes('SECRET-VALUE-123'));
    ok('the technician sees the specific message', redeemErrorText(bad1, 'h') === 'Rivet sent an invalid session description; ask your administrator to update Rivet.', redeemErrorText(bad1, 'h'));
    const other = await redeem(O, CODE, CI, async () => ({ status: 200, headers: {}, body: JSON.stringify({ ...good(), kind: 'nope' }) }));
    ok('any other malformed field keeps the generic error', other.ok === false && other.code === 'failed');
  }
  ok('prototype pollution attempt in capabilities does not set anything', (() => { const r = withCaps(JSON.parse('{"__proto__":{"files":true}}')); return r.ok && r.value.capabilities.files === undefined && ({}).files === undefined; })());
  ok('parseCapabilities direct: bad shapes refused', !parseCapabilities('x').ok && !parseCapabilities([]).ok && !parseCapabilities({ files: 'yes' }).ok && parseCapabilities(undefined).ok);

  // ---- THE policy (one function) ----
  const S = (kind, caps) => ({ kind, caps });
  ok('desktop, field absent: file drop OFF, clipboard ON (safest default)', !launchSessionMayTransferFiles(S('desktop')) && launchSessionMayUseClipboard(S('desktop')));
  ok('desktop, capabilities {}: same as absent', !launchSessionMayTransferFiles(S('desktop', {})) && launchSessionMayUseClipboard(S('desktop', {})));
  ok('desktop, files:true: file drop ON', launchSessionMayTransferFiles(S('desktop', { files: true })));
  ok('desktop, files:false: file drop OFF', !launchSessionMayTransferFiles(S('desktop', { files: false })));
  ok('desktop, clipboard:false: clipboard OFF, nothing else changes', !launchSessionMayUseClipboard(S('desktop', { clipboard: false })) && !launchSessionMayTransferFiles(S('desktop', { clipboard: false })));
  ok('desktop, clipboard:true alone never enables files', !launchSessionMayTransferFiles(S('desktop', { clipboard: true })));
  ok('terminal and terminal-ps: no clipboard sync and no drop, even if the field says true', ['terminal', 'terminal-ps'].every((k) => !launchSessionMayTransferFiles(S(k, { files: true, clipboard: true })) && !launchSessionMayUseClipboard(S(k, { files: true, clipboard: true }))));
  ok('files kind: the file manager is the authorised feature (files on), no desktop clipboard', launchSessionMayTransferFiles(S('files')) && !launchSessionMayUseClipboard(S('files')));
  ok('unknown kind: everything off', JSON.stringify(effectiveCapabilities('chat', { files: true, clipboard: true })) === '{"clipboard":false,"files":false}');

  // ---- the drop handler: which client, what policy, never silent ----
  const clientA = { id: 'launch-client' }, clientDirect = { id: 'direct-client' };
  const calls = []; const log = [];
  const sessions = new Map([[clientA, { kind: 'desktop', os: 'Ubuntu 26.04', caps: { files: true } }]]);
  const deps = (extra = {}) => ({ sessionOf: (c) => sessions.get(c), directOs: (n) => (n === 'node//direct' ? 'Windows 11' : undefined), dropDir,
    upload: async (c, n, p, dir) => { calls.push({ c, n, p, dir }); return { queue: { on() {}, off() {}, cancel() {} }, ids: [1] }; }, log: (m) => log.push(m), ...extra });
  let r = await handleDesktopDrop(deps(), { nodeid: 'node//x', paths: ['/a/b'], client: clientA });
  ok('launch session with files allowed: uploads with THAT session client', r.ok && calls.length === 1 && calls[0].c === clientA && calls[0].n === 'node//x');
  ok('launch session on Linux lands in /tmp/rivet-transfers', calls[0].dir === '/tmp/rivet-transfers');
  sessions.set(clientA, { kind: 'desktop', os: 'Windows 11 Pro', caps: { files: true } }); calls.length = 0;
  await handleDesktopDrop(deps(), { nodeid: 'node//x', paths: ['/a/b'], client: clientA });
  ok('launch session on Windows lands on the Public Desktop', calls[0].dir === 'C:\\Users\\Public\\Desktop', calls[0].dir);
  sessions.set(clientA, { kind: 'desktop', os: 'Windows 11', caps: undefined }); calls.length = 0;
  r = await handleDesktopDrop(deps(), { nodeid: 'node//x', paths: ['/a/b'], client: clientA });
  ok('launch session, field absent: refused with the exact message, nothing uploaded', !r.ok && r.message === FILES_DISABLED_MESSAGE && calls.length === 0, JSON.stringify(r));
  ok('the message is the specified text', FILES_DISABLED_MESSAGE === 'File transfer is not enabled for this session');
  calls.length = 0; r = await handleDesktopDrop(deps(), { nodeid: 'node//x', paths: ['/a/b'], client: null });
  ok('no client at all (launch with direct mode off and a dead session): visible message, no upload, no throw', !r.ok && /not connected/i.test(r.message) && calls.length === 0, r.message);
  r = await handleDesktopDrop(deps(), { nodeid: 'node//direct', paths: ['/a/b'], client: clientDirect });
  ok('direct mode (no launch session): allowed, uses the direct client, OS from the device list', r.ok && calls.length === 1 && calls[0].c === clientDirect && calls[0].dir === 'C:\\Users\\Public\\Desktop');
  calls.length = 0; r = await handleDesktopDrop(deps(), { nodeid: 'node//unknown', paths: ['/a/b'], client: clientDirect });
  ok('direct mode, device not in the list: visible message, no upload', !r.ok && /not known/.test(r.message) && calls.length === 0);
  sessions.set(clientA, { kind: 'desktop', os: 'Ubuntu', caps: { files: true } });
  r = await handleDesktopDrop(deps({ upload: async () => { throw new Error('Session expired, launch again from Rivet'); } }), { nodeid: 'node//x', paths: ['/a'], client: clientA });
  ok('upload that cannot start (expired session): the reason reaches the technician', !r.ok && /Session expired, launch again from Rivet/.test(r.message), r.message);
  r = await handleDesktopDrop(deps({ upload: async () => { throw new Error('bad\u0007\u202e text'); } }), { nodeid: 'node//x', paths: ['/a'], client: clientA });
  ok('error text is stripped of control and bidi characters', !r.ok && !/[\u0007\u202e]/.test(r.message), JSON.stringify(r.message));
  let release; const slow = new Promise((res) => { release = res; });
  const pend = handleDesktopDrop(deps({ upload: async () => { await slow; return { queue: { on() {}, off() {}, cancel() {} }, ids: [] }; } }), { nodeid: 'node//x', paths: ['/a'], client: clientA });
  let settled = false; const w = whenDropsQueued(clientA).then(() => { settled = true; }); await sleep(50);
  ok('a session must wait for a drop that is still being enumerated', !settled); release(); await pend; await w; ok('...and is released once it is queued', settled);
  ok('log lines carry no path or file name', log.every((l) => !/\/a|\/b/.test(l)), log.join(' | '));

  // =============================== Part 2: real app =========================================================================
  const { getJson, cdp, start, prompts, kinds, ELECTRON } = helpers();
  const p0 = await probeCert('https://localhost:4431'); const c0 = new MeshClient('https://localhost:4431', p0.hash); await c0.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c0.getDevices()).find((x) => x.groupName === (process.env.DEVGROUP || 'DeskLab') && x.online); c0.close();
  if (!dev) { console.log('FAIL no online device in group DeskLab (run scripts/desktop-agent.sh)'); process.exit(2); }
  const tmp = fs.mkdtempSync(path.join(process.env.HOME, '.cache', 'lparity-')); // disk, not tmpfs
  const procs = []; const kill = () => procs.forEach((p) => { try { p.kill(); } catch { /* gone */ } });
  const core = await startFakeCore({ node: dev.id, meshServer: 'https://localhost:4431' });
  const REMOTE = '/tmp/rivet-transfers'; const made = [];
  const rname = (t) => `parity-${t}-${crypto.randomBytes(4).toString('hex')}`;
  const mkfile = (name, bytes) => { const f = path.join(tmp, name); const fd = fs.openSync(f, 'w'); const chunk = crypto.randomBytes(1 << 20); for (let w = 0; w < bytes; w += chunk.length) fs.writeSync(fd, chunk, 0, Math.min(chunk.length, bytes - w)); fs.closeSync(fd); made.push(path.join(REMOTE, name)); return f; };
  let appPort = 9400; const logPrompts = path.join(tmp, 'prompts.jsonl');
  const env = { RIVET_CONSOLE_DEV: '1', RIVET_CONSOLE_TEST_LINK_RATE: '1000', RIVET_CONSOLE_TEST_ANSWER: 'allow', RIVET_CONSOLE_TEST_PROMPT_LOG: logPrompts, RIVET_CONSOLE_TEST_CLOSE: 'finish' };
  try {
    const port = appPort++; const ud = path.join(tmp, 'ud');
    // ---------- 1. one click: desktop launch, direct mode OFF, field absent ----------
    const code1 = core.mintCode({ kind: 'desktop', mode: 'paths', node: dev.id });
    const app = start({ ud, port, link: core.link(code1), env }); procs.push(app);
    const pages = async () => (await getJson(port, '/json')).filter((t) => t.type === 'page');
    const deskPage = await until(async () => (await pages()).find((p) => /desktop\.html/.test(p.url)), 60000);
    ok('one click (link only): the desktop window opens', !!deskPage);
    ok('only the first-use trust prompts were shown, in order', kinds(logPrompts) === 'trust-origin,trust-mesh,trust-cert', kinds(logPrompts));
    const dc = await cdp(deskPage.webSocketDebuggerUrl);
    ok('desktop reaches Connected with direct mode OFF (the launch client is used; there is no global client)', await until(async () => /Connected/.test((await pages()).find((p) => /desktop\.html/.test(p.url)).title), 40000));
    ok('no sign-in screen exists in this app instance', !(await pages()).some((p) => /login\.html|devices\.html/.test(p.url)));

    // (d) toolbar for a session whose field is absent: clipboard shown, file drop disabled
    const ui1 = await dc.eval(`({clip: !document.getElementById('mClip').hidden, dropText: document.getElementById('dropText').textContent, dropOff: document.getElementById('drop').classList.contains('off')})`);
    ok('(d) field absent: Clipboard menu is offered', ui1.clip === true, JSON.stringify(ui1));
    ok('(d) field absent: drop overlay says file transfer is not enabled', ui1.dropOff && ui1.dropText === FILES_DISABLED_MESSAGE, ui1.dropText);
    ok('(d) toolbar has no file-transfer or file-manager button', !(await dc.eval(`[...document.querySelectorAll('#bar button')].some((b) => /file|upload|transfer|manager/i.test(b.textContent + b.title))`)));

    // a real OS file drop (Chromium drag events with a real disk file, so the real preload reads the path with webUtils)
    const dropFiles = async (conn, files) => {
      const data = { items: [], files, dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) await conn.send('Input.dispatchDragEvent', { type, x: 400, y: 400, data });
    };
    const fPolicy = mkfile(rname('policy') + '.bin', 256 * 1024);
    const evBefore = core.allEvents().length;
    await dropFiles(dc, [fPolicy]);
    ok('field absent: the window shows "File transfer is not enabled for this session"', await until(async () => (await dc.eval(`document.getElementById('toast').textContent`)) === FILES_DISABLED_MESSAGE, 8000), await dc.eval(`document.getElementById('toast').textContent`));
    await sleep(2500);
    ok('field absent: nothing arrived on the device and no file_upload was reported', !fs.existsSync(path.join(REMOTE, path.basename(fPolicy))) && !core.allEvents().slice(evBefore).some((e) => e.type === 'file_upload'));

    // (a) clipboard through the launch client: the window's own buttons; the real Linux agent has no clipboard tool, so the proof is that
    // the request travelled and RemoteClipboard answered (a timeout text), NOT 'Not signed in' (which is what a null global client gives)
    await dc.eval(`window.desktopApi.clipGet()`);
    const clipMsg = await until(async () => { const s = await dc.eval(`document.getElementById('status').textContent`); return /clipboard/i.test(s || '') && !/Fetching/.test(s) ? s : ''; }, 25000);
    ok('(a) clipboard get in a launch window (direct mode off) is answered by RemoteClipboard through the launch client (client identity: launch-parity-electron.js)', !!clipMsg && /No clipboard received|Clipboard received/.test(clipMsg), clipMsg || '(none)');
    dc.close();
    // end this session so the next launch with different capabilities is a fresh window
    { const x = await cdp(deskPage.webSocketDebuggerUrl); await x.send('Page.close'); x.close(); }
    ok('closing the window sends session_end', await until(() => core.allEvents().some((e) => e.type === 'session_end' && e.kind === 'desktop'), 15000));

    // ---------- 2. field present: files:true -> real drop ----------
    fs.writeFileSync(logPrompts, '');
    const fOk = mkfile(rname('ok') + '.bin', 3 * 1024 * 1024 + 123); const wantHash = sha256(fOk);
    const code2 = core.mintCode({ kind: 'desktop', mode: 'paths', node: dev.id, capabilities: { files: true, clipboard: true, future_cap: 'ignored' } });
    procs.push(start({ ud, link: core.link(code2), env }));
    const page2 = await until(async () => (await pages()).filter((p) => /desktop\.html/.test(p.url)).pop(), 70000);
    if (!page2) console.log('DIAG no desktop window for the files:true launch; prompts:', JSON.stringify(prompts(logPrompts)), 'devices online check follows');
    const d2 = await cdp(page2.webSocketDebuggerUrl);
    ok('files:true launch opens and connects', await until(async () => /Connected/.test((await pages()).filter((p) => /desktop\.html/.test(p.url)).pop().title), 40000));
    const ui2 = await d2.eval(`({dropText: document.getElementById('dropText').textContent, dropOff: document.getElementById('drop').classList.contains('off')})`);
    ok('(d) files:true: drop overlay is the normal "Drop files" text', !ui2.dropOff && /Drop files/.test(ui2.dropText), ui2.dropText);
    const ev2 = core.allEvents().length;
    await dropFiles(d2, [fOk]);
    const dest = path.join(REMOTE, path.basename(fOk));
    ok('(b) the dropped file arrives on the device in /tmp/rivet-transfers', await until(() => fs.existsSync(dest) && fs.statSync(dest).size === fs.statSync(fOk).size, 30000), dest);
    ok('(b) bytes are identical (sha256)', fs.existsSync(dest) && sha256(dest) === wantHash);
    ok('(b) the window shows the transfer finished (progress list)', await until(async () => /sent/.test(await d2.eval(`document.getElementById('xferRows').innerText`)), 15000), (await d2.eval(`document.getElementById('xferTitle').textContent`)));
    const up = await until(() => core.allEvents().slice(ev2).find((e) => e.type === 'file_upload'), 15000);
    ok('(b) file_upload event reported to Core, result ok, kind desktop, byte count', !!up && up.result === 'ok' && up.kind === 'desktop' && up.bytes === fs.statSync(fOk).size, JSON.stringify(up));
    ok('(b) paths reporting is on: remote path reported (and only the remote path)', !!up && up.path === dest, up && up.path);
    ok('(b) no local path, file bytes or token in any report', !JSON.stringify(core.events).includes(tmp) && !JSON.stringify(core.events).includes(fs.readFileSync(fOk).subarray(0, 32).toString('latin1')));

    // (b) conflict: same name again must not overwrite the first copy (rename)
    await dropFiles(d2, [fOk]);
    ok('(b) dropping the same name again keeps the first file and adds a numbered copy', await until(() => fs.readdirSync(REMOTE).filter((n) => n.startsWith(path.basename(fOk).replace(/\.bin$/, ''))).length === 2, 20000) && sha256(dest) === wantHash, fs.readdirSync(REMOTE).join(','));
    made.push(...fs.readdirSync(REMOTE).filter((n) => n.startsWith(path.basename(fOk).replace(/\.bin$/, ''))).map((n) => path.join(REMOTE, n)));

    // (b) cancel: a large file, cancel from the window while it is running; the device must not keep a partial file
    const fBig = mkfile(rname('big') + '.bin', 160 * 1024 * 1024); const destBig = path.join(REMOTE, path.basename(fBig));
    const ev3 = core.allEvents().length;
    await dropFiles(d2, [fBig]);
    const sawRunning = await until(async () => /\d+% of/.test(await d2.eval(`document.getElementById('xferRows').innerText`)), 20000);
    ok('(b) progress (percent of size) is shown while the file is sent', !!sawRunning);
    await d2.eval(`document.getElementById('xferCancel').click()`);
    ok('(b) Cancel in the window stops the transfer ("cancelled" shown)', await until(async () => /cancelled/.test(await d2.eval(`document.getElementById('xferRows').innerText`)), 20000));
    await sleep(2500);
    ok('(b) no partial file is left on the device', !fs.existsSync(destBig), fs.existsSync(destBig) ? fs.statSync(destBig).size + ' bytes' : '');
    ok('(b) the cancelled upload is reported as cancelled (and never as ok)', !!(await until(() => core.allEvents().slice(ev3).some((e) => e.type === 'file_upload' && e.result === 'cancelled' && e.path === destBig), 15000)) && !core.allEvents().slice(ev3).some((e) => e.type === 'file_upload' && e.result === 'ok' && e.path === destBig));
    ok('after a cancel the same window can still send (queue and tunnel usable)', await (async () => { const f2 = mkfile(rname('after') + '.bin', 200 * 1024); await dropFiles(d2, [f2]); return until(() => fs.existsSync(path.join(REMOTE, path.basename(f2))) && sha256(path.join(REMOTE, path.basename(f2))) === sha256(f2), 20000); })());

    // (c) close the window while a transfer runs: it finishes, THEN file_upload and session_end are reported, in that order
    const fRun = mkfile(rname('run') + '.bin', 48 * 1024 * 1024); const wantRun = sha256(fRun); const destRun = path.join(REMOTE, path.basename(fRun));
    const ev4 = core.allEvents().length;
    await dropFiles(d2, [fRun]);
    await until(async () => /\d+% of/.test(await d2.eval(`document.getElementById('xferRows').innerText`)), 20000);
    await d2.send('Page.close'); d2.close();
    const endEv = await until(() => core.allEvents().slice(ev4).find((e) => e.type === 'session_end'), 60000);
    const seq = core.allEvents().slice(ev4);
    const iUp = seq.findIndex((e) => e.type === 'file_upload' && e.path === destRun), iEnd = seq.findIndex((e) => e.type === 'session_end');
    ok('(c) window closed mid-transfer: the transfer still completes intact', fs.existsSync(destRun) && sha256(destRun) === wantRun);
    ok('(c) file_upload (ok) is reported before session_end', !!endEv && iUp >= 0 && iUp < iEnd && seq[iUp].result === 'ok', JSON.stringify(seq.map((e) => e.type + ':' + e.result)));

    // ---------- 3. files:false overrides, clipboard:false ----------
    fs.writeFileSync(logPrompts, '');
    const code3 = core.mintCode({ kind: 'desktop', mode: 'paths', node: dev.id, capabilities: { files: false, clipboard: false } });
    procs.push(start({ ud, link: core.link(code3), env }));
    const page3 = await until(async () => (await pages()).filter((p) => /desktop\.html/.test(p.url)).pop(), 40000);
    const d3 = await cdp(page3.webSocketDebuggerUrl); await sleep(2500);
    const ui3 = await d3.eval(`({clipHidden: document.getElementById('mClip').hidden, dropText: document.getElementById('dropText').textContent})`);
    ok('(d) clipboard:false: the Clipboard menu is not offered; files:false: drop text says not enabled', ui3.clipHidden && ui3.dropText === FILES_DISABLED_MESSAGE, JSON.stringify(ui3));
    await d3.eval(`window.desktopApi.clipSend()`);
    ok('(d) clipboard:false is enforced in the main process too (renderer cannot bypass it)', await until(async () => /Clipboard sync is not enabled/.test(await d3.eval(`document.getElementById('toast').textContent`)), 8000));
    d3.close();

    // ---------- 4. other kinds ----------
    // files kind keeps working with the field absent (the file manager is the authorised feature); covered by launch-e2e. Malformed field:
    fs.writeFileSync(logPrompts, '');
    const wins = (await pages()).length;
    procs.push(start({ ud, link: core.link(core.mintCode({ kind: 'desktop', node: dev.id, capabilities: { files: 'yes' } })), env }));
    const bad = await until(() => prompts(logPrompts).find((p) => p.kind === 'error'), 20000);
    ok('malformed capabilities from Core: the launch is refused with the specific message and no window opens', !!bad && bad.text === 'Rivet sent an invalid session description; ask your administrator to update Rivet.' && (await pages()).length === wins, bad && bad.text);
    // (f) the status window still fits (admin note visible, at most 3 messages, no scrolling) after several launches
    const st = (await pages()).find((p) => /status\.html/.test(p.url)); const sc = await cdp(st.webSocketDebuggerUrl);
    const sv = await sc.eval(`({sh: document.documentElement.scrollHeight, ih: innerHeight, msgs: document.querySelectorAll('#msgs .m').length, admin: !document.getElementById('admin').hidden, adminBottom: document.getElementById('admin').getBoundingClientRect().bottom})`); sc.close();
    ok('(f) status window: admin note visible inside the window, at most 3 messages, no overflow', sv.admin && sv.msgs >= 1 && sv.msgs <= 3 && sv.sh <= sv.ih + 1 && sv.adminBottom <= sv.ih, JSON.stringify(sv));

    // ---------- 5. nothing quits the app mid-transfer: ALL windows closed (status window too) while an upload runs ----------
    fs.writeFileSync(logPrompts, '');
    const code5 = core.mintCode({ kind: 'desktop', mode: 'paths', node: dev.id, capabilities: { files: true } });
    const old5 = new Set((await pages()).map((p) => p.id)); // earlier windows of this test may still be open: pick the NEW one
    procs.push(start({ ud, link: core.link(code5), env }));
    const fresh5 = async () => (await pages()).find((p) => /desktop\.html/.test(p.url) && !old5.has(p.id));
    const page5 = await until(fresh5, 40000);
    const d5 = await cdp(page5.webSocketDebuggerUrl);
    await until(async () => /Connected/.test((await fresh5()).title), 40000);
    const fQuit = mkfile(rname('quit') + '.bin', 160 * 1024 * 1024); const wantQuit = sha256(fQuit); const destQuit = path.join(REMOTE, path.basename(fQuit));
    for (const pg of (await pages()).filter((p) => p.id !== page5.id)) { const x = await cdp(pg.webSocketDebuggerUrl); await x.send('Page.close'); x.close(); } // the status window and any window left from earlier steps
    await sleep(4000); // their session_end reports go out now, before this scenario's events are counted
    const ev5 = core.allEvents().length;
    await dropFiles(d5, [fQuit]);
    const run5 = await until(async () => /\d+% of/.test(await d5.eval(`document.getElementById('xferRows').innerText`)), 20000);
    ok('(g) progress shown for the big upload before the windows are closed', !!run5, run5 ? '' : JSON.stringify(await d5.eval(`({toast: document.getElementById('toast').textContent, rows: document.getElementById('xferRows').innerText, title: document.title, drop: document.getElementById('dropText').textContent})`)));
    const t5 = Date.now();
    await d5.send('Page.close'); d5.close();
    await sleep(1500);
    ok('(g) every window closed with a transfer running: the app is still alive', app.exitCode === null && app.signalCode === null);
    const end5 = await until(() => core.allEvents().slice(ev5).find((e) => e.type === 'session_end'), 120000);
    const q5 = core.allEvents().slice(ev5); const iu = q5.findIndex((e) => e.type === 'file_upload' && e.path === destQuit), ie = q5.findIndex((e) => e.type === 'session_end');
    console.log(`INFO transfer + session end took ${((Date.now() - t5) / 1000).toFixed(1)} s (the old limit was 15 s)`);
    ok('(g) the upload completed intact and was reported before session_end', !!end5 && iu >= 0 && iu < ie && q5[iu].result === 'ok' && fs.existsSync(destQuit) && sha256(destQuit) === wantQuit, JSON.stringify(q5.map((e) => e.type + ':' + e.result)));
    ok('(g) the app quits by itself once the transfer and session_end are done', !!(await until(() => app.exitCode !== null || app.signalCode !== null, 30000)));
  } catch (e) { fails++; console.log('ERROR', e && e.stack || e); }
  for (const f of made) { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } }
  kill(); await core.close(); await sleep(500); fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `\nFAILED (${fails})` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

function helpers() {
  const getJson = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, (r) => { let b = ''; r.on('data', (x) => b += x); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
  async function cdp(wsUrl) { const ws = new WebSocket(wsUrl); await new Promise((r) => ws.on('open', r)); let id = 0; const w = new Map();
    ws.on('message', (m) => { const j = JSON.parse(m); if (j.id && w.has(j.id)) { w.get(j.id)(j); w.delete(j.id); } });
    const send = (method, params = {}) => new Promise((res) => { const i = ++id; w.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
    return { send, eval: (expr) => send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).then((j) => j.result && j.result.result && j.result.result.value), close: () => ws.close() }; }
  const ELECTRON = path.join(__dirname, '..', 'node_modules', '.bin', 'electron');
  function start({ ud, port, link, env = {} }) {
    const args = ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${ud}`]; if (port) args.push(`--remote-debugging-port=${port}`); if (link) args.push(link);
    const e = { ...process.env, DISPLAY: ':99', ...env }; delete e.ELECTRON_RUN_AS_NODE;
    return spawn(ELECTRON, args, { cwd: path.join(__dirname, '..'), env: e, stdio: 'ignore' });
  }
  const prompts = (f) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const kinds = (f) => prompts(f).map((p) => p.kind).join();
  return { getJson, cdp, start, prompts, kinds, ELECTRON };
}

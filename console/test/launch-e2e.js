// End-to-end: the real Electron app on Xvfb is started with a real rivetconsole:// link, talking to a fake Core (this process) and the
// throwaway MeshCentral on 4431 + test agent. Native dialogs are answered by the dev-only test hook (RIVET_CONSOLE_TEST_ANSWER; ignored
// by packaged builds). Usage: env -u ELECTRON_RUN_AS_NODE node test/launch-e2e.js   (needs test-env.sh up, test-agent.sh, Xvfb :99)
const { spawn } = require('child_process'); const WebSocket = require('ws'); const http = require('http'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { startFakeCore } = require('./fake-core');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };
const until = async (f, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await f(); if (v) return v; } catch { /* retry */ } await sleep(250); } return false; };
const getJson = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, (r) => { let b = ''; r.on('data', (d) => b += d); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
async function cdp(wsUrl) { const ws = new WebSocket(wsUrl); await new Promise((r) => ws.on('open', r)); let id = 0; const w = new Map();
  ws.on('message', (m) => { const j = JSON.parse(m); if (j.id && w.has(j.id)) { w.get(j.id)(j); w.delete(j.id); } });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; w.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  return { send, eval: (expr) => send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).then((j) => j.result && j.result.result && j.result.result.value), close: () => ws.close() }; }

let nextPort = 9360;
const ELECTRON = path.join(__dirname, '..', 'node_modules', '.bin', 'electron');
function start({ ud, port, link, env = {} }) {
  const args = ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${ud}`]; if (port) args.push(`--remote-debugging-port=${port}`); if (link) args.push(link);
  const e = { ...process.env, DISPLAY: ':99', ELECTRON_RUN_AS_NODE: undefined, ...env };
  delete e.ELECTRON_RUN_AS_NODE;
  return spawn(ELECTRON, args, { cwd: path.join(__dirname, '..'), env: e, stdio: 'ignore' });
}
let allPromptText = '';
const prompts = (f) => { try { const t = fs.readFileSync(f, 'utf8'); allPromptText += t; return t.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const kinds = (f) => prompts(f).map((p) => p.kind).join();

(async () => {
  const p0 = await probeCert('https://localhost:4431'); const c0 = new MeshClient('https://localhost:4431', p0.hash); await c0.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c0.getDevices()).find((d) => d.name === 'dev-mesh' && d.online); c0.close(); if (!dev) throw new Error('test agent not online');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lbe2e-'));
  const procs = []; const kill = () => procs.forEach((p) => { try { p.kill(); } catch { /* gone */ } });
  const core = await startFakeCore({ node: dev.id, meshServer: 'https://localhost:4431' });
  let core2;
  const env = (log, extra = {}) => ({ RIVET_CONSOLE_DEV: '1', RIVET_CONSOLE_TEST_LINK_RATE: '1000', RIVET_CONSOLE_TEST_ANSWER: 'allow', RIVET_CONSOLE_TEST_PROMPT_LOG: log, ...extra });
  try {
    const ONLY = process.env.ONLY || '';
    if (!ONLY || ONLY === 'A') {
    // ================= A. direct mode OFF (default): launch from argv =================================================================
    const udA = path.join(tmp, 'udA'), logA = path.join(tmp, 'promptsA.jsonl'), portA = nextPort++;
    const code1 = core.mintCode({ kind: 'terminal' });
    const appA = start({ ud: udA, port: portA, link: core.link(code1), env: env(logA) }); procs.push(appA);
    const seenTitles = new Set();
    const pages = async () => { const l = (await getJson(portA, '/json')).filter((t) => t.type === 'page'); l.forEach((p) => seenTitles.add(p.title)); return l; };
    const termPage = await until(async () => (await pages()).find((p) => /Terminal/.test(p.title)), 40000);
    ok('first launch: terminal window opened from the link', !!termPage, termPage && termPage.title);
    ok('first launch asked: trust origin, then Mesh host, then (self-signed) certificate, in that order', kinds(logA) === 'trust-origin,trust-mesh,trust-cert', kinds(logA));
    ok('the origin prompt shows the exact origin', (prompts(logA)[0] || { text: '' }).text.includes(core.origin));
    const allPages = await pages();
    ok('NO sign-in screen and NO device list', !allPages.some((p) => /login\.html|devices\.html/.test(p.url)), JSON.stringify(allPages.map((p) => p.url.split('/').pop())));
    const status = allPages.find((p) => /status\.html/.test(p.url));
    ok('only the small status window is shown for the app itself', !!status);
    let sc = await cdp(status.webSocketDebuggerUrl); await sleep(500);
    const txt = await sc.eval(`document.body.innerText`);
    ok('status window text: ready, launch from Rivet, version, admin note that direct mode is off', /Rivet Console is ready\./.test(txt) && /Launch sessions from Rivet\./.test(txt) && /Version \d/.test(txt) && /direct sign-in .* is off/i.test(txt), txt.replace(/\n+/g, ' | ').slice(0, 200));
    const lg = await sc.eval(`window.api.login({server:'https://localhost:4431',user:'testadmin',pass:'Test-Pass-123!',remember:false})`);
    ok('direct sign-in IPC is refused while direct mode is off', lg && lg.ok === false && /turned off/.test(lg.error), JSON.stringify(lg));
    ok('device list IPC is empty while direct mode is off', JSON.stringify(await sc.eval(`window.api.listDevices()`)) === '[]');
    ok('no stored credentials offered', (await sc.eval(`window.api.loadCredentials()`)) === null);
    ok('session_start reported by the launched terminal window', await until(() => core.allEvents().some((e) => e.type === 'session_start' && e.kind === 'terminal')));
    // terminal really connected through the cookie session: type a command through the real IPC path of the window
    const tc = await cdp(termPage.webSocketDebuggerUrl); await sleep(3000);
    const termText = await tc.eval(`document.body.innerText`);
    ok('terminal window is connected (no error banner)', !/Not signed in|Session expired|failed/i.test(termText || ''), String(termText).slice(0, 80).replace(/\n/g, ' '));

    // replay of the same code from a second launch (single-instance hand-over)
    const before = core.redeems; fs.writeFileSync(logA, '');
    const second = start({ ud: udA, link: core.link(code1), env: env(logA) }); procs.push(second);
    ok('second launch is handed to the running instance (second process exits)', await until(() => second.exitCode !== null, 15000));
    ok('replay of the same code is refused with the generic message', await until(() => prompts(logA).some((p) => p.kind === 'error' && /expired or was already used/.test(p.text))) && core.redeems === before + 1);
    ok('replay opens no extra window', (await pages()).filter((p) => /Terminal/.test(p.title)).length === 1);

    // second code, desktop, via second-instance: pinned origin, so no prompts
    fs.writeFileSync(logA, ''); const code2 = core.mintCode({ kind: 'desktop', mode: 'notify' });
    const third = start({ ud: udA, link: core.link(code2), env: env(logA) }); procs.push(third);
    const deskPage = await until(async () => (await pages()).find((p) => /dev-mesh/.test(p.title) && /desktop\.html/.test(p.url)), 40000);
    ok('desktop window opens from a queued second-instance link, with no new prompt', !!deskPage && kinds(logA) === '', kinds(logA));
    const dcn = await cdp(deskPage.webSocketDebuggerUrl); await sleep(1500);
    ok('notify notice shows a technician-side banner that does not claim to notify the end user', await until(async () => /cannot notify the end user/.test(await dcn.eval(`(document.getElementById('rivet-notice')||{}).textContent||''`)), 8000));
    ok('desktop session reaches Connected (KVM tunnel through the cookie session)', await until(async () => /Connected/.test((await pages()).find((p) => /desktop\.html/.test(p.url)).title), 30000), (await pages()).map((p) => p.title).join(' | '));
    // closing the window ends the session and sends session_end
    await dcn.send('Page.close'); dcn.close();
    ok('closing the desktop window sends session_end to Core', await until(() => core.allEvents().some((e) => e.type === 'session_end' && e.kind === 'desktop')));
    const ev = core.allEvents(); ok('reports carry no path (report.paths=false) and no secrets', ev.every((e) => !('path' in e)) && !JSON.stringify(core.events).match(/cookie|rivetconsole:/i));
    ok('reports used the per-session bearer token', core.events.length > 0 && core.events.every((b) => b.auth.startsWith('rpt_')));

    // files kind, with paths and a real remote mkdir through the window's IPC
    fs.writeFileSync(logA, ''); const code3 = core.mintCode({ kind: 'files', mode: 'paths' });
    const fourth = start({ ud: udA, link: core.link(code3), env: env(logA) }); procs.push(fourth);
    const filesPage = await until(async () => (await pages()).find((p) => /files\.html/.test(p.url)), 40000);
    ok('files window opens from a launch', !!filesPage);
    if (filesPage) {
      const fc = await cdp(filesPage.webSocketDebuggerUrl); await sleep(1500);
      const dn = 'rivet-launch-' + Date.now().toString(36); const lf = path.join(tmp, 'up.txt'); fs.writeFileSync(lf, 'hello-launch');
      const r1 = await fc.eval(`window.filesApi.remoteMkdir('/tmp', ${JSON.stringify(dn)})`);
      const r2 = await fc.eval(`window.filesApi.send([${JSON.stringify(lf)}], '/tmp/${dn}', 'rename')`);
      await until(async () => core.allEvents().some((e) => e.type === 'file_upload'), 15000);
      const r3 = await fc.eval(`window.filesApi.remoteRename('/tmp', ${JSON.stringify(dn)}, ${JSON.stringify(dn + '-r')})`);
      const r4 = await fc.eval(`window.filesApi.remoteDelete('/tmp', [${JSON.stringify(dn + '-r')}])`);
      ok('real file operations through the launched files window succeeded', r1.ok && r2.ok && r3.ok && r4.ok, JSON.stringify([r1.ok, r2.ok, r3.ok, r4.ok]));
      const fe = await until(async () => { const e = core.allEvents().filter((x) => x.kind === 'files'); return ['file_mkdir', 'file_upload', 'file_rename', 'file_delete'].every((t) => e.some((x) => x.type === t)) && e; }, 15000);
      ok('file events reported: mkdir, upload, rename, delete (all ok)', !!fe && fe.filter((x) => /^file_/.test(x.type)).every((x) => x.result === 'ok'));
      const up = fe && fe.find((x) => x.type === 'file_upload');
      ok('report.paths=true: remote path and byte count included; never file contents', !!up && up.path === `/tmp/${dn}/up.txt` && up.bytes === 12 && !JSON.stringify(core.events).includes('hello-launch'), JSON.stringify(up));
      await fc.send('Page.close'); fc.close();
    }
    ok('files session_end reported', await until(() => core.allEvents().some((e) => e.type === 'session_end' && e.kind === 'files')));
    sc.close(); tc.close();

    // ---- negative paths that must be refused (same app instance) --------------------------------------------------------------
    for (const [mode, re, label] of [['redirect', /could not start/, 'redirect is not followed'], ['wrong_report_origin', /could not start/, 'forged report.url is refused'], ['mesh_http', /could not start/, 'http mesh.server is refused'], ['approval_required', /Approval required/, 'approval_required message shown'], ['client_too_old', /too old/, '426 shows update message']]) {
      fs.writeFileSync(logA, ''); core.redirectHits = 0; const winsBefore = (await pages()).length;
      const pr = start({ ud: udA, link: core.link(core.mintCode({ mode })), env: env(logA) }); procs.push(pr);
      const got = await until(() => prompts(logA).find((p) => p.kind === 'error'), 20000);
      ok(label, !!got && re.test(got.text) && (await pages()).length === winsBefore && (mode !== 'redirect' || core.redirectHits === 0), got && got.text);
    }
    fs.writeFileSync(logA, ''); const pr2 = start({ ud: udA, link: 'rivetconsole://connect?v=1&origin=' + encodeURIComponent(core.origin) + '&code=' + 'A'.repeat(43) + '&evil=1', env: env(logA) }); procs.push(pr2);
    ok('malformed link (extra parameter) is refused with a user-visible error', !!(await until(() => prompts(logA).find((p) => p.kind === 'error' && /not valid/.test(p.text)))));
    // ---- the code, link and cookie never appear in any window title, the real log file, or any dialog text ----------------------------
    for (const p of await pages()) seenTitles.add(p.title);
    prompts(logA);
    const logFile = path.join(udA, 'logs', 'console.log'); const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const secrets = [...core.codes_minted, ...core.cookies, 'rivetconsole://connect', 'rpt_'];
    ok('console.log exists and records the launches (host and step names)', /launch: link from localhost:/.test(logText) && /launch: session open kind=/.test(logText), `${logText.length} bytes`);
    ok('the real log file contains no code, link, cookie or report token', secrets.every((x) => !logText.includes(x)), secrets.filter((x) => logText.includes(x)).map((x) => x.slice(0, 12)).join());
    ok('no window title (all titles seen) contains a code, link, cookie or token', secrets.every((x) => ![...seenTitles].join('\n').includes(x)), [...seenTitles].join(' | ').slice(0, 200));
    ok('no dialog text (error or trust prompts) contains a code, link, cookie or token', allPromptText.length > 0 && secrets.every((x) => !allPromptText.includes(x)));
    appA.kill(); await sleep(1000);

    }
    if (!ONLY || ONLY === 'B') {
    // ================= B. untrusted origin: nothing is sent ===================================================================================
    core2 = await startFakeCore({ node: dev.id, meshServer: 'https://localhost:4431' }); const logB = path.join(tmp, 'promptsB.jsonl');
    const appB = start({ ud: path.join(tmp, 'udB'), port: nextPort++, link: core2.link(core2.mintCode()), env: env(logB, { RIVET_CONSOLE_TEST_ANSWER: 'deny' }) }); procs.push(appB);
    ok('untrusted origin: user is asked and declines', !!(await until(() => kinds(logB) === 'trust-origin', 40000)));
    await sleep(3000);
    ok('untrusted origin: the fake Core received NO request at all', core2.requests.length === 0, `requests=${core2.requests.length}`);
    appB.kill(); await sleep(800);

    }
    if (!ONLY || ONLY === 'C') {
    // ================= C. direct mode ON + a launch at the same time ===========================================================================
    const udC = path.join(tmp, 'udC'), logC = path.join(tmp, 'promptsC.jsonl'), portC = nextPort++;
    const appC = start({ ud: udC, port: portC, env: env(logC, { RIVET_CONSOLE_DIRECT: '1' }) }); procs.push(appC);
    const pagesC = async () => (await getJson(portC, '/json')).filter((t) => t.type === 'page');
    const login = await until(async () => (await pagesC()).find((p) => /login\.html/.test(p.url)), 30000);
    ok('direct mode ON (dev env) shows the sign-in screen', !!login);
    let lc = await cdp(login.webSocketDebuggerUrl);
    await lc.eval(`server.value='https://localhost:4431';user.value='testadmin';pass.value='Test-Pass-123!';f.requestSubmit()`); await sleep(2500); await lc.eval(`f.requestSubmit()`);
    const devp = await until(async () => (await pagesC()).find((p) => /devices\.html/.test(p.url)), 30000);
    ok('direct sign-in works and lists devices', !!devp); lc.close();
    let dc = await cdp(devp.webSocketDebuggerUrl); await sleep(1500);
    const rows0 = await dc.eval(`document.querySelectorAll('#rows tr').length`); ok('direct device rows rendered', rows0 >= 1, `rows=${rows0}`);
    // open a direct-mode terminal first
    const nid = await dc.eval(`document.querySelector('button[data-k=desktop]').dataset.n`);
    console.log('   direct open:', JSON.stringify(await dc.eval(`window.api.openDevice('terminal', ${JSON.stringify(nid)})`)), nid && nid.slice(0, 20));
    await until(async () => (await pagesC()).filter((p) => /Terminal/.test(p.title)).length === 1, 15000);
    // now a launch while the direct session is open
    const evBefore = core.allEvents().length, batchesBefore = core.events.length; const codeC = core.mintCode({ kind: 'terminal' });
    const launchC = start({ ud: udC, link: core.link(codeC), env: env(logC, { RIVET_CONSOLE_DIRECT: '1' }) }); procs.push(launchC);
    ok('launch while direct mode is on opens a second terminal window', await until(async () => (await pagesC()).filter((p) => /Terminal/.test(p.title)).length === 2, 40000));
    console.log('   C titles:', JSON.stringify((await pagesC()).map((p) => p.title)), 'prompts:', JSON.stringify(prompts(logC).map((p) => p.kind + ':' + p.text.slice(0, 120))));
    ok('launch session reported; direct-mode window reported nothing of its own', await until(() => core.allEvents().length > evBefore) && core.allEvents().slice(evBefore).every((e) => e.kind === 'terminal'));
    const sessionsSeen = new Set(core.events.slice(batchesBefore).map((b) => b.body.session_id)); ok('only ONE Core session id appears (the launch); the direct window is not reported', sessionsSeen.size === 1);
    ok('device list still works after the launch (direct session undisturbed)', (await dc.eval(`window.api.listDevices().then((l) => l.length)`)) >= 1);
    // close the launch window (the one that is not the direct one): close both terminals via CDP, then the direct list must still be usable
    const terms = (await pagesC()).filter((p) => /Terminal/.test(p.title));
    for (const t of terms) { const x = await cdp(t.webSocketDebuggerUrl); await x.send('Page.close'); x.close(); await sleep(500); }
    ok('launch session ended with session_end', await until(() => core.allEvents().some((e) => e.type === 'session_end' && core.events.length > 0)));
    ok('direct device list and a new direct session still work after the launch ended', (await dc.eval(`window.api.listDevices().then((l) => l.length)`)) >= 1 && (await dc.eval(`window.api.openDevice('terminal', ${JSON.stringify(nid)})`)).ok === true);
    dc.close(); appC.kill();
    }
    if (core2) await core2.close();
  } catch (e) { fails++; console.log('ERROR', e && e.stack || e); }
  kill(); await core.close(); await sleep(500); fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `\nFAILED (${fails})` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

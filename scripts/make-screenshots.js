#!/usr/bin/env node
// Regenerates the four app screenshots used by docs/SETUP-GUIDE.md (docs/images/10..13). Test environment only; no secrets here.
//
// Prerequisites (all on this machine, nothing on the real server / port 4430):
//   scripts/test-env.sh up > /tmp/test-env.out 2>&1      # throwaway MeshCentral on https://localhost:4431
//   scripts/test-agent.sh      > /tmp/agent.out 2>&1      # Linux agent, group Lab
//   scripts/desktop-agent.sh   > /tmp/deskagent.out 2>&1  # KVM agent, group DeskLab, display :0
//   Xvfb :99 -screen 0 1280x800x24 &                      # display the app runs on
//   (cd console && PATH=$HOME/opt/node/bin:$PATH npx tsc -p .)
//   pkill xmessage on :0 first (stray windows break the input tests; this script starts its own)
// Run:
//   PATH=$HOME/opt/node/bin:$PATH node scripts/make-screenshots.js
//
// What it does: starts a fake Rivet (console/test/fake-core.js, plain http://localhost origin, development exception), temporarily
// renames the DeskLab test device to a generic name (ACCOUNTING-PC) and restores it afterwards, creates neutral demo folders
// (/tmp/rivet-demo-local, /tmp/rivet-demo-remote), draws neutral windows on the remote display :0, runs the real Electron app on
// Xvfb :99 and grabs each window or dialog with ImageMagick `import -window <id>`. No window manager runs on Xvfb, so the images
// have no title bars (the window title is only used by this script to find the window).
// Images are then reduced with `convert -strip` + 8-bit palette quantisation when > 380 KB.
'use strict';
const { spawn, execFileSync } = require('child_process');
const path = require('path'), fs = require('fs'), os = require('os'), http = require('http');
const CON = path.join(__dirname, '..', 'console');
const WebSocket = require(path.join(CON, 'node_modules', 'ws'));
const { MeshClient, probeCert } = require(path.join(CON, 'dist', 'mesh.js'));
const { startFakeCore } = require(path.join(CON, 'test', 'fake-core'));
const OUT = path.join(__dirname, '..', 'docs', 'images');
const FAKE_NAME = process.env.DEVICE_NAME || 'ACCOUNTING-PC', GROUP = 'DeskLab';
const LOCAL = '/tmp/rivet-demo-local', REMOTE = '/tmp/rivet-demo-remote';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await f(); if (v) return v; } catch { /* retry */ } await sleep(250); } return false; };
const getJson = (port, p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, (r) => { let b = ''; r.on('data', (d) => b += d); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
async function cdp(wsUrl) { const ws = new WebSocket(wsUrl); await new Promise((r) => ws.on('open', r)); let id = 0; const w = new Map();
  ws.on('message', (m) => { const j = JSON.parse(m); if (j.id && w.has(j.id)) { w.get(j.id)(j); w.delete(j.id); } });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; w.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  return { send, eval: (expr) => send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }).then((j) => j.result && j.result.result && j.result.result.value), close: () => ws.close() }; }

// ---- X helpers -------------------------------------------------------------------------------------------------------------------
const xtree = (disp = ':99') => execFileSync('xwininfo', ['-root', '-children', '-display', disp], { encoding: 'utf8' }).split('\n')
  .map((l) => /^\s+(0x[0-9a-f]+) (?:"([^"]*)"|\(has no name\)):.*?\s(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(l)).filter(Boolean)
  .map((m) => ({ id: m[1], name: m[2] || '', w: +m[3], h: +m[4], x: +m[5], y: +m[6] })).filter((w) => w.w > 50 && w.h > 50);
const grab = (id, file) => execFileSync('import', ['-display', ':99', '-window', id, file]);
const finish = (file) => { // 8-bit, stripped, under the size budget
  execFileSync('convert', [file, '-strip', '-depth', '8', file]);
  if (fs.statSync(file).size > 380 * 1024) execFileSync('convert', [file, '-colors', '256', '-strip', 'PNG8:' + file]);
  return fs.statSync(file).size;
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  for (const d of [LOCAL, REMOTE]) if (fs.existsSync(d)) throw new Error(d + ' exists; remove it first');
  const S = 'https://localhost:4431', p0 = await probeCert(S);
  const mc = new MeshClient(S, p0.hash); await mc.connect('testadmin', 'Test-Pass-123!');
  const dev = (await mc.getDevices()).find((d) => d.groupName === GROUP && d.online); if (!dev) throw new Error('DeskLab agent not online');
  const oldName = dev.name;
  const rename = async (name) => { mc.send({ action: 'changedevice', nodeid: dev.id, name }); await sleep(1500); };
  const procs = [], xm = [], tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-shots-'));
  const results = [];
  let core;
  const startApp = ({ ud, port, link, env = {} }) => {
    const args = ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${ud}`, `--remote-debugging-port=${port}`]; if (link) args.push(link);
    const e = { ...process.env, DISPLAY: ':99', RIVET_CONSOLE_DEV: '1', ...env }; delete e.ELECTRON_RUN_AS_NODE;
    const pr = spawn(path.join(CON, 'node_modules', '.bin', 'electron'), args, { cwd: CON, env: e, stdio: 'ignore', detached: true }); procs.push(pr); return pr;
  };
  const pagesOf = async (port) => (await getJson(port, '/json')).filter((t) => t.type === 'page');
  try {
    // ---- neutral demo data ------------------------------------------------------------------------------------------------------
    const mk = (dir, files, when) => { for (const [n, size] of files) { const f = path.join(dir, n); if (!n.includes('.')) { fs.mkdirSync(f, { recursive: true }); } else fs.writeFileSync(f, Buffer.alloc(size, 65)); const t = new Date(when - Math.floor(Math.random() * 20) * 86400000 - 3600000 * (size % 11)); fs.utimesSync(f, t, t); } };
    fs.mkdirSync(LOCAL); fs.mkdirSync(REMOTE);
    const now = Date.now();
    mk(LOCAL, [['Documents'], ['Pictures'], ['Reports'], ['invoice-2026-014.pdf', 184320], ['invoice-2026-015.pdf', 176128], ['budget-2026.xlsx', 52224], ['meeting-notes.txt', 3200], ['logo.png', 21504]], now);
    mk(REMOTE, [['Archive'], ['Reports'], ['Shared'], ['annual-report-2025.pdf', 2411520], ['timesheet-march.xlsx', 38912], ['readme.txt', 1100], ['team-photo.jpg', 845824]], now);
    await rename(FAKE_NAME);
    // neutral content on the remote display (:0)
    const xmsg = (geo, bg, ...text) => { const pr = spawn('xmessage', ['-display', ':0', '-geometry', geo, '-bg', bg, '-fg', 'black', '-buttons', 'OK', ...text], { stdio: 'ignore' }); xm.push(pr); };
    xmsg('+90+80', '#dbe7f5', 'Remote computer\n\nQuarterly report (draft)\n\nThis is a demonstration screen.');
    xmsg('+520+300', '#e9f2dc', 'Reminder\n\nBackup finished successfully.\nNext backup: tonight 02:00.');
    xmsg('+200+470', '#f6ecd0', 'Welcome\n\nThis computer is managed remotely.');
    core = await startFakeCore({ node: dev.id, meshServer: S, port: Number(process.env.CORE_PORT) || 0 });
    const ENV_ALLOW = { RIVET_CONSOLE_TEST_LINK_RATE: '1000', RIVET_CONSOLE_TEST_ANSWER: 'allow', RIVET_CONSOLE_TEST_PROMPT_LOG: path.join(tmp, 'prompts.jsonl') };

    // ---- 10: status window (direct mode off = default) ---------------------------------------------------------------------------
    let port = 9460, app = startApp({ ud: path.join(tmp, 'ud10'), port });
    const st = await until(async () => (await pagesOf(port)).find((p) => /status\.html/.test(p.url)));
    await sleep(1500);
    const stw = xtree().find((w) => /Rivet Console|Console/.test(w.name) && w.w < 600) || xtree().filter((w) => w.w < 600).pop();
    if (!st || !stw) throw new Error('status window not found: ' + JSON.stringify(xtree()));
    grab(stw.id, path.join(OUT, '10-status-window.png')); results.push(['10-status-window.png', finish(path.join(OUT, '10-status-window.png'))]);

    // ---- 11: first-launch approval dialog: link given, NO auto-answer ---------------------------------------------------------------
    const before = new Set(xtree().map((w) => w.id));
    const second = startApp({ ud: path.join(tmp, 'ud10'), port: port + 1, link: core.link(core.mintCode({ kind: 'terminal' })) }); // single-instance hand-over to `app`
    const dlg = await until(() => xtree().find((w) => !before.has(w.id) && w.w > 200 && w.h > 80), 20000);
    if (!dlg) throw new Error('no dialog appeared: ' + JSON.stringify(xtree()));
    await sleep(800);
    console.log('dialog window:', JSON.stringify(dlg));
    grab(dlg.id, path.join(OUT, '11-trust-prompt.png')); results.push(['11-trust-prompt.png', finish(path.join(OUT, '11-trust-prompt.png'))]);
    for (const pr of [second, app]) try { process.kill(-pr.pid, 'SIGKILL'); } catch { /* gone */ }  // dismiss: closing the app cancels the prompt, nothing was sent
    await sleep(1500); if (core.requests.length) throw new Error('the fake Core received a request although the prompt was not answered');

    // ---- 12 + 13: sessions with the dev hook answering "allow" ------------------------------------------------------------------------
    port = 9470; app = startApp({ ud: path.join(tmp, 'ud12'), port, link: core.link(core.mintCode({ kind: 'desktop', mode: 'valid' })), env: ENV_ALLOW });
    const desk = await until(async () => (await pagesOf(port)).find((p) => /desktop\.html/.test(p.url) && new RegExp(FAKE_NAME + ' Connected').test(p.title)), 60000);
    if (!desk) throw new Error('desktop session did not connect: ' + JSON.stringify((await pagesOf(port)).map((p) => p.title)));
    await sleep(6000);
    const dc = await cdp(desk.webSocketDebuggerUrl);
    console.log('desktop title:', (await pagesOf(port)).map((p) => p.title).join(' | '));
    const dw = xtree().find((w) => new RegExp(FAKE_NAME + ' Connected').test(w.name)) || xtree().filter((w) => w.w > 500).pop();
    console.log('desktop window:', JSON.stringify(dw));
    grab(dw.id, path.join(OUT, '12-desktop-session.png')); results.push(['12-desktop-session.png', finish(path.join(OUT, '12-desktop-session.png'))]);
    await dc.send('Page.close'); dc.close(); await sleep(1500);

    const seen = new Set(xtree().map((w) => w.id));
    spawn(path.join(CON, 'node_modules', '.bin', 'electron'), ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(tmp, 'ud12')}`, core.link(core.mintCode({ kind: 'files', mode: 'valid' }))], { cwd: CON, env: (() => { const e = { ...process.env, DISPLAY: ':99', RIVET_CONSOLE_DEV: '1', ...ENV_ALLOW }; delete e.ELECTRON_RUN_AS_NODE; return e; })(), stdio: 'ignore' }).on('error', () => {});
    const fp = await until(async () => (await pagesOf(port)).find((p) => /files\.html/.test(p.url)), 60000);
    if (!fp) throw new Error('files window did not open');
    const fc = await cdp(fp.webSocketDebuggerUrl); await sleep(2000);
    const goto = async (pane, p) => { await fc.eval(`(()=>{const i=document.querySelector('#pane-${pane} .pathbar input');i.value=${JSON.stringify(p)};i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))})()`); await sleep(1200); };
    await goto('local', LOCAL); await goto('remote', REMOTE); await sleep(1000);
    // The local pane lists the real owner of the demo files (the account running this script): show a generic name instead.
    await fc.eval(`(()=>{const me=${JSON.stringify(os.userInfo().username)};document.querySelectorAll('#pane-local tbody td').forEach((td)=>{if(td.textContent===me)td.textContent='demo-user'})})()`);
    const fw = xtree().filter((w) => !seen.has(w.id) && w.w > 500).pop() || xtree().filter((w) => w.w > 500).pop();
    console.log('files rows: local=' + await fc.eval(`document.querySelectorAll('#pane-local tbody tr').length`) + ' remote=' + await fc.eval(`document.querySelectorAll('#pane-remote tbody tr').length`));
    grab(fw.id, path.join(OUT, '13-file-manager.png')); results.push(['13-file-manager.png', finish(path.join(OUT, '13-file-manager.png'))]);
    fc.close();
  } catch (e) { console.error('FAILED:', e && e.message || e); process.exitCode = 1;
  } finally {
    for (const pr of procs) try { process.kill(-pr.pid, 'SIGKILL'); } catch { /* gone; killing the whole group because Electron helpers outlive the main process */ }
    for (const pr of xm) try { pr.kill(); } catch { /* gone */ }
    try { await sleep(500); mc.send({ action: 'changedevice', nodeid: dev.id, name: oldName }); await sleep(1500); } catch { /* best effort */ }
    try { mc.close(); } catch { /* gone */ }
    if (core) await Promise.race([core.close(), sleep(3000)]);
    fs.rmSync(LOCAL, { recursive: true, force: true }); fs.rmSync(REMOTE, { recursive: true, force: true }); fs.rmSync(tmp, { recursive: true, force: true });
    console.log(results.map((r) => `${r[0]} ${r[1]} bytes`).join('\n'));
    process.exit(0);
  }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });

// env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/terminal-electron-hardening.js --no-sandbox --disable-gpu
const { app, clipboard } = require('electron');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { TerminalSession } = require('../dist/terminal/session.js');
const { registerTerminalIpc, openTerminalWindow } = require('../dist/terminal/index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (m) => { console.log('FAIL', m); app.exit(1); throw new Error(m); };
let pauses = 0, resumes = 0;
const P = TerminalSession.prototype, op = P.pause, or = P.resume;
P.pause = function () { pauses++; return op.call(this); }; P.resume = function () { resumes++; return or.call(this); };
app.whenReady().then(async () => {
  const S = 'https://localhost:4431', p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh' && d.online);
  registerTerminalIpc(() => c);
  const w = openTerminalWindow(dev, 1);
  await new Promise((r) => w.webContents.once('did-finish-load', r));
  const js = (s) => w.webContents.executeJavaScript(s);
  const text = () => js(`document.querySelector('.xterm-rows').innerText + '|' + document.getElementById('status').textContent`);
  const waitFor = async (re, what, n = 120) => { for (let i = 0; i < n; i++) { const t = await text(); if (re.test(t)) return t; await sleep(250); } fail('timeout ' + what + ': ' + (await text())); };
  await waitFor(/\|Connected/, 'connected'); w.webContents.focus();
  // 1. re-open while active must not produce a spurious ended
  await js(`window.__ended = 0; window.term.onEnded(() => window.__ended++); window.term.open(80, 24)`);
  await sleep(1500);
  const ended = await js('window.__ended'); const t1 = await text();
  if (ended !== 0) fail('spurious ended after re-open: ' + ended);
  if (!/\|Connected/.test(t1)) fail('status after re-open: ' + t1);
  console.log('PASS re-open while active emits no spurious ended');
  // 2. clipboard via IPC
  clipboard.writeText('from-main');
  const rd = await js(`window.term.clipRead()`); if (rd !== 'from-main') fail('clipRead ' + rd);
  await js(`window.term.clipWrite('from-renderer')`); await sleep(300);
  if (await clipboard.readText() !== 'from-renderer') fail('clipWrite');
  console.log('PASS clipboard read/write via main IPC');
  // 3. heavy output: ack-driven backpressure engages, page stays alive, output completes
  await js(`window.term.input('yes | head -c 30000000 | tr y z; echo FLOW_DONE_$((1+1))\\n')`);
  // Freeze the renderer so it cannot ack: unacked bytes must pass the high-water mark and force a pause (deterministic).
  await sleep(150); await js(`(() => { const t = Date.now(); while (Date.now() - t < 2500) {} return 1; })()`);
  await waitFor(/FLOW_DONE_2\s*\n/, 'flow done', 400);
  console.log('PASS 30MB output rendered to completion (pauses=' + pauses + ' resumes=' + resumes + ')');
  if (pauses < 1 || resumes < 1) fail('backpressure never engaged'); console.log('PASS backpressure pause/resume engaged via renderer acks');
  // 4. remote close with consent-style message shows reason
  c.close(); app.exit(0);
});
setTimeout(() => { console.log('FAIL global timeout'); app.exit(2); }, 170000);

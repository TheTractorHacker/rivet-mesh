// Does a terminal session keep up while its window is hidden (minimised / behind others)? Chromium throttles timers of hidden pages to 1 Hz;
// xterm.js parses output from timers, so with backgroundThrottling on the unacked-bytes window never drains and the remote output crawls.
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/perf-terminal-bg.js --no-sandbox --disable-gpu       (needs the test Mesh + agent 'dev-mesh')
// Prints seconds to receive+render `seq 1 N` with the window shown and with it hidden (win.hide()), N=LINES (default 200000, about 1.3 MB).
const { app } = require('electron');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { registerTerminalIpc, openTerminalWindow } = require('../dist/terminal/index.js');
const P = require('./perf-common');
const LINES = +process.env.LINES || 200000, RUNS = +process.env.RUNS || 3, CAP = +process.env.CAP || 40; // CAP: seconds before a run counts as timed out
app.on('window-all-closed', () => {}); // keep running between runs
app.whenReady().then(async () => {
  const S = 'https://localhost:4431', pr = await probeCert(S);
  const c = new MeshClient(S, pr.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh' && d.online);
  if (!dev) { console.log('FAIL no online dev-mesh'); app.exit(2); return; }
  registerTerminalIpc(() => c);
  const res = { shown: [], hidden: [] };
  for (const mode of ['shown', 'hidden', 'shown', 'hidden', 'shown', 'hidden'].slice(0, RUNS * 2)) {
    const w = openTerminalWindow(dev, 1), wc = w.webContents;
    await new Promise((r) => wc.once('did-finish-load', r));
    const text = () => Promise.race([P.sleep(1500).then(() => ''), wc.executeJavaScript(`document.querySelector('.xterm-rows').innerText + '|' + document.getElementById('status').textContent`)]); // a throttled page may not answer at all: that counts as 'not done yet'
    for (let i = 0; i < 20 && !/\|Connected/.test(await text()); i++) { if (i % 5 === 4) console.log('waiting:', JSON.stringify((await text()).slice(-80))); await P.sleep(250); }
    await P.sleep(1500);
    console.log('connected', mode); if (mode === 'hidden') { w.hide(); await P.sleep(500); console.log('hidden'); }
    const t0 = Date.now(); console.log('sending');
    await wc.executeJavaScript(`window.term.input('seq 1 ${LINES}; echo DONE_$((6*7))_MARK\\n')`);
    let ok = false; while (Date.now() - t0 < CAP * 1000) { if (/DONE_42_MARK\s*\n/.test(await text())) { ok = true; break; } await P.sleep(200); }
    res[mode].push(ok ? (Date.now() - t0) / 1000 : CAP); console.log('run', mode, ok ? 'ok' : 'TIMEOUT', res[mode].slice(-1)[0]);
    w.destroy(); await P.sleep(1500);
  }
  for (const m of ['shown', 'hidden']) console.log(`${m.padEnd(8)} seconds for ${LINES} lines: ${P.fmt(res[m], ' s')}`);
  const ratio = P.median(res.hidden) / P.median(res.shown);
  P.assert('hidden terminal is not more than 2x slower than a visible one', ratio < 2, 'ratio ' + ratio.toFixed(2));
  c.close(); P.done((n) => app.exit(n));
}).catch((e) => { console.log('FAIL', e); app.exit(1); });

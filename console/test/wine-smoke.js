// Runs the packaged WINDOWS build under wine+Xvfb, signs in to the test server, opens files + desktop windows,
// then reports the app's own diagnostics log (stalls, unresponsive windows). Needs: test-env up, test-agent, Xvfb :99, wine.
const { spawn, execSync } = require('child_process'); const WebSocket = require('ws'); const http = require('http'); const fs = require('fs'); const path = require('path');
const PORT = 9444, EXE = path.resolve(__dirname, '../release/win-unpacked/Rivet Console.exe'), OUT = process.env.SHOTS || '/tmp';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => { let b = ''; r.on('data', (d) => b += d); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
async function cdp(u) { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const w = new Map(); ws.on('message', (m) => { const j = JSON.parse(m); if (j.id && w.has(j.id)) { w.get(j.id)(j); w.delete(j.id); } }); return { eval: (e) => new Promise((res) => { const i = ++id; w.set(i, res); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((j) => j.result && j.result.result && j.result.result.value), close: () => ws.close() }; }
const pages = async () => (await get('/json')).filter((t) => t.type === 'page');
(async () => {
  // Direct mode is OFF by default and RIVET_CONSOLE_DIRECT is ignored by packaged builds: enable it the way an administrator would (machine policy).
  try { execSync(`WINEDEBUG=-all wine reg add HKLM\\\\Software\\\\RivetConsole /v AllowDirectMode /t REG_DWORD /d 1 /f`, { stdio: 'ignore', env: { ...process.env, DISPLAY: ':99' } }); } catch (e) { console.log('WARN could not set AllowDirectMode in the wine registry:', e.message); }
  const app = spawn('wine', [EXE, '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${PORT}`], { env: { ...process.env, DISPLAY: ':99', WINEDEBUG: '-all', ELECTRON_RUN_AS_NODE: undefined }, stdio: 'ignore' });
  let ok = true;
  try {
    let t0; for (let i = 0; i < 90; i++) { try { t0 = (await pages())[0]; if (t0) break; } catch {} await sleep(1000); }
    console.log(t0 ? 'PASS app window opened under wine: ' + t0.title : 'FAIL no window'); if (!t0) throw new Error('no window');
    let c = await cdp(t0.webSocketDebuggerUrl);
    await c.eval(`server.value='https://localhost:4431';user.value='testadmin';pass.value='Test-Pass-123!';f.requestSubmit()`); await sleep(3000);
    await c.eval(`f.requestSubmit()`);
    let dev; for (let i = 0; i < 25; i++) { await sleep(1000); dev = (await pages()).find((p) => /devices/.test(p.url)); if (dev) break; }
    console.log(dev ? 'PASS signed in, device list shown' : 'FAIL sign-in'); if (!dev) throw new Error('no devices page');
    c.close(); c = await cdp(dev.webSocketDebuggerUrl); await sleep(1500);
    const id = await c.eval(`document.querySelector('button[data-k=desktop]').dataset.n`);
    for (const k of ['files', 'desktop']) { await c.eval(`window.api.openDevice('${k}', ${JSON.stringify(id)})`); await sleep(6000); }
    console.log('windows:', JSON.stringify((await pages()).map((p) => p.title)));
    execSync(`DISPLAY=:99 import -window root ${OUT}/wine-windows.png`);
    const files = (await pages()).find((p) => /Files/.test(p.title));
    if (files) { const f = await cdp(files.webSocketDebuggerUrl); await sleep(1500); const rows = await f.eval(`document.querySelectorAll('tbody tr').length`); console.log('files window: table rows =', rows); f.close(); }
  } catch (e) { ok = false; console.log('ERROR', e.message); }
  app.kill();
  try { execSync(`WINEDEBUG=-all wine reg delete HKLM\\\\Software\\\\RivetConsole /v AllowDirectMode /f`, { stdio: 'ignore', env: { ...process.env, DISPLAY: ':99' } }); } catch { /* best effort */ }
  // the app's own diagnostics log
  try { const logs = execSync(`find ${process.env.HOME}/.wine -name console.log -path '*logs*' 2>/dev/null`).toString().trim().split('\n').filter(Boolean);
    for (const l of logs) { console.log('--- ' + l.replace(process.env.HOME, '~')); console.log(fs.readFileSync(l, 'utf8').split('\n').slice(-25).join('\n')); } } catch {}
  process.exit(ok ? 0 : 1);
})();

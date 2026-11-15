// End-to-end: real app on Xvfb, sign in via the login form, open a Remote desktop + terminal + files window.
// Usage: env -u ELECTRON_RUN_AS_NODE node test/app-e2e.js   (needs test-env.sh up, test-agent.sh, Xvfb :99)
const { spawn, execSync } = require('child_process'); const WebSocket = require('ws'); const http = require('http'); const fs = require('fs');
const OUT = process.env.SHOTS || '/tmp'; const PORT = 9333, UD = fs.mkdtempSync('/tmp/bgc-ud-');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => { let b = ''; r.on('data', (d) => b += d); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));
const shot = (n) => execSync(`DISPLAY=:99 import -window root ${OUT}/${n}.png`);
let fails = 0; const ok = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : '')); if (!c) fails++; };
async function cdp(wsUrl) { const ws = new WebSocket(wsUrl); await new Promise((r) => ws.on('open', r)); let id = 0; const w = new Map();
  ws.on('message', (m) => { const j = JSON.parse(m); if (j.id && w.has(j.id)) { w.get(j.id)(j); w.delete(j.id); } });
  return { eval: (expr) => new Promise((res) => { const i = ++id; w.set(i, res); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } })); }).then((j) => j.result && j.result.result && j.result.result.value), close: () => ws.close() }; }
const pages = async () => (await get('/json')).filter((t) => t.type === 'page');
(async () => {
  const app = spawn('node_modules/.bin/electron', ['.', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${PORT}`, `--user-data-dir=${UD}`], { env: { ...process.env, DISPLAY: ':99', ELECTRON_RUN_AS_NODE: undefined, RIVET_CONSOLE_DIRECT: '1' } /* direct mode is off by default; this test exercises the direct sign-in screen */, stdio: 'ignore' });
  try {
    let t0; for (let i = 0; i < 40; i++) { try { t0 = (await pages())[0]; if (t0) break; } catch {} await sleep(500); }
    ok('app window opened', !!t0, t0 && t0.title);
    let c = await cdp(t0.webSocketDebuggerUrl);
    await c.eval(`server.value='https://localhost:4431';user.value='testadmin';pass.value='Test-Pass-123!';f.requestSubmit()`);
    await sleep(2500);
    ok('self-signed cert prompts for trust', (await c.eval(`document.getElementById('trust').style.display`)) === 'block', await c.eval(`hash.textContent.slice(0,20)`));
    shot('01-trust-prompt');
    await c.eval(`f.requestSubmit()`); // second submit trusts the shown fingerprint
    let dev; for (let i = 0; i < 20; i++) { await sleep(1000); const ps = await pages(); dev = ps.find((p) => /devices/.test(p.url)); if (dev) break; }
    ok('signed in and device list shown', !!dev);
    c.close(); c = await cdp(dev.webSocketDebuggerUrl); await sleep(1500);
    const rows = await c.eval(`document.querySelectorAll('#rows tr').length`); ok('device rows rendered', rows >= 1, `rows=${rows}`);
    shot('02-device-list');
    const id = await c.eval(`document.querySelector('button[data-k=desktop]').dataset.n`);
    for (const k of ['desktop', 'terminal', 'files']) { await c.eval(`window.api.openDevice('${k}', ${JSON.stringify(id)})`); await sleep(5000); }
    const titles = (await pages()).map((p) => p.title); console.log('windows:', JSON.stringify(titles));
    ok('desktop window title format', titles.some((x) => /Connected\s+fps:\d+|Connecting|Disconnected/.test(x)), titles.find((x) => /fps|Connect/.test(x)));
    ok('terminal window opened', titles.some((x) => /erminal|Connected/.test(x)));
    ok('files window opened', titles.some((x) => /Remote:|Files/.test(x)));
    // security: launch links are validated
    const bad = await c.eval(`window.api.openDevice('desktop','not-a-node')`); ok('invalid node id refused', bad && bad.ok === false, JSON.stringify(bad));
    shot('03-sessions');
  } catch (e) { fails++; console.log('ERROR', e.message); }
  app.kill(); await sleep(500); fs.rmSync(UD, { recursive: true, force: true });
  console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();

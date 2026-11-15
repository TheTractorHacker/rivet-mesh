// Regression: a clipboard fetch that completes after the desktop window was closed must not write the OS clipboard.
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/desktop-clip-electron.js --no-sandbox --disable-gpu
// RemoteClipboard.get is stubbed (the Linux test agent has no clipboard tool) so the timing is deterministic.
const { app, ipcMain, session, clipboard } = require('electron');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { registerDesktop } = require('../dist/desktop/index.js');
const { RemoteClipboard } = require('../dist/desktop/clipboard.js');
let fails = 0; const check = (n, ok, ev) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (ev ? '  [' + ev + ']' : '')); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
RemoteClipboard.prototype.get = async function () { await sleep(1500); return { ok: true, text: 'REMOTE-CLIP' }; };

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  const S = 'https://localhost:4431', p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.groupName === (process.env.DEVGROUP || 'DeskLab') && d.online);
  if (!dev) { console.log('FAIL no online device'); app.exit(2); return; }
  const desk = registerDesktop(ipcMain, { getClient: () => c });
  for (const mode of ['control', 'closed']) {
    clipboard.writeText('LOCAL-' + mode);
    desk.open(dev.id, 'CLIP'); await sleep(800);
    const w = desk.windows()[0], wc = w.window.webContents;
    const pr = wc.executeJavaScript(`window.desktopApi.clipGet()`).catch(() => {});
    await sleep(300);
    if (mode === 'closed') { w.window.destroy(); }
    await sleep(2500); await pr;
    const now = await clipboard.readText();
    if (mode === 'control') { check('control: window open, remote clipboard is copied locally', now === 'REMOTE-CLIP', now); w.window.destroy(); await sleep(500); }
    else check('window closed before the fetch completed: OS clipboard untouched', now === 'LOCAL-closed', now);
  }
  c.close(); console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); app.exit(fails ? 1 : 0);
}).catch((e) => { console.log('FAIL exception', e); app.exit(1); });

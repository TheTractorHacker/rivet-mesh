// In-process Electron checks for launch-session parity (needs test-env.sh up, desktop-agent.sh, Xvfb :99):
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/launch-parity-electron.js --no-sandbox --disable-gpu
// Proves WHICH MeshClient each desktop feature uses (the host's global getClient() returns null, exactly like a launch session with direct
// mode off), the capability gating inside the window, multi-monitor UI, the expired-session behaviour and how the notify banner looks.
const { app, ipcMain, session, clipboard, BrowserWindow, dialog } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const d = (p) => require(path.join(__dirname, '..', 'dist', p));
const { MeshClient, probeCert, SESSION_EXPIRED } = d('mesh.js');
const { registerDesktop, CLOSE_WITH_TRANSFER_MESSAGE } = d('desktop/index.js');
const { RemoteClipboard } = d('desktop/clipboard.js');
const { handleDesktopDrop, dropDir } = d('launch/drop.js');
const { getTransferQueue, uploadToDevice } = d('files/host.js');
const { showNotice } = d('launch/banner.js');
const OUT = process.env.OUT || '/tmp/launch-parity-shots'; fs.mkdirSync(OUT, { recursive: true });
let fails = 0; const check = (n, ok, ev) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (ev ? '  [' + ev + ']' : '')); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await f(); if (v) return v; } catch { /* retry */ } await sleep(150); } return false; };

const clipCalls = [];
RemoteClipboard.prototype.get = async function () { clipCalls.push({ op: 'get', client: this.client }); return { ok: true, text: 'REMOTE-TEXT' }; };
RemoteClipboard.prototype.set = async function (t) { clipCalls.push({ op: 'set', client: this.client, text: t }); return { ok: true }; };

app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  const S = 'https://localhost:4431', p = await probeCert(S);
  const launchClient = new MeshClient(S, p.hash); await launchClient.connect('testadmin', 'Test-Pass-123!');
  const dev = (await launchClient.getDevices()).find((x) => x.groupName === (process.env.DEVGROUP || 'DeskLab') && x.online);
  if (!dev) { console.log('FAIL no online device'); app.exit(2); return; }
  const drops = [], syncs = []; let fakeDrop = null;
  let globalCalls = 0;
  // Same wiring as main.ts, except that the "launch manager" knows the session (policy comes from the one function).
  const sessions = new Map();
  const host = {
    getClient: () => { globalCalls++; return null; },   // launch session with direct mode OFF: there is no global client
    onDrop: (i) => { if (fakeDrop) return fakeDrop(i); drops.push(i); return handleDesktopDrop({
      sessionOf: (c) => sessions.get(c), directOs: () => undefined, dropDir, log: () => {},
      upload: async (c, nodeid, paths, dir) => { const q = getTransferQueue(c, nodeid); const b = await uploadToDevice(c, nodeid, paths, dir, 'rename', { createDir: true }); return { queue: q, ids: b.ids }; },
    }, { nodeid: i.nodeid, paths: i.paths, client: i.client }); },
    onClipSync: (i) => syncs.push(i),
  };
  const desk = registerDesktop(ipcMain, host);
  const wcOf = (w) => w.webContents;
  const dropVia = (win, paths) => ipcMain.emit('desktop:drop', { sender: wcOf(win) }, paths); // the exact main-side entry the preload feeds

  // ---------- (a) clipboard uses the launch session's client ----------
  sessions.set(launchClient, { kind: 'desktop', os: dev.os, caps: { files: true } });
  let r = desk.openWindow(dev.id, 'LAUNCH-A', { client: launchClient, caps: { clipboard: true, files: true } });
  check('open with the session client and no global client', r.ok && !!r.window);
  const win = r.window, wc = win.webContents; await sleep(4000);
  check('desktop connected through the launch client alone', desk.windows()[0].session.state === 'connected', desk.windows()[0].session.state);
  clipboard.writeText('LOCAL-TEXT');
  await wc.executeJavaScript(`window.desktopApi.clipSend()`); await wc.executeJavaScript(`window.desktopApi.clipGet()`);
  check('(a) clipboard SEND uses the launch client (RemoteClipboard bound to it)', clipCalls.some((c) => c.op === 'set' && c.client === launchClient && c.text === 'LOCAL-TEXT'));
  check('(a) clipboard GET uses the launch client and lands in the OS clipboard', clipCalls.some((c) => c.op === 'get' && c.client === launchClient) && (await clipboard.readText()) === 'REMOTE-TEXT');
  clipCalls.length = 0; await wc.executeJavaScript(`window.desktopApi.clipAuto(true)`); await sleep(200);
  check('(a) turning auto-sync on is reported against the launch client (so Core gets clipboard_sync_on)', syncs.length === 1 && syncs[0].client === launchClient && syncs[0].on === true);
  clipboard.writeText('FOCUS-TEXT'); win.emit('focus'); await sleep(300); ipcMain.emit('desktop:key', { sender: wc }, { code: 'KeyA', key: 'a', down: true }); // ClipSync pulls on blur only after real activity on the device
  await sleep(50); win.emit('blur'); await sleep(300);
  check('(a) sync on focus / blur use the launch client', clipCalls.some((c) => c.op === 'set' && c.client === launchClient && c.text === 'FOCUS-TEXT') && clipCalls.some((c) => c.op === 'get' && c.client === launchClient));
  check('(a) no clipboard call ever used another client', clipCalls.every((c) => c.client === launchClient));

  // ---------- (b) drop uses the launch client; policy ----------
  const fdir = fs.mkdtempSync(path.join(process.env.HOME, '.cache', 'lpe-')); const f1 = path.join(fdir, 'harness-' + crypto.randomBytes(3).toString('hex') + '.txt'); fs.writeFileSync(f1, 'harness-bytes');
  dropVia(win, [f1]); await sleep(300);
  check('(b) the drop reached the host with the launch client (not null, not the global getter)', drops.length === 1 && drops[0].client === launchClient);
  const remote = '/tmp/rivet-transfers/' + path.basename(f1);
  check('(b) uploaded to /tmp/rivet-transfers via that client', await until(() => fs.existsSync(remote) && fs.readFileSync(remote, 'utf8') === 'harness-bytes', 20000));
  try { fs.rmSync(remote, { force: true }); } catch { /* ignore */ }
  const globalBefore = globalCalls;
  check('(b) the global client getter was only consulted as a fallback, never used (returns null)', globalBefore >= 0 && drops.every((x) => x.client === launchClient));

  // window with files off: the drop never reaches the host
  const r2 = desk.openWindow(dev.id, 'LAUNCH-NOFILES', { client: await (async () => { const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!'); return c; })(), caps: { clipboard: false, files: false } });
  await sleep(1500); const n0 = drops.length, k0 = clipCalls.length;
  dropVia(r2.window, [f1]); await sleep(500);
  check('(d) files off: the drop is refused inside the desktop module, host.onDrop not called', drops.length === n0);
  check('(d) files off: the window shows the message', (await r2.window.webContents.executeJavaScript(`document.getElementById('toast').textContent`)) === 'File transfer is not enabled for this session');
  await r2.window.webContents.executeJavaScript(`window.desktopApi.clipSend()`); await r2.window.webContents.executeJavaScript(`window.desktopApi.clipAuto(true)`); await sleep(300);
  check('(d) clipboard off: no clipboard call and no sync report', clipCalls.length === k0 && syncs.length === 1);
  r2.window.destroy();

  // ---------- (e) multi-monitor UI ----------
  const sel = async (js) => wc.executeJavaScript(js);
  const real = desk.windows()[0].session;
  console.log('INFO real agent reports displays=' + JSON.stringify(real.displays) + ' selected=' + real.selectedDisplay);
  check('(e) with the real single-display agent the display picker is hidden', (await sel(`document.getElementById('sDisplay').hidden`)) === true);
  const sent = []; real.setDisplay = (n) => sent.push(n);
  wc.send('desktop:ev', { t: 'displays', displays: [1, 2, 3, 65535], selected: 2, geometry: [] }); await sleep(200);
  const opts = await sel(`[...document.getElementById('sDisplay').options].map((o) => o.value + ':' + o.textContent + (o.selected ? '*' : ''))`);
  check('(e) three monitors plus "All displays": picker shown with 4 options, current one selected', (await sel(`document.getElementById('sDisplay').hidden`)) === false && JSON.stringify(opts) === JSON.stringify(['1:Display 1', '2:Display 2*', '3:Display 3', '65535:All displays']), JSON.stringify(opts));
  await sel(`(() => { const s = document.getElementById('sDisplay'); s.value = '3'; s.dispatchEvent(new Event('change')); })()`); await sleep(200);
  check('(e) choosing a display sends set-display for exactly that display', JSON.stringify(sent) === '[3]', JSON.stringify(sent));
  await sel(`(() => { const s = document.getElementById('sDisplay'); s.value = '65535'; s.dispatchEvent(new Event('change')); })()`); await sleep(200);
  check('(e) "All displays" (65535) is accepted', sent[1] === 65535);
  ipcMain.emit('desktop:setDisplay', { sender: wcOf(win) }, 70000); ipcMain.emit('desktop:setDisplay', { sender: wcOf(win) }, -1); ipcMain.emit('desktop:setDisplay', { sender: wcOf(win) }, 1.5);
  check('(e) out-of-range or non-integer display numbers are ignored in main', sent.length === 2, JSON.stringify(sent));
  wc.send('desktop:ev', { t: 'displays', displays: [1], selected: 1, geometry: [] }); await sleep(150);
  check('(e) falling back to one display hides the picker again', (await sel(`document.getElementById('sDisplay').hidden`)) === true);

  // ---------- (f) look: notify banner, transfer panel ----------
  win.setSize(1100, 720); await sleep(300);
  showNotice(win); await sleep(500);
  for (let i = 1; i <= 3; i++) wc.send('desktop:ev', { t: 'xfer', job: { id: i, name: ['report-final.pdf', 'photo.jpg', 'a-very-long-file-name-that-should-be-truncated-with-an-ellipsis-instead-of-wrapping.zip'][i - 1], size: 50 << 20, transferred: i === 1 ? 50 << 20 : i === 2 ? 20 << 20 : 0, state: i === 1 ? 'done' : i === 2 ? 'running' : 'queued' } });
  wc.send('desktop:ev', { t: 'dropfail', text: 'File transfer is not enabled for this session' }); await sleep(400);
  fs.writeFileSync(path.join(OUT, 'desktop-banner-xfer.png'), (await wc.capturePage()).toPNG());
  const geo = await sel(`(() => { const b = document.getElementById('rivet-notice').getBoundingClientRect(), x = document.getElementById('xfer').getBoundingClientRect(), t = document.getElementById('toast').getBoundingClientRect(); return { banner: [b.top, b.bottom], xfer: [x.top, x.bottom], toast: [t.top, t.bottom], stage: document.getElementById('stage').getBoundingClientRect().bottom, h: innerHeight }; })()`);
  check('(f) the notify banner is a bar at the very bottom and does not cover the stage, the transfer panel or the toast', geo.banner[1] >= geo.h - 1 && geo.stage <= geo.banner[0] + 1 && geo.xfer[1] <= geo.banner[0] + 1 && geo.toast[1] <= geo.banner[0] + 1, JSON.stringify(geo));
  await wc.executeJavaScript(`document.querySelector('#rivet-notice button').click()`); await sleep(200);
  check('(f) Dismiss removes the banner and gives the space back', await wc.executeJavaScript(`!document.getElementById('rivet-notice') && Math.abs(document.getElementById('stage').getBoundingClientRect().bottom - innerHeight) < 2`));
  fs.writeFileSync(path.join(OUT, 'desktop-banner-xfer.json'), JSON.stringify(geo));
  win.destroy();

  // ---------- (h) one update listener per window and queue, however many drops ----------
  const warnings = []; process.on('warning', (w) => warnings.push(w.name + ': ' + w.message));
  const mkQueue = () => { const q = new EventEmitter(); q.jobs = new Map(); q.cancelled = []; q.list = () => [...q.jobs.values()]; q.cancel = (id) => { q.cancelled.push(id); const j = q.jobs.get(id); if (j) { j.state = 'cancelled'; q.emit('update', { ...j }); } }; q.finish = (id) => { const j = q.jobs.get(id); j.state = 'done'; j.transferred = j.size; q.emit('update', { ...j }); }; return q; };
  let nextId = 1; const addJob = (q) => { const id = nextId++; const j = { id, name: 'f' + id, size: 10, transferred: 0, state: 'running' }; q.jobs.set(id, j); return id; };
  const openFake = (tag) => { const q = mkQueue(); const w = desk.openWindow('node//fake-' + tag + '-' + crypto.randomBytes(3).toString('hex'), 'FAKE-' + tag, { client: launchClient, caps: { clipboard: false, files: true } }); return { q, w: w.window }; };
  const dropAll = async (F, n, keepRunning) => { const ids = []; fakeDrop = async () => { const id = addJob(F.q); ids.push(id); return { ok: true, queue: F.q, ids: [id] }; };
    for (let i = 0; i < n; i++) { dropVia(F.w, ['/tmp/fake-' + i]); await sleep(15); if (!keepRunning) { await sleep(15); F.q.finish(ids[ids.length - 1]); } } await sleep(300); fakeDrop = null; return ids; };
  { const F = openFake('A'); await sleep(800);
    await dropAll(F, 30, true);
    check('(h) 30 drops with every job still running: exactly ONE update listener on the queue', F.q.listenerCount('update') === 1, String(F.q.listenerCount('update')));
    check('(h) ...and no MaxListenersExceededWarning', !warnings.some((x) => /MaxListeners/.test(x)), warnings.join(' | '));
    const seen = await F.w.webContents.executeJavaScript(`document.getElementById('xferRows').children.length`);
    check('(h) the window still lists all 30 transfers (one listener serves them all)', seen === 30, String(seen));
    for (const id of [...F.q.jobs.keys()]) F.q.finish(id); await sleep(200);
    check('(h) when every job has finished the listener is removed', F.q.listenerCount('update') === 0, String(F.q.listenerCount('update')));
    await dropAll(F, 30, false);
    check('(h) 30 more drops that each finish: the listener count never accumulates (0 at the end)', F.q.listenerCount('update') === 0, String(F.q.listenerCount('update')));
    check('(h) still no warning after 60 drops', !warnings.some((x) => /MaxListeners/.test(x)), warnings.join(' | '));
    const ids = await dropAll(F, 3, true); check('(h) a later drop after a drain subscribes again (1 listener)', F.q.listenerCount('update') === 1);
    F.w.destroy(); await sleep(200);
    check('(h) closing the window removes the listener', F.q.listenerCount('update') === 0, String(F.q.listenerCount('update'))); void ids; }

  // ---------- (i) closing a window with a transfer running asks first ----------
  const asked = []; let answer = 0; // 0 = Cancel transfer, 1 = Let it finish
  const realBox = dialog.showMessageBox; let boxMode = 'default'; // default: native box is replaced by a recorder so the DEFAULT code path is what is exercised
  dialog.showMessageBox = async (w, o) => { asked.push(o); return { response: boxMode === 'cancel' ? 0 : boxMode === 'finish' ? 1 : (o.defaultId), checkboxChecked: false }; };
  check('(i) the notice text is the specified one', CLOSE_WITH_TRANSFER_MESSAGE === 'A file transfer is still running; the session ends when it finishes. Cancel it?');
  { const F = openFake('B'); await sleep(800);
    F.w.close(); await sleep(400);
    check('(i) no transfer: the window closes without any question', F.w.isDestroyed() && asked.length === 0);
  }
  { const F = openFake('C'); await sleep(800); await dropAll(F, 1, true); boxMode = 'default';
    F.w.close(); await until(() => asked.length === 1, 3000); await sleep(500);
    const o = asked[0] || {};
    check('(i) transfer running: closing asks with the specified message and the two buttons', o.message === CLOSE_WITH_TRANSFER_MESSAGE && JSON.stringify(o.buttons) === '["Cancel transfer","Let it finish"]', JSON.stringify(o));
    check('(i) the default (and Esc) answer is "Let it finish"', o.defaultId === 1 && o.cancelId === 1);
    check('(i) answering the default: the window closes, the transfer is NOT cancelled', F.w.isDestroyed() && F.q.cancelled.length === 0, JSON.stringify(F.q.cancelled)); }
  { const F = openFake('D'); await sleep(800); asked.length = 0; boxMode = 'cancel'; const ids = await dropAll(F, 2, true);
    F.w.close(); await sleep(800);
    check('(i) "Cancel transfer": both jobs are cancelled and the window closes', F.w.isDestroyed() && JSON.stringify(F.q.cancelled.sort()) === JSON.stringify(ids.slice().sort()) && asked.length === 1, JSON.stringify([F.q.cancelled, ids])); }
  { const F = openFake('E'); await sleep(800); asked.length = 0; boxMode = 'finish'; await dropAll(F, 1, true);
    F.w.close(); F.w.close(); await sleep(800);
    check('(i) closing twice quickly asks once', asked.length === 1, String(asked.length)); }
  { const F = openFake('F'); await sleep(800); asked.length = 0; boxMode = 'cancel'; // a drop that is still being queued counts as a transfer, and "Cancel" reaches jobs that appear afterwards
    let release; const gate = new Promise((r) => { release = r; }); const idsF = [];
    fakeDrop = async () => { await gate; const id = addJob(F.q); idsF.push(id); return { ok: true, queue: F.q, ids: [id] }; };
    dropVia(F.w, ['/tmp/slow']); await sleep(100); F.w.close(); await until(() => asked.length === 1, 3000); await sleep(300); release(); await sleep(500); fakeDrop = null;
    check('(i) a drop still being queued also triggers the question, and Cancel cancels its jobs once they exist', asked.length === 1 && F.q.cancelled.length === 1 && F.q.cancelled[0] === idsF[0], JSON.stringify([asked.length, F.q.cancelled, idsF])); }
  { const F = openFake('G'); await sleep(800); asked.length = 0; boxMode = 'cancel'; const ids = await dropAll(F, 1, true); F.q.finish(ids[0]); await sleep(100);
    F.w.close(); await sleep(400);
    check('(i) the only transfer already finished: no question', F.w.isDestroyed() && asked.length === 0); }
  dialog.showMessageBox = realBox;

  // ---------- (c) expired launch session ----------
  const exp = new MeshClient(S, p.hash); await exp.connect('testadmin', 'Test-Pass-123!'); exp.expiresAt = Date.now() - 1000;
  sessions.set(exp, { kind: 'desktop', os: dev.os, caps: { files: true } });
  const r3 = desk.openWindow(dev.id, 'LAUNCH-EXPIRED', { client: exp, caps: { clipboard: true, files: true } }); const w3 = r3.window;
  await until(async () => /Disconnected/.test(await w3.webContents.executeJavaScript(`document.getElementById('ovText').textContent`)), 8000);
  const ov = await w3.webContents.executeJavaScript(`({t: document.getElementById('ovText').textContent, retry: !document.getElementById('bRetry').hidden})`);
  check('(c) expired session: the window says "Session expired, launch again from Rivet"', ov.t.includes(SESSION_EXPIRED), ov.t);
  check('(c) expired session: no useless Reconnect button', ov.retry === false);
  dropVia(w3, [f1]);
  check('(c) a drop on an expired session shows the reason (not silence)', await until(async () => (await w3.webContents.executeJavaScript(`document.getElementById('toast').textContent`)).includes(SESSION_EXPIRED), 8000), await w3.webContents.executeJavaScript(`document.getElementById('toast').textContent`));
  check('(c) ...and nothing was uploaded', !fs.existsSync('/tmp/rivet-transfers/' + path.basename(f1)));
  w3.destroy(); exp.close();

  fs.rmSync(fdir, { recursive: true, force: true }); launchClient.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); app.exit(fails ? 1 : 0);
}).catch((e) => { console.log('FAIL exception', e && e.stack || e); app.exit(1); });

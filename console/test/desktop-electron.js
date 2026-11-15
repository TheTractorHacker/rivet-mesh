// Electron integration test (run under xvfb):
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/desktop-electron.js --no-sandbox --disable-gpu
// Opens the real desktop window against the DeskLab test agent, checks title/fps, canvas content, input and drop wiring.
const { app, ipcMain, session, clipboard } = require('electron');
const fs = require('fs'), path = require('path'), { spawn, execFileSync } = require('child_process');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { registerDesktop } = require('../dist/desktop/index.js');
const OUT = process.env.OUT || '/tmp/desktop-electron'; fs.mkdirSync(OUT, { recursive: true });
const XD = process.env.XDISP || ':0';
let fails = 0; const check = (n, ok, ev) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (ev ? '  [' + ev + ']' : '')); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  const S = 'https://localhost:4431', p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.groupName === (process.env.DEVGROUP || 'DeskLab') && d.online);
  if (!dev) { console.log('FAIL no online device'); app.exit(2); return; }
  // Content on the remote display so the screenshot proves real pixels.
  const xm = spawn('xmessage', ['-geometry', '+300+200', 'Remote desktop test window'], { env: { ...process.env, DISPLAY: XD } });
  const xev = spawn('stdbuf', ['-oL', 'xev', '-root'], { env: { ...process.env, DISPLAY: XD } });
  let xo = ''; xev.stdout.on('data', (d) => { xo += d; });

  let dropped = null;
  const desk = registerDesktop(ipcMain, { getClient: () => c, onDrop: (d) => { dropped = d; } });
  const r0 = desk.open('bogus', 'x'); check('open() rejects invalid node id', !r0.ok);
  check('open() refuses NODESKTOP rights', !desk.open(dev.id, 'x', { rights: 0x10000 }).ok);
  const r = desk.open(dev.id, 'DESK-LAB'); check('open() ok', r.ok);
  await sleep(500);
  const w = desk.windows()[0]; check('one window registered', !!w);
  check('second open focuses existing window', desk.open(dev.id, 'DESK-LAB').ok && desk.windows().length === 1);
  const win = w.window, wc = win.webContents;
  await sleep(7000);
  const title = win.getTitle();
  check("title is '<HOST> Connected  fps:<n>'", /^DESK-LAB Connected {2}fps:\d+$/.test(title), title);
  check('session connected, screen known', w.session.state === 'connected' && w.session.width === 1280, `${w.session.width}x${w.session.height}`);
  const cvInfo = await wc.executeJavaScript(`(()=>{const c=document.getElementById('cv');const x=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let nz=0;for(let i=0;i<x.length;i+=4*97)if(x[i]|x[i+1]|x[i+2])nz++;return {w:c.width,h:c.height,cssw:c.style.width,nz,overlayHidden:document.getElementById('overlay').hidden}})()`);
  check('canvas sized to remote screen, drawn content present, overlay hidden', cvInfo.w === 1280 && cvInfo.h === 800 && cvInfo.nz > 20 && cvInfo.overlayHidden, JSON.stringify(cvInfo));
  fs.writeFileSync(path.join(OUT, 'window.png'), (await wc.capturePage()).toPNG());
  const canvasPng = await wc.executeJavaScript(`document.getElementById('cv').toDataURL('image/png')`);
  fs.writeFileSync(path.join(OUT, 'canvas.png'), Buffer.from(canvasPng.split(',')[1], 'base64'));

  // fps counter moves when the screen changes: poke the pointer so the agent repaints cursor area
  let maxfps = 0;
  for (let i = 0; i < 30; i++) { wc.sendInputEvent({ type: 'mouseMove', x: 100 + i * 20, y: 150 + (i % 5) * 30 }); await sleep(80); const m = /fps:(\d+)/.exec(win.getTitle()); if (m) maxfps = Math.max(maxfps, +m[1]); }
  console.log('INFO max fps seen in title during pointer movement: ' + maxfps);

  // Input through the real renderer: mouse + keyboard via Chromium input events -> canvas handlers -> preload -> main -> tunnel.
  const [cw, ch] = win.getContentSize(); const rect = await wc.executeJavaScript(`(()=>{const r=document.getElementById('cv').getBoundingClientRect();return {l:r.left,t:r.top,w:r.width,h:r.height}})()`);
  xo = ''; const px = Math.round(rect.l + rect.w * 0.5), py = Math.round(rect.t + rect.h * 0.25);
  wc.sendInputEvent({ type: 'mouseMove', x: px, y: py }); await sleep(600);
  const m = [...xo.matchAll(/root:\((\d+),(\d+)\)/g)].map((q) => [+q[1], +q[2]]).pop();
  check('renderer mouse position maps to remote coords (center-x, 25% y)', !!m && Math.abs(m[0] - 640) <= 4 && Math.abs(m[1] - 200) <= 4, JSON.stringify(m));
  xo = ''; wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 }); wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 }); await sleep(600);
  check('renderer click reaches agent', /ButtonPress/.test(xo) && /ButtonRelease/.test(xo));
  await wc.executeJavaScript(`document.getElementById('cv').focus()`);
  xo = ''; wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' }); wc.sendInputEvent({ type: 'char', keyCode: 'a' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' }); await sleep(700);
  check('renderer key press reaches agent (KeyPress seen on root)', /KeyPress/.test(xo));

  // Toolbar: view-only blocks, settings change keeps stream alive
  await wc.executeJavaScript(`document.getElementById('bView').click()`); await sleep(300);
  xo = ''; wc.sendInputEvent({ type: 'mouseMove', x: px + 40, y: py + 40 }); await sleep(500);
  check('view-only toolbar toggle stops input', !/MotionNotify/.test(xo));
  await wc.executeJavaScript(`document.getElementById('bView').click()`);
  await wc.executeJavaScript(`(()=>{const q=document.getElementById('rQ');q.value=20;q.dispatchEvent(new Event('change'));const s=document.getElementById('rS');s.value=50;s.dispatchEvent(new Event('change'))})()`);
  const t0 = w.session.tiles; await sleep(2500);
  check('settings change applied, stream continues', w.session.settings.quality === 20 && w.session.settings.scalePct === 50 && w.session.tiles > t0, JSON.stringify(w.session.settings));

  // Review fixes: tiles are acknowledged by the renderer (backpressure counter drains), and a release outside the canvas is clamped.
  w.session.refresh(); await sleep(1500);
  check('renderer acknowledges tiles (in-flight drains to ~0)', w.session.tiles > 0 && w.session.flow.inflight <= 2, 'inflight=' + w.session.flow.inflight);
  const seen = []; const origMouse = w.session.mouse.bind(w.session); w.session.mouse = (...a) => { seen.push(a); return origMouse(...a); };
  await wc.executeJavaScript(`window.dispatchEvent(new MouseEvent('mouseup',{button:0,clientX:-500,clientY:99999,bubbles:true}))`); await sleep(300);
  const up = seen.find((a) => a[0] === 'up');
  check('mouse release outside the canvas is clamped to the remote screen edge', !!up && up[1] === 0 && up[2] === 799, JSON.stringify(up));
  await wc.executeJavaScript(`window.dispatchEvent(new MouseEvent('mouseup',{button:0,clientX:99999,clientY:-5,bubbles:true}))`); await sleep(300);
  const up2 = seen.filter((a) => a[0] === 'up')[1];
  check('release beyond right/top edge clamps to (w-1, 0)', !!up2 && up2[1] === 1279 && up2[2] === 0, JSON.stringify(up2));
  w.session.mouse = origMouse;

  // Clipboard via the UI buttons: local -> remote send is acknowledged; failure on get surfaces as a toast
  clipboard.writeText('console clipboard test');
  await wc.executeJavaScript(`document.getElementById('bClipSend').click()`); await sleep(2000);
  let toast = await wc.executeJavaScript(`document.getElementById('toast').textContent`);
  check('Send clipboard shows success toast', /Clipboard sent \(22 characters\)/.test(toast), toast);
  await wc.executeJavaScript(`document.getElementById('bClipGet').click()`); await sleep(9500);
  toast = await wc.executeJavaScript(`document.getElementById('toast').textContent`);
  console.log('INFO Get clipboard outcome toast: ' + toast);

  // Drop: main-side forwarding (a real OS drop cannot be synthesized headlessly; the preload path needs a real File)
  ipcMain.emit('desktop:drop', { sender: wc }, ['/tmp/a.txt', 'relative/bad', 42, '/tmp/dir with space']);
  await sleep(300);
  check("'desktop:drop' forwards only absolute string paths with nodeid", dropped && dropped.nodeid === dev.id && JSON.stringify(dropped.paths) === JSON.stringify(['/tmp/a.txt', '/tmp/dir with space']), JSON.stringify(dropped && dropped.paths));

  // Fullscreen + disconnect UI
  await wc.executeJavaScript(`document.getElementById('bFull').click()`); await sleep(800);
  check('fullscreen toggles', win.isFullScreen());
  await wc.executeJavaScript(`document.getElementById('bFull').click()`); await sleep(500);
  w.session.close(); await sleep(500);
  const ov = await wc.executeJavaScript(`({t:document.getElementById('ovText').textContent,h:document.getElementById('overlay').hidden,retry:!document.getElementById('bRetry').hidden})`);
  check('disconnect shows overlay with Reconnect', !ov.h && ov.retry && /Disconnected/.test(ov.t), JSON.stringify(ov));
  check('title shows Disconnected', /Disconnected$/.test(win.getTitle()), win.getTitle());
  xm.kill(); xev.kill(); c.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); app.exit(fails ? 1 : 0);
}).catch((e) => { console.log('FAIL exception', e); app.exit(1); });

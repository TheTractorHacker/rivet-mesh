// Renderer smoke test for the desktop window UI with a fake desktopApi (no server, no Meshcentral): connection pill, session timer,
// clipboard indicator and toggle, shortcuts (they must NOT reach the device), paste-as-typing, auto reconnect with countdown and
// Stop, presets, menus (aria-expanded, Esc), drop overlay text and transfer destination.
//   env -u ELECTRON_RUN_AS_NODE xvfb-run -a npx electron test/desktop-renderer-smoke.js --no-sandbox --disable-gpu
const { app, BrowserWindow } = require('electron'); const path = require('path'); const fs = require('fs'); const os = require('os');
let fails = 0; const check = (n, ok, x) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (x !== undefined && !ok ? '  [' + JSON.stringify(x) + ']' : '')); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const preload = path.join(os.tmpdir(), 'rivet-smoke-preload-' + process.pid + '.js');
fs.writeFileSync(preload, `
window.__calls = []; let cb = () => {};
const rec = (n) => (...a) => { window.__calls.push([n, ...a]); };
window.desktopApi = { ready: async () => window.__info, onEvent: (f) => { window.__emit = f; }, reconnect: rec('reconnect'), mouse: rec('mouse'), key: rec('key'), tileAck: rec('tileAck'),
  releaseKeys: rec('releaseKeys'), ctrlAltDel: rec('cad'), refresh: rec('refresh'), setDisplay: rec('setDisplay'), setViewOnly: rec('setViewOnly'), setInputLock: rec('lock'), typeText: rec('typeText'),
  setSettings: rec('setSettings'), setFullscreen: rec('fullscreen'), cancelTransfers: rec('cancel'), clipAuto: rec('clipAuto'), clipSend: async () => { window.__calls.push(['clipSend']); return true; },
  clipGet: async () => true, pasteType: rec('pasteType'), disconnect: rec('disconnect') };
window.__info = { name: 'LAB-PC', nodeid: 'node//x', caps: { clipboard: true, files: true }, clipAuto: true, viewOnly: false, forced: false };
`);
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1100, height: 700, show: true, webPreferences: { preload, contextIsolation: false, sandbox: false, nodeIntegration: false } });
  const errs = []; win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 3) errs.push(e.message); }); win.webContents.on('preload-error', (_e, p, er) => errs.push(String(er)));
  await win.loadFile(path.join(__dirname, '..', 'renderer', 'desktop', 'desktop.html')); await sleep(300);
  const js = (s) => win.webContents.executeJavaScript(s);
  const emit = (ev) => js(`window.__emit(${JSON.stringify(ev)})`);
  const calls = () => js('JSON.stringify(window.__calls)').then(JSON.parse); const clear = () => js('window.__calls.length = 0');
  const key = (code, mods = {}) => js(`(()=>{document.getElementById('cv').focus();const e=new KeyboardEvent('keydown',${JSON.stringify({ code, key: code.replace('Key', '').toLowerCase(), bubbles: true, cancelable: true, ...mods })});window.dispatchEvent(e);return e.defaultPrevented})()`);

  check('no script errors at load', errs.length === 0, errs);
  check('initial: connecting pill, timer hidden, clipboard indicator on', await js(`document.getElementById('conn').dataset.state==='connecting' && document.getElementById('timer').hidden && /Clipboard sync: on/.test(document.getElementById('bClipInd').textContent)`));
  await emit({ t: 'state', state: 'connected' }); await emit({ t: 'screen', w: 800, h: 600 }); await sleep(1300);
  check('connected: pill green state text, timer visible and ticking', await js(`document.getElementById('conn').dataset.state==='connected' && !document.getElementById('timer').hidden && /^\\d\\d:\\d\\d$/.test(document.getElementById('timer').textContent) && document.getElementById('timer').textContent!=='00:00'`));
  check('title keeps the Connected format', await js(`/LAB-PC Connected/.test(document.title)`), await js('document.title'));

  // clipboard indicator
  await emit({ t: 'clip', dir: 'send', ok: true, auto: true, chars: 5 });
  check('auto send shows in the indicator, no toast', await js(`/sent \\d\\d:\\d\\d/.test(document.getElementById('bClipInd').textContent) && document.getElementById('toast').hidden`), await js(`document.getElementById('bClipInd').textContent`));
  await emit({ t: 'clip', dir: 'get', ok: false, auto: true, error: 'No clipboard received.' });
  check('auto error turns the indicator red and says why in the status line', await js(`document.getElementById('bClipInd').classList.contains('err') && /No clipboard/.test(document.getElementById('status').textContent)`));
  await emit({ t: 'clip', dir: 'send', ok: true, auto: false, chars: 7 });
  check('manual send still toasts', await js(`/Clipboard sent \\(7 characters\\)/.test(document.getElementById('toast').textContent)`));
  await clear(); await js(`document.getElementById('bClipInd').click()`);
  check('indicator click toggles (asks main to turn it off)', JSON.stringify(await calls()) === '[["clipAuto",false]]', await calls());
  await emit({ t: 'clipmode', on: false });
  check('clipmode off: indicator says off, checkbox cleared', await js(`/sync: off/.test(document.getElementById('bClipInd').textContent) && !document.getElementById('cClipAuto').checked && document.getElementById('bClipInd').getAttribute('aria-pressed')==='false'`));
  await emit({ t: 'clipmode', on: true });

  // shortcuts never reach the device
  await clear();
  const p1 = await key('KeyV', { ctrlKey: true, shiftKey: true });
  let c = await calls();
  check('Ctrl+Shift+V: releases held keys, asks main to type the clipboard, sends no key', p1 && c.some((x) => x[0] === 'pasteType') && !c.some((x) => x[0] === 'key') && c[0][0] === 'releaseKeys', c);
  await clear(); await key('KeyF', { ctrlKey: true, altKey: true, shiftKey: true }); c = await calls();
  check('Ctrl+Alt+Shift+F: fullscreen, nothing to the device', c.some((x) => x[0] === 'fullscreen' && x[1] === true) && !c.some((x) => x[0] === 'key'), c);
  await clear(); await key('KeyC', { ctrlKey: true, altKey: true, shiftKey: true }); c = await calls();
  check('Ctrl+Alt+Shift+C: toggles clipboard sync', c.some((x) => x[0] === 'clipAuto' && x[1] === false) && !c.some((x) => x[0] === 'key'), c);
  await clear(); await key('KeyD', { ctrlKey: true, altKey: true, shiftKey: true }); c = await calls();
  check('Ctrl+Alt+Shift+D: disconnects', c.some((x) => x[0] === 'disconnect') && !c.some((x) => x[0] === 'key'), c);
  await clear(); await key('KeyV', { ctrlKey: true }); c = await calls();
  check('plain Ctrl+V goes to the device as a normal key', c.some((x) => x[0] === 'key' && x[1].code === 'KeyV' && x[1].ctrl), c);
  await clear(); await key('KeyF', { ctrlKey: true, altKey: true }); c = await calls();
  check('Ctrl+Alt+F (no Shift) is not a shortcut', c.some((x) => x[0] === 'key'), c);

  // menus
  await js(`document.getElementById('bHelp').click()`);
  check('Shortcuts menu opens with aria-expanded', await js(`!document.getElementById('pHelp').hidden && document.getElementById('bHelp').getAttribute('aria-expanded')==='true'`));
  await js(`document.getElementById('cv').focus(); window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}))`);
  check('Esc closes the menu', await js(`document.getElementById('pHelp').hidden && document.getElementById('bHelp').getAttribute('aria-expanded')==='false'`));
  await clear(); await js(`document.getElementById('bSet').click(); const s=document.getElementById('sPreset'); s.value='low'; s.dispatchEvent(new Event('change'))`); c = await calls();
  check('preset Low bandwidth applies quality 20, scale 50', c.some((x) => x[0] === 'setSettings' && x[1].quality === 20 && x[1].scalePct === 50), c);
  await js(`const q=document.getElementById('rQ'); q.value=60; q.dispatchEvent(new Event('change'))`);
  check('moving a slider switches the preset to Custom', await js(`document.getElementById('sPreset').value==='custom'`));
  await js(`document.getElementById('bPasteType').click()`);
  check('menu item Type clipboard on device calls pasteType', (await calls()).some((x) => x[0] === 'pasteType'));

  // drop
  await emit({ t: 'dropped', count: 2 }); await emit({ t: 'dropdest', dest: 'C:\\Users\\Public\\Desktop' });
  await emit({ t: 'xfer', job: { id: 1, name: 'a.txt', size: 100, transferred: 50, state: 'running' } });
  check('drop: progress list shows the destination folder', await js(`!document.getElementById('xfer').hidden && /C:\\\\Users\\\\Public\\\\Desktop/.test(document.getElementById('xferDest').textContent)`));
  check('drop overlay text mentions folders', await js(`/files or folders/.test(document.getElementById('dropText').textContent)`));
  await emit({ t: 'dropfail', text: 'File transfer is not enabled for this session' });
  check('drop failure is visible', await js(`/not enabled/.test(document.getElementById('toast').textContent)`));

  // reconnect
  await sleep(1700); // the Disconnect shortcut above arms a 1.5 s guard against auto reconnect
  await clear(); await emit({ t: 'state', state: 'closed', detail: 'Connection closed' }); await sleep(100);
  check('unexpected drop: Disconnected + countdown + Reconnect now + Stop trying', await js(`/Disconnected/.test(document.getElementById('ovText').textContent) && /Reconnecting in \\d+ s \\(attempt 1 of 3\\)/.test(document.getElementById('ovText').textContent) && !document.getElementById('bRetry').hidden && !document.getElementById('bRetryCancel').hidden && document.getElementById('conn').dataset.state==='closed'`), await js(`document.getElementById('ovText').textContent`));
  await sleep(2300); c = await calls();
  check('after the countdown it reconnects by itself', c.some((x) => x[0] === 'reconnect'), c);
  await emit({ t: 'state', state: 'closed', detail: 'Connection closed' }); await sleep(100); await js(`document.getElementById('bRetryCancel').click()`); await clear(); await sleep(2600);
  check('Stop trying cancels the pending reconnect and keeps the manual button', !(await calls()).some((x) => x[0] === 'reconnect') && await js(`!document.getElementById('bRetry').hidden && document.getElementById('bRetryCancel').hidden`));
  await emit({ t: 'state', state: 'closed', detail: 'The consent request was denied' }); await sleep(100);
  check('a refusal is not retried automatically', await js(`!/Reconnecting in/.test(document.getElementById('ovText').textContent)`));
  await emit({ t: 'state', state: 'closed', detail: 'Session expired, launch again from Rivet' });
  check('expired launch session: no Reconnect button at all', await js(`document.getElementById('bRetry').hidden`));

  const shot = process.env.SHOT; if (shot) fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
  check('no script errors during the run', errs.length === 0, errs);
  fs.rmSync(preload, { force: true }); console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); app.exit(fails ? 1 : 0);
}).catch((e) => { console.log('FAIL exception', e); app.exit(1); });

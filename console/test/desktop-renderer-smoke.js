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
  clipGet: async () => true, pasteType: rec('pasteType'), disconnect: rec('disconnect'), combo: rec('combo'), saveView: rec('saveView'),
  screenshot: async (b) => { window.__calls.push(['screenshot', b.byteLength]); return window.__shot; } };
window.__shot = { ok: true, name: 'shot.png' };
window.__info = { name: 'LAB-PC', nodeid: 'node//x', caps: { clipboard: true, files: true }, clipAuto: true, viewOnly: false, forced: false,
  combos: [{ id: 'alt-tab', label: 'Alt+Tab', group: 'window' }, { id: 'win', label: 'Windows key', group: 'system' }, { id: 'esc', label: 'Esc', group: 'keys' }],
  view: { preset: 'sharp', quality: 75, scalePct: 100, timer: 33, type: 4, zoom: '125', swapMouse: true, reverseWheel: false } };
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
  check('remembered view is applied from ready()', await js(`document.getElementById('sFit').value==='125' && document.getElementById('cSwap').checked && document.getElementById('sPreset').value==='sharp' && document.getElementById('rQ').value==='75' && document.getElementById('sE').value==='4' && document.getElementById('sT').value==='33'`));
  check('initial: connecting pill, timer hidden, clipboard indicator on', await js(`document.getElementById('conn').dataset.state==='connecting' && document.getElementById('timer').hidden && /Clipboard sync: on/.test(document.getElementById('bClipInd').textContent)`));
  await emit({ t: 'state', state: 'connected' }); await emit({ t: 'screen', w: 800, h: 600 }); await sleep(1300);
  check('connected: pill green state text, timer visible and ticking', await js(`document.getElementById('conn').dataset.state==='connected' && !document.getElementById('timer').hidden && /^\\d\\d:\\d\\d$/.test(document.getElementById('timer').textContent) && document.getElementById('timer').textContent!=='00:00'`));
  check('title keeps the Connected format', await js(`/LAB-PC Connected/.test(document.title)`), await js('document.title'));

  // clipboard indicator
  await emit({ t: 'clip', dir: 'send', ok: true, auto: true, chars: 5 });
  check('auto send shows in the indicator, no toast', await js(`/sent \\d\\d:\\d\\d/.test(document.getElementById('bClipInd').textContent) && document.getElementById('toast').hidden`), await js(`document.getElementById('bClipInd').textContent`));
  await emit({ t: 'clip', dir: 'get', ok: false, auto: true, error: 'No clipboard received.' });
  check('auto error turns the indicator red and says why in the status line', await js(`document.getElementById('bClipInd').classList.contains('err') && /No clipboard/.test(document.getElementById('status').textContent)`));
  await emit({ t: 'clip', dir: 'send', ok: false, auto: true, error: 'long explanation', short: 'device not answering' });
  check('problem shows a short human message', await js(`/problem: device not answering/.test(document.getElementById('bClipInd').textContent)`), await js(`document.getElementById('bClipInd').textContent`));
  await emit({ t: 'clip', dir: 'get', ok: true, auto: true, phase: 'start' });
  check('syncing while a device call runs', await js(`/\\(syncing\\)/.test(document.getElementById('bClipInd').textContent)`));
  await emit({ t: 'clip', dir: 'get', ok: true, auto: true, phase: 'skip' });
  check('a no-op call returns to the last note (the problem stays)', await js(`/problem/.test(document.getElementById('bClipInd').textContent)`));
  await emit({ t: 'clip', dir: 'send', ok: true, auto: true, chars: 3 });
  check('the next success recovers by itself: red gone, status line cleared', await js(`!document.getElementById('bClipInd').classList.contains('err') && /sent \\d\\d:\\d\\d/.test(document.getElementById('bClipInd').textContent) && document.getElementById('status').textContent === ''`), await js(`document.getElementById('bClipInd').textContent + '|' + document.getElementById('status').textContent`));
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


  // ---- feature parity: remembered view, special keys, type text, screenshot, details, zoom, mouse options ----
  await clear(); await js(`(()=>{const c=document.getElementById('cv');c.focus();c.dispatchEvent(new MouseEvent('mousedown',{button:0,clientX:10,clientY:10,bubbles:true,cancelable:true}));window.dispatchEvent(new MouseEvent('mouseup',{button:0,clientX:10,clientY:10,bubbles:true}))})()`); c = await calls();
  check('swap mouse buttons: a left click goes to the device as a right click', c.filter((x) => x[0] === 'mouse').map((x) => x[1].button).join() === 'right,right', c);
  await js(`(()=>{const w=document.getElementById('cSwap'); w.checked=false; w.dispatchEvent(new Event('change'))})()`);
  check('changing a mouse option is remembered through saveView', (await calls()).some((x) => x[0] === 'saveView' && x[1].swapMouse === false && x[1].zoom === '125' && x[1].type === 4));
  await clear(); await js(`(()=>{const z=document.getElementById('sFit'); z.value='50'; z.dispatchEvent(new Event('change'))})()`);
  check('zoom 50 percent: canvas is half the remote size and the choice is remembered', await js(`document.getElementById('cv').style.width==='400px' && document.getElementById('cv').style.height==='300px'`) && (await calls()).some((x) => x[0] === 'saveView' && x[1].zoom === '50'));
  await js(`(()=>{const z=document.getElementById('sFit'); z.value='200'; z.dispatchEvent(new Event('change'))})()`);
  check('zoom 200 percent: canvas twice the size, stage scrolls from the top left', await js(`document.getElementById('cv').style.width==='1600px' && document.getElementById('stage').style.alignItems==='flex-start'`));
  await js(`(()=>{const z=document.getElementById('sFit'); z.value='fit'; z.dispatchEvent(new Event('change'))})()`);
  check('fit: canvas fits the stage', await js(`document.getElementById('cv').getBoundingClientRect().width <= document.getElementById('stage').clientWidth && document.getElementById('stage').style.alignItems==='center'`));
  await emit({ t: 'displays', displays: [0, 1, 65535], selected: 1, geometry: [{ id: 0, w: 1920, h: 1080 }, { id: 1, w: 2560, h: 1440 }] });
  check('display selector shows the resolution of each display', await js(`[...document.querySelectorAll('#sDisplay option')].map((o)=>o.textContent).join('|')==='Display 0 (1920x1080)|Display 1 (2560x1440)|All displays' && !document.getElementById('sDisplay').hidden`));
  await emit({ t: 'displays', displays: [0], selected: 0, geometry: [] });
  check('a single display hides the selector', await js(`document.getElementById('sDisplay').hidden`));

  await js(`document.getElementById('bKeys').click()`);
  check('special keys menu: Ctrl+Alt+Del first, then the chords main sent, grouped', await js(`!document.getElementById('pKeys').hidden && [...document.querySelectorAll('#pKeys button')].map((b)=>b.textContent).join('|')==='Ctrl+Alt+Del|Windows key|Alt+Tab|Esc' && document.getElementById('bKeys').getAttribute('aria-expanded')==='true'`), await js(`[...document.querySelectorAll('#pKeys button')].map((b)=>b.textContent).join('|')`));
  await clear(); await js(`[...document.querySelectorAll('#pKeys button')].find((b)=>b.textContent==='Alt+Tab').click()`); c = await calls();
  check('choosing Alt+Tab sends combo alt-tab only, and closes the menu', c.length === 1 && c[0][0] === 'combo' && c[0][1] === 'alt-tab' && await js(`document.getElementById('pKeys').hidden`), c);
  await clear(); await js(`document.getElementById('bKeys').click(); [...document.querySelectorAll('#pKeys button')][0].click()`);
  check('Ctrl+Alt+Del entry uses the dedicated command', (await calls()).some((x) => x[0] === 'cad'));
  await emit({ t: 'viewonly', on: true, forced: false });
  check('view only: badge shown, special keys, type text and Ctrl+Alt+Del disabled', await js(`!document.getElementById('viewBadge').hidden && document.getElementById('bKeys').disabled && document.getElementById('bTypeGo').disabled && document.getElementById('bCad').disabled`));
  await clear(); await js(`document.getElementById('bKeys').disabled=false; document.getElementById('bKeys').click(); [...document.querySelectorAll('#pKeys button')][2].click()`);
  check('view only: even a forced click sends no combo', !(await calls()).some((x) => x[0] === 'combo' || x[0] === 'cad'));
  await emit({ t: 'viewonly', on: false, forced: false });
  check('view only off: controls back', await js(`document.getElementById('viewBadge').hidden && !document.getElementById('bKeys').disabled && !document.getElementById('bTypeGo').disabled`));

  await js(`document.getElementById('bType').click(); (()=>{const t=document.getElementById('tText'); t.value='Hello\\r\\nWorld'; t.dispatchEvent(new Event('input'))})()`);
  check('type text box counts characters', await js(`document.getElementById('tCount').textContent==='11 / 2000'`));
  await clear(); await js(`document.getElementById('bTypeGo').click()`); c = await calls();
  check('Type it sends the text with plain newlines, and says so', c.length === 1 && c[0][0] === 'typeText' && c[0][1] === 'Hello\nWorld' && await js(`/Typing 11 characters/.test(document.getElementById('toast').textContent)`), c);

  await clear(); await js(`document.getElementById('bShot').click()`); await sleep(400); c = await calls();
  check('screenshot: sends PNG bytes of the canvas to main and confirms the saved name', c.some((x) => x[0] === 'screenshot' && x[1] > 50) && await js(`/Screenshot saved \\(shot.png\\)/.test(document.getElementById('toast').textContent)`), c);
  await js(`window.__shot = { ok: false, canceled: true }; document.getElementById('toast').hidden = true; document.getElementById('bShot').click()`); await sleep(400);
  check('screenshot: cancelling the dialog says nothing', await js(`document.getElementById('toast').hidden`));
  await js(`window.__shot = { ok: false, error: 'Could not save the screenshot.' }; document.getElementById('bShot').click()`); await sleep(400);
  check('screenshot: an error is shown', await js(`/Could not save/.test(document.getElementById('toast').textContent)`));

  await emit({ t: 'rtt', ms: 37 });
  check('round trip shows next to the timer', await js(`!document.getElementById('rtt').hidden && document.getElementById('rtt').textContent==='37 ms'`));
  await js(`document.getElementById('bDet').click()`); await sleep(50);
  const det = await js(`[...document.querySelectorAll('#detList dt')].map((d)=>d.textContent+'='+d.nextSibling.textContent).join(';')`);
  check('details panel: resolution, frame rate, bitrate, round trip, encoding', /Remote screen=800 x 600/.test(det) && /Round trip=37 ms/.test(det) && /Bitrate=/.test(det) && /Encoding=(JPEG|PNG|WebP), quality \d+, \d+% scale, up to \d+ fps/.test(det) && /Frame rate=\d+ fps/.test(det) && /State=Connected/.test(det), det);
  await js(`document.getElementById('bDet').click()`);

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
  check('session ended: summary line with duration, data and the file count', await js(`!document.getElementById('ovSummary').hidden && /^Session lasted \\d\\d:\\d\\d, received 0 B/.test(document.getElementById('ovSummary').textContent)`), await js(`document.getElementById('ovSummary').textContent`));
  check('session ended: round trip cleared', await js(`document.getElementById('rtt').hidden`));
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

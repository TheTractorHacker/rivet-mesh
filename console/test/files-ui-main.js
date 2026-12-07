// Electron-main harness: drives the real file-manager window against the test server. Run via test/files-ui.sh
const { app, ipcMain } = require('electron');
const path = require('path'), fs = require('fs'), crypto = require('crypto');
const dist = path.join(__dirname, '..', 'dist');
const { MeshClient, probeCert } = require(path.join(dist, 'mesh.js'));
const { registerFilesIpc, openFileManager, uploadToDevice } = require(path.join(dist, 'files', 'host.js'));
const SCRATCH = process.env.FILES_TEST_DIR || path.join(require('os').tmpdir(), 'rivet-console-test');
try { fs.mkdirSync(SCRATCH, { recursive: true }); } catch { /* created on demand */ }
let fails = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  -- ' + d : ''}`); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const S = 'https://localhost:4431', p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh');
  registerFilesIpc(ipcMain);
  const rand = crypto.randomBytes(3).toString('hex');
  const rdir = '/tmp/bgui-' + rand, ldir = fs.mkdtempSync(path.join(SCRATCH, 'ui-'));
  fs.mkdirSync(rdir); fs.mkdirSync(path.join(ldir, 'pickme dir')); fs.writeFileSync(path.join(ldir, 'pickme dir', 'inner.txt'), 'inner');
  fs.writeFileSync(path.join(ldir, 'send me.txt'), crypto.randomBytes(300000)); fs.writeFileSync(path.join(ldir, 'drop me.bin'), crypto.randomBytes(100000));
  fs.writeFileSync(path.join(rdir, '<img src=x onerror=window.__pwned=1>.txt'), 'xss');
  fs.writeFileSync(path.join(rdir, 'get me.dat'), crypto.randomBytes(200000));
  const win = openFileManager(c, { id: dev.id, name: dev.name, os: dev.os });
  win.setPosition(20, 20);
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const until = async (code, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await js(code)) return true; await sleep(100); } return false; };
  const shot = async (n) => { fs.writeFileSync(path.join(SCRATCH, n), (await wc.capturePage()).toPNG()); };
  const goto = async (pane, p) => { await js(`(()=>{const i=document.querySelector('#pane-${pane} .pathbar input');i.value=${JSON.stringify(p)};i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))})()`); await sleep(500); };
  const rowsOf = (pane) => js(`[...document.querySelectorAll('#pane-${pane} tbody tr')].map(r=>r.dataset.name)`);
  const clickRow = (pane, name, mods = {}) => js(`(()=>{const r=[...document.querySelectorAll('#pane-${pane} tbody tr')].find(r=>r.dataset.name===${JSON.stringify(name)});r.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:${!!mods.ctrl}}))})()`);
  const btn = (pane, text) => js(`[...document.querySelectorAll('#pane-${pane} .tools button')].find(b=>b.textContent===${JSON.stringify(text)}).click()`);
  const dlg = async (inputText, label) => { await until(`!document.getElementById('modal').hidden`); if (inputText !== null) await js(`document.getElementById('mi').value=${JSON.stringify(inputText)}`); await js(`[...document.querySelectorAll('#mb button')].find(b=>b.textContent===${JSON.stringify(label)}).click()`); await sleep(300); };
  try {
    check('window loaded with remote + local listings', await until(`document.querySelectorAll('#pane-remote tbody tr').length>0 && document.querySelectorAll('#pane-local tbody tr').length>0`));
    check('titles show host and local machine', (await js(`document.getElementById('pane-remote').firstChild.textContent`)) === 'Remote: dev-mesh' && (await js(`document.getElementById('pane-local').firstChild.textContent`)) === 'Local: this machine');
    check('remote root is / with tmp folder', (await rowsOf('remote')).includes('tmp') && (await js(`document.querySelector('#pane-remote .pathbar input').value`)) === '/');
    check('CSP meta present', (await js(`document.querySelector('meta[http-equiv=Content-Security-Policy]').content.includes("default-src 'none'")`)));
    check('no node/require in renderer, api narrow', (await js(`typeof require==='undefined' && typeof process==='undefined' && Object.keys(window.filesApi).length<30`)));
    await goto('remote', rdir); await goto('local', ldir);
    const rr = await rowsOf('remote');
    check('remote pane navigated; XSS-named file listed as plain text', rr.includes('<img src=x onerror=window.__pwned=1>.txt') && (await js(`typeof window.__pwned`)) === 'undefined' && (await js(`document.querySelectorAll('#pane-remote img').length`)) === 0);
    await shot('files-ui-1-initial.png');

    // New folder (remote) via the UI
    await btn('remote', 'New folder'); await dlg('new ünï folder', 'Create');
    check('remote New folder (UI) created on device', fs.existsSync(path.join(rdir, 'new ünï folder')) && (await rowsOf('remote')).includes('new ünï folder'));
    // Rename
    await clickRow('remote', 'new ünï folder'); await btn('remote', 'Rename'); await dlg('renamed folder', 'Rename');
    check('remote Rename (UI)', fs.existsSync(path.join(rdir, 'renamed folder')) && !fs.existsSync(path.join(rdir, 'new ünï folder')));
    // Delete requires confirmation: cancel first, then confirm
    await clickRow('remote', 'renamed folder'); await btn('remote', 'Delete'); await dlg(null, 'Cancel');
    check('Delete cancelled: folder still exists', fs.existsSync(path.join(rdir, 'renamed folder')));
    await btn('remote', 'Delete'); await dlg(null, 'Delete');
    check('Delete confirmed: folder removed on device', !fs.existsSync(path.join(rdir, 'renamed folder')));
    // local pane new folder / rename / delete
    await btn('local', 'New folder'); await dlg('loc new', 'Create');
    check('local New folder (UI)', fs.existsSync(path.join(ldir, 'loc new')));
    await clickRow('local', 'loc new'); await btn('local', 'Delete'); await dlg(null, 'Delete');
    check('local Delete (UI)', !fs.existsSync(path.join(ldir, 'loc new')));

    // Send: local -> remote (button)
    await clickRow('local', 'send me.txt'); await clickRow('local', 'pickme dir', { ctrl: true });
    await js(`document.getElementById('send').click()`);
    check('Send (button): file + folder tree arrive on device', await until(`document.querySelectorAll('.job.done').length>=2`) && fs.readFileSync(path.join(rdir, 'send me.txt')).equals(fs.readFileSync(path.join(ldir, 'send me.txt'))) && fs.readFileSync(path.join(rdir, 'pickme dir', 'inner.txt'), 'utf8') === 'inner');
    check('queue panel shows verified status', (await js(`[...document.querySelectorAll('.job .st')].some(s=>/SHA-384 verified/.test(s.textContent))`)));
    // Send again -> conflict dialog: Keep both
    await sleep(1500); // pane refresh after the previous transfer
    await clickRow('local', 'send me.txt'); await js(`document.getElementById('send').click()`);
    await until(`!document.getElementById('modal').hidden`);
    check('conflict dialog offered', (await js(`document.getElementById('mt').textContent`)) === 'Items already exist');
    await shot('files-ui-2-conflict.png');
    await dlg(null, 'Keep both');
    check('Keep both -> numbered copy', await until(`true`) && await (async () => { for (let i = 0; i < 50; i++) { if (fs.existsSync(path.join(rdir, 'send me (1).txt'))) return true; await sleep(200); } return false; })());

    // Receive: remote -> local
    await sleep(800);
    await clickRow('remote', 'get me.dat'); await js(`document.getElementById('recv').click()`);
    check('Receive (button): file arrives locally, identical', await (async () => { for (let i = 0; i < 50; i++) { if (fs.existsSync(path.join(ldir, 'get me.dat'))) return true; await sleep(200); } return false; })() && fs.readFileSync(path.join(ldir, 'get me.dat')).equals(fs.readFileSync(path.join(rdir, 'get me.dat'))));

    // Drag and drop between panes (internal DnD payload)
    const dnd = (pane, from, names) => js(`(()=>{const paths=${JSON.stringify(names)};const dt=new DataTransfer();dt.setData('application/x-bgfiles',JSON.stringify({pane:'${from}',paths}));const tw=document.querySelector('#pane-${pane} .tw');tw.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));tw.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}))})()`);
    await dnd('remote', 'local', [path.join(ldir, 'drop me.bin')]);
    check('drag local->remote pane uploads', await (async () => { for (let i = 0; i < 50; i++) { if (fs.existsSync(path.join(rdir, 'drop me.bin'))) return true; await sleep(200); } return false; })());
    await sleep(800);
    await dnd('local', 'remote', [path.join(rdir, 'drop me.bin')]); // conflict? local has drop me.bin -> dialog
    await until(`!document.getElementById('modal').hidden`); await dlg(null, 'Overwrite');
    await sleep(1500);
    check('drag remote->local pane (with overwrite prompt) completes', fs.readFileSync(path.join(ldir, 'drop me.bin')).equals(fs.readFileSync(path.join(rdir, 'drop me.bin'))));

    // Real OS drop via DevTools protocol onto the remote pane
    const osf = path.join(ldir, 'os-dropped file.txt'); fs.writeFileSync(osf, 'from the OS');
    try {
      wc.debugger.attach('1.3');
      await js(`window.__drops=[];for (const t of ['dragenter','dragover']) window.addEventListener(t,e=>window.__drops.push([t,e.dataTransfer.effectAllowed,e.dataTransfer.dropEffect,e.defaultPrevented,e.target.className]),false);document.addEventListener('drop',e=>window.__drops.push([e.dataTransfer.types.join(','),e.dataTransfer.files.length,window.filesApi.pathsFor([...e.dataTransfer.files]).join('|')]),true)`);
      const box = await js(`(()=>{const r=document.querySelector('#pane-remote .tw').getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()`);
      wc.focus(); const data = { items: [], files: [osf], dragOperationsMask: 1 };
      await wc.debugger.sendCommand('Input.dispatchDragEvent', { type: 'dragEnter', x: box[0], y: box[1], data });
      await wc.debugger.sendCommand('Input.dispatchDragEvent', { type: 'dragOver', x: box[0], y: box[1], data });
      await wc.debugger.sendCommand('Input.dispatchDragEvent', { type: 'drop', x: box[0], y: box[1], data });
      let ok = false; for (let i = 0; i < 40 && !ok; i++) { ok = fs.existsSync(path.join(rdir, 'os-dropped file.txt')); await sleep(250); }
      check('OS file drop onto remote pane uploads (File -> webUtils path -> main)', ok, JSON.stringify(box) + await js(`(()=>{const e=document.elementFromPoint(${box[0]},${box[1]});return e.tagName+'.'+e.className+' '+innerWidth+'x'+innerHeight+' dpr'+devicePixelRatio})()`) + JSON.stringify(await js('window.__drops')));
      wc.debugger.detach();
    } catch (e) { check('OS file drop (CDP)', false, e.message); }

    // The desktop:drop entry point
    const h = await uploadToDevice(c, dev.id, [path.join(ldir, 'pickme dir')], rdir, 'rename'); const jobs = await h.done;
    check('uploadToDevice (desktop:drop entry) recurses, keeps both', jobs.every((j) => j.state === 'done') && !fs.existsSync(path.join(rdir, 'pickme dir (1)')) && fs.existsSync(path.join(rdir, 'pickme dir', 'inner (1).txt')), jobs.map((j) => j.state + ':' + j.dst).join(' '));
    await sleep(900);
    check('queue panel lists jobs from uploadToDevice too', (await js(`document.querySelectorAll('.job').length`)) >= 6);
    await shot('files-ui-3-final.png');
    // Cancel button on a running job
    fs.writeFileSync(path.join(ldir, 'cancel big.bin'), crypto.randomBytes(150 * 1024 * 1024));
    await btn('local', 'Refresh'); await sleep(500);
    await clickRow('local', 'cancel big.bin'); await js(`document.getElementById('send').click()`);
    await until(`[...document.querySelectorAll('.job.running')].length>0`);
    await sleep(600);
    await js(`[...document.querySelectorAll('.job.running button')][0].click()`);
    check('Cancel button on running job -> cancelled', await until(`[...document.querySelectorAll('.job.cancelled')].length>0`));
    await sleep(500);
    check('cancelled upload left no partial file on device', !fs.existsSync(path.join(rdir, 'cancel big.bin')));
    await shot('files-ui-4-cancel.png');
  } catch (e) { check('unexpected exception', false, e.stack); }
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  try { fs.rmSync(rdir, { recursive: true, force: true }); fs.rmSync(ldir, { recursive: true, force: true }); } catch {}
  app.exit(fails ? 1 : 0);
});

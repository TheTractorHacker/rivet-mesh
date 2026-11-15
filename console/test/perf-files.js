// File manager with a big local folder: main-process listing time, time until the table is painted, cost of a click (selection) and of keeping the UI responsive.
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/perf-files.js --no-sandbox --disable-gpu       (needs the test Mesh + agent 'dev-mesh'; ENTRIES=20000)
const { app, ipcMain } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os');
const dist = path.join(__dirname, '..', 'dist');
const { MeshClient, probeCert } = require(path.join(dist, 'mesh.js'));
const { registerFilesIpc, openFileManager } = require(path.join(dist, 'files', 'host.js'));
const { listLocal } = require(path.join(dist, 'files', 'localfs.js'));
const P = require('./perf-common');
const N = +process.env.ENTRIES || 20000, RUNS = +process.env.RUNS || 5;
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgc-big-'));
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(dir, `file-${String(i).padStart(6, '0')}.txt`), '');
  for (let i = 0; i < 200; i++) fs.mkdirSync(path.join(dir, `dir-${i}`));
  const S = 'https://localhost:4431', pr = await probeCert(S);
  const c = new MeshClient(S, pr.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh');
  registerFilesIpc(ipcMain);
  // 1. main-process listing (readdir + lstat of every entry), event-loop lag while it runs
  const t1 = []; const lag = []; let last = Date.now(); const lt = setInterval(() => { const n = Date.now(); lag.push(n - last - 10); last = n; }, 10);
  for (let i = 0; i < RUNS; i++) { const t = Date.now(); const r = await listLocal(dir); t1.push(Date.now() - t); if (r.entries.length !== N + 200) throw new Error('bad listing'); }
  clearInterval(lt);
  const win = openFileManager(c, { id: dev.id, name: dev.name, os: dev.os }); win.setPosition(20, 20);
  const wc = win.webContents; wc.on('render-process-gone', (_e, d) => console.log('RENDERER GONE', d.reason)); const js = (code) => wc.executeJavaScript(code);
  const until = async (code, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await js(code)) return true; } catch { /* page still loading */ } await P.sleep(20); } return false; };
  await until(`document.querySelectorAll('#pane-local tbody tr').length>0`); await P.sleep(1500);
  console.log('window ready');
  const paint = [], click = [], rowsAfter = [], longTask = [];
  await js(`window.__lt=[];new PerformanceObserver(l=>{for(const e of l.getEntries())window.__lt.push(e.duration)}).observe({entryTypes:['longtask']});0`);
  for (let i = 0; i < RUNS; i++) {
    // navigate: set the path bar, press Enter, wait until the whole folder is in the table, then until the next frame has painted
    await js(`(()=>{const i=document.querySelector('#pane-local .pathbar input');i.value='/';i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))})()`);
    await until(`document.querySelector('#pane-local .pathbar input').value==='/'`); await P.sleep(300);
    await js('window.__lt.length=0;0');
    const t = Date.now();
    await js(`(()=>{const i=document.querySelector('#pane-local .pathbar input');i.value=${JSON.stringify(dir)};i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))})()`);
    await until(`!!document.querySelector('#pane-local tbody tr[data-name="dir-0"]')`); // first folder row is in the table
    await js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(0))))`);
    paint.push(Date.now() - t);
    await P.sleep(1500);
    rowsAfter.push(await js(`document.querySelectorAll('#pane-local tbody tr').length`));
    longTask.push(Math.max(0, ...(await js('window.__lt'))));
    // a click on a row in the middle of the folder: time to the next painted frame
    const tc = await js(`(async()=>{const rs=document.querySelectorAll('#pane-local tbody tr');const r=rs[Math.min(rs.length-1,150)];const t=performance.now();r.dispatchEvent(new MouseEvent('click',{bubbles:true}));await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(0))));return performance.now()-t})()`);
    click.push(tc);
  }
  // remote pane: the test agent runs on this machine, so the same folder exists remotely (agent -> relay -> console over the tunnel)
  const rem = [];
  for (let i = 0; i < Math.min(RUNS, 3); i++) {
    await js(`(()=>{const i=document.querySelector('#pane-remote .pathbar input');i.value='/';i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))})()`); await P.sleep(1500);
    const t = Date.now();
    await js(`(()=>{const i=document.querySelector('#pane-remote .pathbar input');i.value=${JSON.stringify(dir)};i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))})()`);
    if (!(await until(`!!document.querySelector('#pane-remote tbody tr[data-name="dir-0"]')`))) { rem.push(60000); continue; }
    await js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(0))))`); rem.push(Date.now() - t);
  }
  console.log(`entries=${N + 200}`);
  console.log('remote listing -> first rows ', P.fmt(rem, ' ms'));
  console.log('listLocal in main            ', P.fmt(t1, ' ms')); console.log('main loop lag during listing ', `max ${Math.max(...lag)} ms`);
  console.log('first rows painted           ', P.fmt(paint, ' ms'));
  console.log('rows in DOM after load       ', P.fmt(rowsAfter));
  console.log('longest renderer long-task   ', P.fmt(longTask, ' ms'));
  console.log('click -> next frame          ', P.fmt(click, ' ms'));
  P.assert('big folder: first rows within 10 s', P.median(paint) < 10000, P.median(paint).toFixed(0) + ' ms');
  P.assert('big folder: a click answers within 500 ms', P.median(click) < 500, P.median(click).toFixed(0) + ' ms');
  fs.rmSync(dir, { recursive: true, force: true }); c.close(); P.done((n) => app.exit(n));
}).catch((e) => { console.log('FAIL', e); app.exit(1); });

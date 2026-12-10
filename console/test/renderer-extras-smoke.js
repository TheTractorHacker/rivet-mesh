// Renderer smoke tests (real Electron, fake preload APIs) for the terminal toolbar/font size, the chat unread title and jump button,
// and the file manager Ctrl+A / Esc selection keys.
//   env -u ELECTRON_RUN_AS_NODE xvfb-run -a npx electron test/renderer-extras-smoke.js --no-sandbox --disable-gpu
const { app, BrowserWindow } = require('electron'); const path = require('path'); const fs = require('fs'); const os = require('os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-extras-ud-'))); // fresh localStorage every run
let fails = 0; const check = (n, ok, x) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (x !== undefined && !ok ? '  [' + JSON.stringify(x) + ']' : '')); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pre = (name, body) => { const f = path.join(os.tmpdir(), `rivet-extras-${name}-${process.pid}.js`); fs.writeFileSync(f, body); return f; };
const entries = (n) => Array.from({ length: n }, (_, i) => ({ name: 'f' + i, type: i === 0 ? 'dir' : 'file', size: 10, mtime: 0, mode: '-', owner: '-' }));
const files = {
  term: pre('term', `window.__calls=[]; const rec=(n)=>(...a)=>{window.__calls.push([n,...a])};
    window.term={info:async()=>({title:'PC - Terminal'}),open:async()=>({ok:true}),input:rec('input'),resize:rec('resize'),close:rec('close'),ack:rec('ack'),clipWrite:rec('clipWrite'),clipRead:async()=>{window.__calls.push(['clipRead']);return 'pasted'},
    onData:()=>{},onStatus:()=>{},onEnded:()=>{}};`),
  chat: pre('chat', `window.__cb={}; window.chat={info:async()=>({name:'PC',title:'PC - Chat'}),history:async()=>({state:'connected',messages:[]}),open:async()=>({ok:true}),send(){},typing(){},askAgain(){},copy:async()=>true,
    onState:(f)=>{window.__cb.state=f},onMessage:(f)=>{window.__cb.msg=f},onTyping:()=>{},onEnded:()=>{}};`),
  files: pre('files', `const E=${JSON.stringify(entries(5))}; const ls=async(p)=>({ok:true,path:'/h',parent:null,sep:'/',entries:E});
    window.filesApi={init:async()=>({ok:true,host:'H',platform:'linux',sep:'/',localHome:'/h',remoteWindows:false,jobs:[]}),localLs:ls,remoteLs:ls,localHome:async()=>({ok:true,path:'/h'}),
    localMkdir:ls,localRename:ls,localDelete:ls,remoteMkdir:ls,remoteRename:ls,remoteDelete:ls,send:async()=>({ok:true}),receive:async()=>({ok:true}),queueList:async()=>[],cancel(){},retry(){},clearFinished(){},close(){},pathsFor:()=>[],onUpdate(){},onCleared(){}};`),
};
app.on('window-all-closed', () => {});
const open = async (kind, page, preload) => {
  const win = new BrowserWindow({ width: 1000, height: 640, show: true, webPreferences: { preload, contextIsolation: false, sandbox: false, nodeIntegration: false } });
  const errs = []; win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 3) errs.push(e.message); }); win.webContents.on('preload-error', (_e, p, er) => errs.push(String(er)));
  await win.loadFile(path.join(__dirname, '..', 'renderer', kind, page)); await sleep(400);
  return { win, errs, js: (s) => win.webContents.executeJavaScript(s) };
};
app.whenReady().then(async () => {
  // ---- terminal ----
  { const { win, errs, js } = await open('terminal', 'terminal.html', files.term); const calls = () => js('JSON.stringify(window.__calls)').then(JSON.parse);
    const keydown = (o) => js(`(()=>{const t=document.querySelector('.xterm-helper-textarea');t.focus();t.dispatchEvent(new KeyboardEvent('keydown',${JSON.stringify({ bubbles: true, cancelable: true, ...o })}))})()`);
    check('terminal: toolbar and default font size 14 shown', await js(`!!document.getElementById('bClear') && document.getElementById('fs').textContent==='14'`));
    await js(`document.getElementById('bBig').click()`); check('A+ makes the text bigger and remembers it', await js(`document.getElementById('fs').textContent==='15' && localStorage.getItem('rivet.term.font')==='15'`));
    await js(`document.getElementById('bSmall').click(); document.getElementById('bSmall').click()`); check('A- makes it smaller', await js(`document.getElementById('fs').textContent==='13'`));
    await keydown({ key: '+', code: 'Equal', ctrlKey: true }); check('Ctrl+Plus grows the font and is not typed into the session', await js(`document.getElementById('fs').textContent==='14'`) && !(await calls()).some((c) => c[0] === 'input'), await calls());
    await keydown({ key: '0', code: 'Digit0', ctrlKey: true }); await keydown({ key: '-', code: 'Minus', ctrlKey: true });
    check('Ctrl+0 resets, Ctrl+Minus shrinks', await js(`document.getElementById('fs').textContent==='13'`));
    for (let i = 0; i < 10; i++) await js(`document.getElementById('bSmall').click()`); check('font size stops at the minimum', await js(`document.getElementById('fs').textContent==='8'`));
    await js(`window.__calls.length=0; document.getElementById('bPaste').click()`); await sleep(100); let c = await calls();
    check('Paste button reads the local clipboard and types it into the session', c.some((x) => x[0] === 'clipRead') && c.some((x) => x[0] === 'input' && x[1] === 'pasted'), c);
    await js(`window.__calls.length=0; document.getElementById('bClear').click(); document.getElementById('bAll').click()`); c = await calls();
    check('Clear and Select all stay local: nothing is sent to the device', !c.some((x) => x[0] === 'input'), c);
    check('terminal: no script errors', errs.length === 0, errs); win.destroy(); }
  // ---- chat ----
  { const { win, errs, js } = await open('chat', 'chat.html', files.chat);
    await js(`document.hasFocus=()=>false; window.__cb.msg({seq:1,from:'user',text:'hello',ts:Date.now()})`);
    check('chat: unread count in the window title while in the background', await js(`document.title==='(1) PC - Chat'`), await js('document.title'));
    await js(`window.__cb.msg({seq:2,from:'user',text:'again',ts:Date.now()})`); check('chat: count grows', await js(`document.title==='(2) PC - Chat'`));
    await js(`window.dispatchEvent(new Event('focus'))`); check('chat: focusing clears it', await js(`document.title==='PC - Chat'`));
    await js(`for(let i=0;i<60;i++) window.__cb.msg({seq:10+i,from:'tech',text:'line '+i,ts:Date.now()}); document.getElementById('list').scrollTop=0`); await sleep(100);
    await js(`window.__cb.msg({seq:99,from:'user',text:'new one',ts:Date.now()})`);
    check('chat: a message that arrives while scrolled up shows the jump button, list not yanked', await js(`!document.getElementById('jump').hidden && document.getElementById('list').scrollTop===0`));
    await js(`document.getElementById('jump').click()`); check('chat: jump goes to the bottom and hides the button', await js(`document.getElementById('jump').hidden && document.getElementById('list').scrollTop>0`));
    check('chat: no script errors', errs.length === 0, errs); win.destroy(); }
  // ---- files ----
  { const { win, errs, js } = await open('files', 'files.html', files.files);
    const key = (o) => js(`document.dispatchEvent(new KeyboardEvent('keydown',${JSON.stringify({ bubbles: true, cancelable: true, ...o })}))`);
    const sel = () => js(`document.querySelectorAll('#pane-local tbody tr.sel').length`);
    check('files: panes loaded', await js(`document.querySelectorAll('#pane-local tbody tr').length===5`));
    await key({ key: 'a', ctrlKey: true }); check('files: Ctrl+A selects everything in the active pane and enables Send', (await sel()) === 5 && await js(`!document.getElementById('send').disabled`), await sel());
    await key({ key: 'Escape' }); check('files: Esc clears the selection', (await sel()) === 0 && await js(`document.getElementById('send').disabled`));
    check('files: no script errors', errs.length === 0, errs); win.destroy(); }
  for (const f of Object.values(files)) fs.rmSync(f, { force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); app.exit(fails ? 1 : 0);
}).catch((e) => { console.log('FAIL exception', e); app.exit(1); });

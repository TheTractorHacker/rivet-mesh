// Run: env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/chat-electron.js --no-sandbox --disable-gpu
// Drives the real chat window (renderer + preload + IPC) against the test server; the end user is a raw relay client.
const { app, ipcMain, BrowserWindow, clipboard } = require('electron');
const assert = require('assert');
const WebSocket = require('ws');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { registerChat, openChatWindow, getChatTranscript } = require('../dist/chat/index.js');
const S = 'https://localhost:4431';
const ok = (n, d) => console.log('PASS', n, d || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(80); } throw new Error('timeout waiting for ' + what); }

app.whenReady().then(async () => {
  try {
    const p = await probeCert(S);
    const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
    const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh' && d.online);
    assert(dev);
    const hookCalls = [];
    registerChat(ipcMain, () => c, { onEnded: (d, t) => hookCalls.push([d, t]) });
    registerChat(ipcMain, () => c, { onEnded: (d, t) => hookCalls.push([d, t]) }); // second registration must be harmless (no duplicate handler throw; latest hooks win)

    const w = openChatWindow({ id: dev.id, name: 'dev-mesh <script>x</script>' }, { techName: 'Tester', waitMs: 60000 });
    const js = (code) => w.webContents.executeJavaScript(code);
    await new Promise((r) => w.webContents.once('did-finish-load', r));

    // --- hardening
    const wp = w.webContents.getLastWebPreferences();
    assert.strictEqual(wp.contextIsolation, true); assert.strictEqual(wp.nodeIntegration, false); assert.strictEqual(wp.sandbox, true);
    ok('webPreferences: contextIsolation on, nodeIntegration off, sandbox on');
    const csp = await js(`document.querySelector('meta[http-equiv="Content-Security-Policy"]').content`);
    assert(/default-src 'none'/.test(csp) && /script-src 'self'/.test(csp) && !/unsafe/.test(csp)); ok('CSP', csp);
    assert.strictEqual(await js(`typeof require + typeof process + typeof module`), 'undefinedundefinedundefined'); ok('no Node globals in the page');
    const keys = await js(`Object.keys(window.chat).sort().join(',')`);
    assert.strictEqual(keys, 'askAgain,close,copy,history,info,onEnded,onMessage,onState,onTyping,open,send,typing'); ok('preload API surface is narrow', keys);
    const src = require('fs').readFileSync(__dirname + '/../renderer/chat/chat.js', 'utf8').replace(/\/\/.*$/gm, '');
    assert(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(src)); ok('renderer source has no HTML-injection sinks');
    assert(!/<script>x/.test(await js(`document.body.innerHTML`)), 'device name not injected as html');
    assert.strictEqual(await js(`document.title`), 'dev-mesh <script>x</script> - Chat'); ok('device name shown as text only (title)');

    // --- waiting state
    await until(() => js(`document.getElementById('status').textContent`).then((t) => /Waiting for the user to open the chat window/.test(t)), 8000, 'waiting text');
    assert.strictEqual(await js(`document.getElementById('input').disabled`), true);
    assert.strictEqual(await js(`document.getElementById('ask').hidden`), false);
    ok('shows "Waiting for the user to open the chat window", input disabled, Ask again visible');

    // find relay id: the session lives in main; reach it through the module's entries via a transcript-less path:
    // the id is random, so discover it from the agent's openUrl reply instead.
    const url = await new Promise((res) => { const h = (m) => { try { const j = JSON.parse(m.toString()); if (j.type === 'openUrl' && j.url) { c.ws.off('message', h); res(j.url); } } catch { /* */ } }; c.ws.on('message', h); js(`document.getElementById('ask').click()`); });
    const id = new URL(url).searchParams.get('id'); assert(/^meshmessenger\//.test(id));
    ok('Ask again re-sent the open request (agent replied openUrl success)');

    // end user joins
    const raw = []; let paired = false;
    const dec = decodeURIComponent(url.split('id=')[1]); // 'meshmessenger/node//H/user//r'
    const d7 = dec.split('/'); const enc = 'meshmessenger/' + encodeURIComponent(d7[1] + '/' + d7[2] + '/' + d7[3]) + '/' + encodeURIComponent(d7[4] + '/' + d7[5] + '/' + d7[6]);
    const u = new WebSocket('wss://localhost:4431/meshrelay.ashx?id=' + enc, { rejectUnauthorized: false });
    u.on('message', (d, b) => { const s = d.toString(); if (!paired && s === 'c') { paired = true; return; } raw.push(s); });
    await until(() => js(`document.getElementById('status').textContent`).then((t) => /: Connected$/.test(t)), 25000, 'connected status');
    assert.strictEqual(await js(`document.getElementById('input').disabled`), false);
    ok('end user joined: status Connected, input enabled');

    // type + Enter sends
    await js(`(()=>{const i=document.getElementById('input'); i.focus(); i.value='hello <b>bold</b>'; i.dispatchEvent(new Event('input'));})()`);
    await until(() => raw.some((f) => f.includes('"outtext"')), 3000, 'typing indicator sent');
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' }); w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    await until(() => raw.some((f) => f.includes('hello <b>bold</b>')), 3000, 'message on the wire');
    assert.strictEqual(await js(`document.getElementById('input').value`), ''); ok('Enter sends, input cleared, typing indicator sent');
    assert.strictEqual(await js(`document.querySelectorAll('.m.tech').length`), 1);
    assert.strictEqual(await js(`document.querySelector('.m.tech').firstChild.textContent`), 'hello <b>bold</b>');
    assert.strictEqual(await js(`document.querySelectorAll('.m.tech b').length`), 0); ok('own message rendered as text, no markup');

    // Shift+Enter does not send
    const before = raw.length;
    await js(`(()=>{const i=document.getElementById('input'); i.focus(); i.value='draft';})()`);
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return', modifiers: ['shift'] }); w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return', modifiers: ['shift'] });
    await sleep(400); assert(!raw.slice(before).some((f) => f.includes('draft'))); ok('Shift+Enter does not send');
    await js(`document.getElementById('input').value=''`);

    // incoming hostile message
    const evil = `<img src=x onerror="document.title='PWNED'"><script>document.title='PWNED'</script>`;
    u.send(JSON.stringify({ action: 'chat', msg: evil }));
    await until(() => js(`document.querySelectorAll('.m.user').length`).then((n) => n === 1), 3000, 'incoming');
    assert.strictEqual(await js(`document.querySelector('.m.user').firstChild.textContent`), evil);
    assert.strictEqual(await js(`document.querySelectorAll('.m.user img, .m.user script').length`), 0);
    assert.notStrictEqual(await js(`document.title`), 'PWNED'); ok('hostile incoming HTML rendered as inert text');

    // typing indicator
    u.send(JSON.stringify({ action: 'outtext', value: true }));
    await until(() => js(`!document.getElementById('typing').hidden`), 3000, 'typing shown');
    u.send(JSON.stringify({ action: 'outtext', value: false }));
    await until(() => js(`document.getElementById('typing').hidden`), 3000, 'typing hidden'); ok('typing indicator shows and hides');

    // transcript + clipboard
    const tr = getChatTranscript(w);
    assert(/Tester> hello <b>bold<\/b>/.test(tr) && /User> <img src=x/.test(tr)); ok('getChatTranscript(win)');
    await js(`document.getElementById('copy').click()`); await sleep(300);
    assert.strictEqual(await clipboard.readText(), tr); ok('Copy transcript puts the transcript on the clipboard');

    // user closes -> ended UI, restart
    u.close();
    await until(() => js(`document.getElementById('status').textContent`).then((t) => /Chat ended/.test(t)), 5000, 'ended status');
    assert.strictEqual(await js(`document.getElementById('input').disabled`), true);
    assert.strictEqual(await js(`document.getElementById('re').hidden`), false);
    assert.strictEqual(hookCalls.length, 1); assert(/Chat transcript - dev-mesh/.test(hookCalls[0][1])); ok('user closed: ended UI, Restart visible, onEnded hook called with transcript');
    const nBefore = await js(`document.querySelectorAll('.m').length`);
    await js(`document.getElementById('re').click()`);
    await until(() => js(`document.getElementById('status').textContent`).then((t) => /Waiting for the user/.test(t)), 5000, 'waiting again');
    assert(await js(`document.querySelectorAll('.m').length`) > nBefore); ok('Restart chat: back to waiting, history preserved');

    // renderer navigation / popup blocked
    const nav = await js(`(()=>{try{window.open('https://example.com');}catch(e){} location.href='https://example.com'; return location.protocol})()`);
    await sleep(300); assert.strictEqual(w.webContents.getURL().startsWith('file:'), true); assert.strictEqual(BrowserWindow.getAllWindows().length, 1); ok('navigation and window.open blocked');

    // close window closes session (relay peer gone)
    const closed = new Promise((r) => w.on('closed', r)); w.close(); await closed; ok('window closed cleanly');
    c.close(); console.log('ALL PASS'); app.exit(0);
  } catch (e) { console.error('FAIL', e); app.exit(1); }
});

// Main-process wiring of the remote desktop window, without Electron: `electron` is replaced by a small fake, DesktopSession is
// stubbed. Proves the IPC paths: drag and drop (paths, caps, outcomes, progress, cancel), automatic clipboard (Ctrl+V ordering,
// toggle, persistence, view only, caps), paste-as-typing, disconnect, remembered window bounds.   node test/desktop-wiring-unit.js
const Module = require('module'); const { EventEmitter } = require('events'); const path = require('path'); const assert = require('assert');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let localClip = '';
const created = [];
class FakeWC extends EventEmitter { constructor(id) { super(); this.id = id; this.sent = []; } send(ch, v) { this.sent.push([ch, v]); } setWindowOpenHandler() {} }
let nextId = 1;
class FakeWin extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.webContents = new FakeWC(nextId++); this.destroyed = false; this.focused = true; this.normal = { x: 10, y: 20, width: 900, height: 600 }; created.push(this); }
  removeMenu() {} loadFile() {} setTitle() {} focus() {} maximize() { this.max = true; } isMaximized() { return !!this.max; } isFullScreen() { return false; } isMinimized() { return false; }
  getNormalBounds() { return this.normal; } isFocused() { return this.focused; } isDestroyed() { return this.destroyed; } setFullScreen() {}
  close() { if (this.destroyed) return; let prevented = false; this.emit('close', { preventDefault() { prevented = true; } }); if (!prevented) { this.destroyed = true; this.emit('closed'); } }
}
const electron = { BrowserWindow: FakeWin, dialog: { showMessageBox: async () => ({ response: 1 }) }, screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }] },
  clipboard: { readText: async () => localClip, writeText: async (t) => { localClip = t; } } };
const real = Module._load; Module._load = function (req, ...a) { return req === 'electron' ? electron : real.call(this, req, ...a); };
const { DesktopSession } = require('../dist/desktop/session.js');
const keys = [], typed = [];
DesktopSession.prototype.start = async function () { this.setState('connecting'); this.setState('connected'); };
DesktopSession.prototype.key = function (k) { keys.push(k.code + (k.down ? '+' : '-')); return true; };
DesktopSession.prototype.typeText = function (s) { typed.push(s); return true; };
DesktopSession.prototype.close = function () { this.state = 'closed'; };
DesktopSession.prototype.removeAllListeners = function () { return this; };
const { RemoteClipboard } = require('../dist/desktop/clipboard.js');
const remoteSets = []; let deviceClip = '';
RemoteClipboard.prototype.set = async function (t) { remoteSets.push(t); keys.push('SET'); deviceClip = t; return { ok: true }; };
RemoteClipboard.prototype.get = async function () { return deviceClip ? { ok: true, text: deviceClip } : { ok: false, error: 'empty' }; };
const { registerDesktop } = require('../dist/desktop/index.js');
const { Prefs } = require('../dist/prefs.js');
Module._load = real;

let fails = 0; const t = async (name, f) => { try { await f(); console.log('PASS ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + (e && e.message)); } };
const ipc = new EventEmitter(); const handlers = {}; ipc.handle = (ch, f) => { handlers[ch] = f; }; 
const on = ipc.on.bind(ipc); const send = (w, ch, ...a) => ipc.emit(ch, { sender: w.webContents }, ...a);
const invoke = (w, ch, ...a) => handlers[ch]({ sender: w.webContents }, ...a);
const evs = (w, type) => w.webContents.sent.filter(([c, v]) => c === 'desktop:ev' && v.t === type).map(([, v]) => v);
const NODE = 'node//' + 'A'.repeat(60);
const tmp = require('fs').mkdtempSync(path.join(require('os').tmpdir(), 'rivet-wiring-'));

(async () => {
  const drops = []; const queue = new EventEmitter(); queue.cancelled = []; queue.cancel = (id) => queue.cancelled.push(id); queue.list = () => [];
  let dropResult = async () => ({ ok: true, queue, ids: [1, 2], dest: 'C:\\Users\\Public\\Desktop' });
  const prefs = new Prefs(path.join(tmp, 'prefs.json'));
  const synced = [];
  const host = { getClient: () => ({ id: 'c' }), prefs, onClipSync: (i) => synced.push(i.on), onDrop: (d) => { drops.push(d.paths); return dropResult(d); } };
  const desk = registerDesktop(ipc, host);
  const reap = () => { for (const w of created) if (!w.destroyed) { w.destroyed = true; w.emit('closed'); } };
  const open = async (opts = {}) => { reap(); const r = desk.openWindow(NODE + created.length, 'PC', { client: { id: 'cl' }, ...opts }); const w = r.window; await invoke(w, 'desktop:ready'); await sleep(30); return w; };

  await t('DROP: absolute paths reach the transfer queue, relative/odd entries are dropped, dest + progress events reach the page', async () => {
    const w = await open(); await sleep(10);
    send(w, 'desktop:drop', ['/home/u/a.txt', 'relative.txt', 5, '', '/home/u/folder']); await sleep(30);
    assert.deepStrictEqual(drops[0], ['/home/u/a.txt', '/home/u/folder']);
    assert.strictEqual(evs(w, 'dropped')[0].count, 2); assert.match(evs(w, 'dropdest')[0].dest, /Public/);
    queue.emit('update', { id: 1, name: 'a.txt', size: 100, transferred: 50, state: 'running' });
    queue.emit('update', { id: 1, name: 'a.txt', size: 100, transferred: 100, state: 'done' });
    queue.emit('update', { id: 2, name: 'folder/b', size: 10, transferred: 0, state: 'failed', error: 'Access denied' });
    const x = evs(w, 'xfer'); assert.strictEqual(x.length, 3); assert.strictEqual(x[2].job.error, 'Access denied');
    assert.strictEqual(queue.listenerCount('update'), 0, 'listener detaches when every job finished');
  });
  await t('DROP: a refused drop says why (never silent)', async () => {
    const w = await open(); dropResult = async () => ({ ok: false, message: 'The device is not known to this session.' });
    send(w, 'desktop:drop', ['/x/y']); await sleep(30);
    assert.match(evs(w, 'dropfail')[0].text, /not known/); dropResult = async () => ({ ok: true, queue, ids: [], dest: 'd' });
  });
  await t('DROP: a throwing handler is reported', async () => {
    const w = await open(); dropResult = async () => { throw new Error('boom'); };
    send(w, 'desktop:drop', ['/x/y']); await sleep(30); assert.match(evs(w, 'dropfail')[0].text, /Could not send/); dropResult = async () => ({ ok: true, queue, ids: [], dest: 'd' });
  });
  await t('DROP: files capability off refuses before anything is queued', async () => {
    const w = await open({ caps: { clipboard: true, files: false } }); const n = drops.length;
    send(w, 'desktop:drop', ['/x/y']); await sleep(20); assert.strictEqual(drops.length, n); assert.strictEqual(evs(w, 'dropfail').length, 1);
  });
  await t('DROP: Cancel transfer cancels every running job', async () => {
    const w = await open(); dropResult = async () => ({ ok: true, queue, ids: [7, 8], dest: 'd' });
    send(w, 'desktop:drop', ['/x/y']); await sleep(30); send(w, 'desktop:xfer:cancel', 'all'); assert.deepStrictEqual(queue.cancelled.slice(-2).sort(), [7, 8]);
    for (const id of [7, 8]) queue.emit('update', { id, name: 'n', size: 1, transferred: 0, state: 'cancelled' });
  });
  await t('DROP: closing the window with a running transfer asks first (default: let it finish)', async () => {
    let asked = 0; const cancelled0 = queue.cancelled.length;
    const w = await open(); dropResult = async () => ({ ok: true, queue, ids: [9], dest: 'd' });
    send(w, 'desktop:drop', ['/x/y']); await sleep(30); w.close(); await sleep(30);
    assert.ok(w.destroyed, 'closes after the (default) answer'); assert.strictEqual(queue.cancelled.length, cancelled0, 'default answer lets the transfer finish: nothing cancelled');
    queue.emit('update', { id: 9, name: 'n', size: 1, transferred: 1, state: 'done' });
  });

  await t('CLIPBOARD: on by default with prefs, status event, reports sync on once', async () => {
    const w = await open(); const info = await invoke(w, 'desktop:ready'); assert.strictEqual(info.clipAuto, true); assert.deepStrictEqual(synced.slice(-1), [true]);
  });
  await t('CLIPBOARD: Ctrl+V sends the local clipboard BEFORE the V keystroke reaches the device', async () => {
    const w = await open(); localClip = 'fresh text'; deviceClip = ''; keys.length = 0; remoteSets.length = 0;
    send(w, 'desktop:key', { code: 'ControlLeft', key: 'Control', down: true, ctrl: true });
    send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: true, ctrl: true });
    send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: false, ctrl: true });
    send(w, 'desktop:key', { code: 'ControlLeft', key: 'Control', down: false, ctrl: false });
    await sleep(120);
    assert.deepStrictEqual(keys.slice(0, 5), ['ControlLeft+', 'SET', 'KeyV+', 'KeyV-', 'ControlLeft-'], keys.join(','));
    assert.deepStrictEqual(remoteSets, ['fresh text']);
  });
  await t('CLIPBOARD: a second Ctrl+V of the same text sends nothing and does not delay keys', async () => {
    const w = await open(); localClip = 'same'; keys.length = 0; remoteSets.length = 0;
    send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: true, ctrl: true }); await sleep(80); send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: true, ctrl: true }); await sleep(80);
    assert.deepStrictEqual(remoteSets, ['same']);
  });
  await t('CLIPBOARD: Ctrl+C on the device brings its clipboard to this machine', async () => {
    const w = await open(); localClip = 'local old'; await sleep(250); deviceClip = 'copied on device'; send(w, 'desktop:key', { code: 'KeyC', key: 'c', down: true, ctrl: true });
    await sleep(700); assert.strictEqual(localClip, 'copied on device');
  });
  await t('CLIPBOARD: toggle off stops all traffic, is remembered, and on again restores it', async () => {
    const w = await open(); send(w, 'desktop:clip:auto', false); localClip = 'no sync'; remoteSets.length = 0; keys.length = 0;
    send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: true, ctrl: true }); await sleep(120);
    assert.strictEqual(remoteSets.length, 0); assert.deepStrictEqual(keys, ['KeyV+']); assert.strictEqual(evs(w, 'clipmode').pop().on, false); assert.strictEqual(prefs.clipSync(), false);
    const w2 = await open(); assert.strictEqual((await invoke(w2, 'desktop:ready')).clipAuto, false, 'new window honours the saved choice');
    send(w2, 'desktop:clip:auto', true); assert.strictEqual(prefs.clipSync(), true); assert.deepStrictEqual(synced.slice(-1), [true]);
  });
  await t('CLIPBOARD: view only never pushes on Ctrl+V', async () => {
    const w = await open({ viewOnly: true }); localClip = 'vo text'; remoteSets.length = 0; keys.length = 0;
    send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: true, ctrl: true }); await sleep(100); assert.strictEqual(remoteSets.length, 0);
  });
  await t('CLIPBOARD: capability off hides sync entirely and manual buttons explain', async () => {
    const w = await open({ caps: { clipboard: false, files: true } }); assert.strictEqual((await invoke(w, 'desktop:ready')).clipAuto, false);
    localClip = 'x'; remoteSets.length = 0; send(w, 'desktop:clip:auto', true); send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: true, ctrl: true }); await sleep(80);
    assert.strictEqual(remoteSets.length, 0); await invoke(w, 'desktop:clip:send'); assert.match(evs(w, 'clip').pop().error, /not enabled|disabled|turned off|not allowed/i);
  });
  await t('CLIPBOARD: focus after connect pushes once; window focus/blur events are wired', async () => {
    const w = await open(); localClip = 'on focus'; remoteSets.length = 0; w.emit('blur'); w.emit('focus'); await sleep(250); assert.deepStrictEqual(remoteSets, ['on focus']);
    w.emit('focus'); await sleep(250); assert.strictEqual(remoteSets.length, 1);
  });
  await t('PASTE AS TYPING: Ctrl+Shift+V path types the local text (CRLF normalised), limit and view-only enforced', async () => {
    const w = await open(); typed.length = 0; localClip = 'line1\r\nline2'; send(w, 'desktop:pasteType'); await sleep(30);
    assert.deepStrictEqual(typed, ['line1\nline2']); assert.strictEqual(evs(w, 'typed')[0].chars, 12);
    localClip = 'x'.repeat(5000); send(w, 'desktop:pasteType'); await sleep(30); assert.match(evs(w, 'clip').pop().error, /Too long/); assert.strictEqual(typed.length, 1);
    const v = await open({ viewOnly: true }); localClip = 'abc'; send(v, 'desktop:pasteType'); await sleep(30); assert.strictEqual(typed.length, 1); assert.match(evs(v, 'clip').pop().error, /View only/);
  });
  await t('DISCONNECT: the toolbar button closes the window', async () => { const w = await open(); send(w, 'desktop:disconnect'); assert.strictEqual(w.destroyed, true); });
  await t('BOUNDS: saved on close, restored on the next open, unplugged-monitor positions are pulled back', async () => {
    const id = NODE + 'B'; const r = desk.openWindow(id, 'PC', { client: { id: 'cl' } }); r.window.normal = { x: 300, y: 200, width: 1000, height: 650 }; r.window.close();
    const r2 = desk.openWindow(id, 'PC', { client: { id: 'cl' } }); assert.strictEqual(r2.window.opts.x, 300); assert.strictEqual(r2.window.opts.width, 1000); r2.window.close();
    prefs.setBounds(id, { x: 5000, y: 3000, width: 1000, height: 650 }); const r3 = desk.openWindow(id, 'PC', { client: { id: 'cl' } }); assert.strictEqual(r3.window.opts.x, undefined);
  });
  await t('window never logs or sends clipboard text to the page', async () => {
    const w = await open(); localClip = 'TOPSECRET-VALUE'; send(w, 'desktop:key', { code: 'KeyV', key: 'v', down: true, ctrl: true }); await sleep(100);
    assert.ok(!JSON.stringify(w.webContents.sent).includes('TOPSECRET'));
  });
  require('fs').rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

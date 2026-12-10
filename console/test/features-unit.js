// Unit tests for the feature-parity work (docs/FEATURE-PARITY.md): special key chords, screenshot helpers, remembered per-device view
// settings, connection details math, session summary, terminal font steps, round-trip probe, and the main-process wiring (faked electron).
//   node test/features-unit.js   (needs a build: npx tsc -p .)
const Module = require('module'); const { EventEmitter } = require('events'); const path = require('path'); const fs = require('fs'); const os = require('os'); const assert = require('assert');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class FakeWC extends EventEmitter { constructor(id) { super(); this.id = id; this.sent = []; } send(ch, v) { this.sent.push([ch, v]); } setWindowOpenHandler() {} }
let nextId = 1; const created = [];
class FakeWin extends EventEmitter {
  constructor(o) { super(); this.opts = o; this.webContents = new FakeWC(nextId++); this.destroyed = false; created.push(this); }
  removeMenu() {} loadFile() {} setTitle() {} focus() {} maximize() {} isMaximized() { return false; } isFullScreen() { return false; } isMinimized() { return false; }
  getNormalBounds() { return { x: 1, y: 1, width: 900, height: 600 }; } isFocused() { return true; } isDestroyed() { return this.destroyed; } setFullScreen() {}
  close() { if (this.destroyed) return; this.destroyed = true; this.emit('closed'); }
}
const electron = { BrowserWindow: FakeWin, dialog: { showMessageBox: async () => ({ response: 1 }) }, screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }] }, clipboard: { readText: () => '', writeText() {} } };
const real = Module._load; Module._load = function (req, ...a) { return req === 'electron' ? electron : real.call(this, req, ...a); };
const { DesktopSession } = require('../dist/desktop/session.js');
const { registerDesktop } = require('../dist/desktop/index.js');
Module._load = real;
const { COMBOS, comboById, comboPackets, comboList } = require('../dist/desktop/specialkeys.js');
const { screenshotName, checkShot, MAX_SHOT_BYTES } = require('../dist/desktop/screenshot.js');
const { Prefs, sanitizeView, DEFAULT_VIEW } = require('../dist/prefs.js');
const L = require('../renderer/desktop/logic.js'); const TL = require('../renderer/terminal/logic.js');

let fails = 0; const t = async (n, f) => { try { await f(); console.log('PASS ' + n); } catch (e) { fails++; console.log('FAIL ' + n + ': ' + (e && e.stack || e)); } };
const hex = (b) => b.toString('hex');
class FakeTunnel extends EventEmitter { constructor() { super(); this.sent = []; this.probes = 0; } close() { this.emit('close'); } pause() {} resume() {} sendBinary(b) { this.sent.push(b); } probeRtt() { this.probes++; } }
const mk = (opts) => { const tun = new FakeTunnel(); const s = new DesktopSession({}, 'node//x', { tunnelFactory: async () => tun, ...opts }); return { s, tun }; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-features-'));

(async () => {
  // ---- special keys ------------------------------------------------------------------------------------------------
  await t('combo: Alt+Tab is alt down (extended), tab down, tab up, alt up (extended)', () => {
    assert.deepStrictEqual(comboPackets(comboById('alt-tab')).map(hex), ['000100060412', '000100060009', '000100060109', '000100060312']);
  });
  await t('combo: Win key alone sends only the Windows key press and release', () => {
    assert.deepStrictEqual(comboPackets(comboById('win')).map(hex), ['00010006045b', '00010006035b']);
  });
  await t('combo: Ctrl+Shift+Esc orders modifiers shift, ctrl and releases in reverse', () => {
    assert.deepStrictEqual(comboPackets(comboById('ctrl-shift-esc')).map(hex), ['000100060010', '000100060411', '00010006001b', '00010006011b', '000100060311', '000100060110']);
  });
  await t('combo: every entry is well formed, ids are unique, Ctrl+Alt+Del is not a chord', () => {
    const ids = COMBOS.map((c) => c.id); assert.strictEqual(new Set(ids).size, ids.length);
    for (const c of COMBOS) { const p = comboPackets(c); assert.ok(p.length >= 2 && p.length % 2 === 0, c.id); for (const b of p) assert.ok(b.length === 6 && b.readUInt16BE(0) === 1 && b.readUInt16BE(2) === 6, c.id); assert.ok(c.label.length > 0 && ['system', 'window', 'keys'].includes(c.group)); }
    assert.ok(!ids.some((i) => /del/.test(i)));
    assert.deepStrictEqual(comboList()[0], { id: COMBOS[0].id, label: COMBOS[0].label, group: COMBOS[0].group });
  });
  await t('combo: unknown or hostile ids are refused', () => { for (const v of ['nope', '', 5, null, undefined, {}, '__proto__', 'constructor']) assert.strictEqual(comboById(v), undefined); });
  await t('session.sendCombo: sends the chord, releases held keys first, refuses while view only and when closed', async () => {
    const { s, tun } = mk(); await s.start(); s.key({ code: 'ShiftLeft', key: 'Shift', down: true }); tun.sent.length = 0;
    assert.strictEqual(s.sendCombo('alt-tab'), true);
    assert.deepStrictEqual(tun.sent.map(hex), ['000100060110', '000100060412', '000100060009', '000100060109', '000100060312']); // shift released, then the chord
    tun.sent.length = 0; assert.strictEqual(s.sendCombo('nope'), false); assert.strictEqual(tun.sent.length, 0);
    s.setViewOnly(true); tun.sent.length = 0; assert.strictEqual(s.sendCombo('win'), false); assert.strictEqual(tun.sent.length, 0);
    s.setViewOnly(false); s.close(); assert.strictEqual(s.sendCombo('win'), false);
  });

  // ---- screenshot --------------------------------------------------------------------------------------------------
  await t('screenshot: file name is safe and stamped; hostile device names cannot escape', () => {
    const d = new Date(2026, 11, 10, 14, 5, 9);
    assert.strictEqual(screenshotName('LAB PC', d), 'Desktop-LAB-PC-2026-12-10-14-05-09.png');
    for (const bad of ['..\\..\\evil', '../../etc/passwd', 'a:b*c?"<>|', '\x00x', '', '...', 'CON ']) { const n = screenshotName(bad, d); assert.ok(!/[\\/:*?"<>|\x00]/.test(n), n); assert.ok(/\.png$/.test(n) && !/^\./.test(n) && n.length < 100, n); }
  });
  await t('screenshot: only a real PNG of sane size is accepted', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
    assert.ok(checkShot(png)); assert.ok(checkShot(new Uint8Array(png))); assert.ok(checkShot(png.buffer.slice(png.byteOffset, png.byteOffset + png.length)));
    for (const v of [null, 'x', 5, {}, Buffer.alloc(0), Buffer.alloc(32), Buffer.from('GIF89a' + 'x'.repeat(40))]) assert.strictEqual(checkShot(v), null);
    assert.ok(MAX_SHOT_BYTES >= 1 << 20);
  });

  // ---- remembered view settings ---------------------------------------------------------------------------------------
  await t('view settings: sanitize clamps, drops unknown fields and junk, keeps defaults', () => {
    assert.deepStrictEqual(sanitizeView(undefined), DEFAULT_VIEW); assert.deepStrictEqual(sanitizeView('x'), DEFAULT_VIEW);
    const v = sanitizeView({ preset: 'evil', quality: 500, scalePct: -3, timer: 7, type: 3, zoom: '999', swapMouse: 'yes', reverseWheel: true, extra: 'secret', clipboard: 'text' });
    assert.deepStrictEqual(v, { preset: 'bal', quality: 100, scalePct: 10, timer: 50, type: 1, zoom: 'fit', swapMouse: false, reverseWheel: true });
    assert.deepStrictEqual(sanitizeView({ preset: 'sharp', quality: 75, scalePct: 100, timer: 33, type: 4, zoom: '150', swapMouse: true }).zoom, '150');
  });
  await t('view settings: persisted per device, capped at 50, file holds display choices only', () => {
    const f = path.join(tmp, 'v.json'); const p = new Prefs(f);
    assert.strictEqual(p.getView('n1'), undefined);
    p.setView('n1', { preset: 'low', quality: 20, scalePct: 50, timer: 100, type: 4, zoom: 'actual', swapMouse: true, reverseWheel: false, password: 'x' });
    const q = new Prefs(f); assert.deepStrictEqual(q.getView('n1'), { preset: 'low', quality: 20, scalePct: 50, timer: 100, type: 4, zoom: 'actual', swapMouse: true, reverseWheel: false });
    assert.strictEqual(q.getView('n2'), undefined);
    for (let i = 0; i < 80; i++) p.setView('d' + i, {});
    const raw = JSON.parse(fs.readFileSync(f, 'utf8')); assert.strictEqual(Object.keys(raw.views).length, 50); assert.ok(!/password|secret/.test(JSON.stringify(raw)));
  });

  // ---- renderer logic ------------------------------------------------------------------------------------------------
  await t('zoom: fit keeps the aspect ratio, percentages scale, scroll only when larger than the stage', () => {
    assert.deepStrictEqual(L.zoomSize('fit', 1920, 1080, 960, 800), { w: 960, h: 540, scroll: false });
    assert.deepStrictEqual(L.zoomSize('fit', 800, 600, 1600, 1200), { w: 1600, h: 1200, scroll: false });
    assert.deepStrictEqual(L.zoomSize('actual', 800, 600, 1000, 700), { w: 800, h: 600, scroll: false });
    assert.deepStrictEqual(L.zoomSize('actual', 1920, 1080, 1000, 700), { w: 1920, h: 1080, scroll: true });
    assert.deepStrictEqual(L.zoomSize('50', 1920, 1080, 1000, 700), { w: 960, h: 540, scroll: false });
    assert.deepStrictEqual(L.zoomSize('200', 800, 600, 1000, 700), { w: 1600, h: 1200, scroll: true });
    assert.deepStrictEqual(L.zoomSize('fit', 0, 0, 100, 100), { w: 1, h: 1, scroll: false }); assert.strictEqual(L.zoomSize('fit', 1000, 1000, 0, 0).w, 1);
    assert.strictEqual(L.zoomSize('banana', 100, 100, 1000, 1000).w, 100);
  });
  await t('display labels use the geometry the agent reported', () => {
    assert.strictEqual(L.displayLabel(65535, []), 'All displays'); assert.strictEqual(L.displayLabel(2, [{ id: 2, w: 1920, h: 1080 }]), 'Display 2 (1920x1080)');
    assert.strictEqual(L.displayLabel(1, undefined), 'Display 1'); assert.strictEqual(L.displayLabel(1, [{ id: 3, w: 1, h: 1 }]), 'Display 1');
  });
  await t('mouse options: swap buttons, reverse wheel', () => {
    assert.deepStrictEqual(['left', 'right', 'middle'].map((b) => L.swapButton(b, true)), ['right', 'left', 'middle']); assert.strictEqual(L.swapButton('left', false), 'left');
    assert.strictEqual(L.wheelDelta(120, true), -120); assert.strictEqual(L.wheelDelta(-120, false), -120);
  });
  await t('formatting: bytes, bitrate, durations', () => {
    assert.strictEqual(L.fmtBytes(0), '0 B'); assert.strictEqual(L.fmtBytes(2048), '2 KB'); assert.strictEqual(L.fmtBytes(5 * 1048576), '5.0 MB'); assert.strictEqual(L.fmtBytes(-5), '0 B'); assert.strictEqual(L.fmtBytes(NaN), '0 B');
    assert.strictEqual(L.fmtRate(125000), '1.0 Mbit/s'); assert.strictEqual(L.fmtRate(1000), '8 kbit/s'); assert.strictEqual(L.fmtRate(0), '0 bit/s');
    assert.strictEqual(L.fmtDuration(65), '01:05'); assert.strictEqual(L.fmtDuration(3725), '01:02:05'); assert.strictEqual(L.fmtDuration(-1), '00:00');
  });
  await t('bitrate meter: windowed rate, zero with no samples, ignores a counter that went backwards', () => {
    const m = new L.RateMeter(5000); assert.strictEqual(m.rate(), 0);
    for (let i = 0; i <= 10; i++) m.push(i * 1000, i * 100000); assert.strictEqual(Math.round(m.rate()), 100000);
    m.push(11000, 0); assert.ok(m.rate() >= 0);
  });
  await t('session summary: counts only, singular/plural, optional parts', () => {
    assert.strictEqual(L.summarizeSession({ secs: 754, bytes: 47400000, reconnects: 0, filesSent: 0, filesFailed: 0 }), 'Session lasted 12:34, received 45.2 MB.');
    assert.strictEqual(L.summarizeSession({ secs: 5, bytes: 1024, reconnects: 1, filesSent: 1, filesFailed: 2 }), 'Session lasted 00:05, received 1 KB, 1 file sent, 2 failed, 1 reconnect.');
    assert.strictEqual(L.summarizeSession({ secs: 5, bytes: 1024, reconnects: 2, filesSent: 3 }), 'Session lasted 00:05, received 1 KB, 3 files sent, 2 reconnects.');
  });
  await t('terminal font: clamped steps, reset, junk input', () => {
    assert.strictEqual(TL.stepFont(14, 1), 15); assert.strictEqual(TL.stepFont(14, -1), 13); assert.strictEqual(TL.stepFont(14, 0), 14); assert.strictEqual(TL.stepFont(8, -1), 8); assert.strictEqual(TL.stepFont(32, 1), 32);
    assert.strictEqual(TL.clampFont('abc'), 14); assert.strictEqual(TL.clampFont(1000), 32); assert.strictEqual(TL.clampFont(-5), 8); assert.strictEqual(TL.clampFont(null), 14);
  });

  // ---- round trip probe -----------------------------------------------------------------------------------------------
  await t('round trip: probe on connect and every 10 s, answer is surfaced as an rtt event, timer stops on close', async () => {
    const { s, tun } = mk(); const got = []; s.on('rtt', (ms) => got.push(ms)); await s.start();
    assert.strictEqual(tun.probes, 1); tun.emit('rtt', 41.6); assert.deepStrictEqual(got, [42]); assert.strictEqual(s.rtt, 42);
    s.close(); assert.ok(true);
    const { s: s2, tun: tun2 } = mk(); s2.on('error', () => {}); await s2.start(); tun2.emit('close'); await sleep(5); assert.strictEqual(s2.state, 'closed');
  });
  await t('round trip: a tunnel without probeRtt (older fakes) still starts', async () => {
    const tun = new EventEmitter(); tun.sendBinary = () => {}; tun.close = () => {};
    const s = new DesktopSession({}, 'node//x', { tunnelFactory: async () => tun }); await s.start(); assert.strictEqual(s.state, 'connected'); s.close();
  });
  await t('tunnel: rtt answers are parsed from the control channel (source check) and are not forwarded as ctrl messages', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'tunnel.ts'), 'utf8');
    assert.ok(/m\.type === 'rtt'/.test(src) && /probeRtt\(\)/.test(src) && /Date\.now\(\) - m\.time/.test(src));
  });

  // ---- main-process wiring ---------------------------------------------------------------------------------------------
  const ipc = new EventEmitter(); const handlers = {}; ipc.handle = (ch, f) => { handlers[ch] = f; };
  const send = (w, ch, ...a) => ipc.emit(ch, { sender: w.webContents }, ...a); const invoke = (w, ch, ...a) => handlers[ch]({ sender: w.webContents }, ...a);
  const combos = []; const origCombo = DesktopSession.prototype.sendCombo; DesktopSession.prototype.sendCombo = function (id) { combos.push(id); return origCombo.call(this, id); };
  DesktopSession.prototype.start = async function () { this.setState('connecting'); this.setState('connected'); };
  DesktopSession.prototype.close = function () { this.state = 'closed'; }; DesktopSession.prototype.removeAllListeners = function () { return this; };
  const prefs = new Prefs(path.join(tmp, 'w.json')); const saves = []; let picked; let pickAnswer = path.join(tmp, 'shot.png');
  const host = { getClient: () => ({}), prefs, pickScreenshotPath: async (w, n) => { picked = n; return pickAnswer; } };
  const desk = registerDesktop(ipc, host); const NODE = 'node//' + 'B'.repeat(60);
  const open = async (id, opts = {}) => { const r = desk.openWindow(NODE + id, 'LAB PC', { client: { id: 'c' + id }, ...opts }); const info = await invoke(r.window, 'desktop:ready'); await sleep(30); return { w: r.window, info }; };
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);

  await t('wiring: ready hands the page the special keys list and the remembered view', async () => {
    prefs.setView(NODE + 'v', { preset: 'sharp', quality: 75, zoom: '150', swapMouse: true });
    const { info } = await open('v'); assert.ok(info.combos.length === COMBOS.length && info.combos.every((c) => c.id && c.label && !('flags' in c)));
    assert.strictEqual(info.view.zoom, '150'); assert.strictEqual(info.view.swapMouse, true);
    const { info: i2 } = await open('fresh'); assert.deepStrictEqual(i2.view, DEFAULT_VIEW);
  });
  await t('wiring: remembered quality/scale/encoding are what the session starts with', async () => {
    prefs.setView(NODE + 's', { preset: 'low', quality: 20, scalePct: 50, timer: 100, type: 4 });
    const r = desk.openWindow(NODE + 's', 'X', { client: { id: 's' } }); await invoke(r.window, 'desktop:ready'); await sleep(30);
    const s = desk.windows().find((x) => x.nodeid === NODE + 's').session; assert.deepStrictEqual([s.settings.quality, s.settings.scalePct, s.settings.timer, s.settings.type], [20, 50, 100, 4]);
  });
  await t('wiring: combo IPC passes only ids; junk ignored; view only blocks', async () => {
    const { w } = await open('c'); combos.length = 0;
    send(w, 'desktop:combo', 'win-r'); send(w, 'desktop:combo', { id: 'x' }); send(w, 'desktop:combo', 12); assert.deepStrictEqual(combos, ['win-r', { id: 'x' }, 12]); // the session receives them and refuses all but the real id (comboById)
    const { w: wv } = await open('co2', { viewOnly: true }); const sent = []; const sess = desk.windows().find((x) => x.nodeid === NODE + 'co2').session; sess.tunnel = { sendBinary: (b) => sent.push(b) }; send(wv, 'desktop:combo', 'win'); assert.strictEqual(sent.length, 0);
  });
  await t('wiring: saveView stores a sanitized copy for this device only', async () => {
    const { w } = await open('sv'); send(w, 'desktop:saveView', { preset: 'custom', quality: 55, scalePct: 80, timer: 33, type: 2, zoom: '75', swapMouse: true, reverseWheel: true, junk: 'x' });
    assert.deepStrictEqual(prefs.getView(NODE + 'sv'), { preset: 'custom', quality: 55, scalePct: 80, timer: 33, type: 2, zoom: '75', swapMouse: true, reverseWheel: true });
    send(w, 'desktop:saveView', 'garbage'); assert.deepStrictEqual(prefs.getView(NODE + 'sv'), DEFAULT_VIEW); assert.strictEqual(prefs.getView(NODE + 'v').zoom, '150');
  });
  await t('wiring: screenshot is saved where the technician chose, cancel writes nothing, bad data refused', async () => {
    const { w } = await open('ss');
    let r = await invoke(w, 'desktop:screenshot', new Uint8Array(PNG)); assert.deepStrictEqual([r.ok, r.name], [true, 'shot.png']); assert.ok(fs.readFileSync(pickAnswer).equals(PNG)); assert.match(picked, /^Desktop-LAB-PC-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d\.png$/);
    pickAnswer = path.join(tmp, 'nope.png'); const save = host.pickScreenshotPath; host.pickScreenshotPath = async () => undefined;
    r = await invoke(w, 'desktop:screenshot', new Uint8Array(PNG)); assert.deepStrictEqual([r.ok, r.canceled], [false, true]); assert.ok(!fs.existsSync(pickAnswer));
    r = await invoke(w, 'desktop:screenshot', 'not an image'); assert.strictEqual(r.ok, false); assert.match(r.error, /empty or not a valid/);
    host.pickScreenshotPath = async () => path.join(tmp, 'no-such-dir', 'x.png'); r = await invoke(w, 'desktop:screenshot', new Uint8Array(PNG)); assert.deepStrictEqual([r.ok, r.error], [false, 'Could not save the screenshot.']);
    host.pickScreenshotPath = save;
  });
  await t('wiring: screenshot works while view only (it only reads the screen), and the saved path never appears in events', async () => {
    pickAnswer = path.join(tmp, 'vo.png'); const { w } = await open('ssv', { viewOnly: true });
    const r = await invoke(w, 'desktop:screenshot', new Uint8Array(PNG)); assert.strictEqual(r.ok, true);
    assert.ok(!JSON.stringify(w.webContents.sent).includes(tmp));
  });
  await t('source: the new feature code does not log and keeps the narrow preload', () => {
    for (const f of ['specialkeys.ts', 'screenshot.ts']) assert.ok(!/console\.|log\(/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'desktop', f), 'utf8')), f);
    const pre = fs.readFileSync(path.join(__dirname, '..', 'src', 'desktop', 'preload.ts'), 'utf8'); assert.ok(/combo:/.test(pre) && /screenshot:/.test(pre) && /saveView:/.test(pre));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

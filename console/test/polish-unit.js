// Pure unit tests: remembered window bounds, preferences, update check, drop outcome, paste-as-typing newlines, renderer wiring.
//   node test/polish-unit.js   (needs a build)
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { Prefs, fitBounds } = require('../dist/prefs.js');
const { updateAvailability, checkNow, isNewer, NO_FEED_MESSAGE, UNPACKAGED_MESSAGE } = require('../dist/updates.js');
const { handleDesktopDrop } = require('../dist/launch/drop.js');
const { DesktopSession } = require('../dist/desktop/session.js');
let fails = 0; const t = async (n, f) => { try { await f(); console.log('PASS ' + n); } catch (e) { fails++; console.log('FAIL ' + n + ': ' + (e && e.message)); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-polish-'));
const WA = [{ x: 0, y: 0, width: 1920, height: 1040 }, { x: 1920, y: 0, width: 1280, height: 984 }];

(async () => {
  await t('prefs: defaults, persistence, corrupt file', () => {
    const f = path.join(tmp, 'p.json'); const p = new Prefs(f);
    assert.strictEqual(p.clipSync(), true); p.setClipSync(false); assert.strictEqual(new Prefs(f).clipSync(), false);
    fs.writeFileSync(f, '{not json'); assert.strictEqual(new Prefs(f).clipSync(), true);
    assert.strictEqual(new Prefs(path.join(tmp, 'nope', 'x.json')).getBounds('k'), undefined);
  });
  await t('prefs: bounds round trip, junk rejected, capped at 50 devices, holds no clipboard or credential fields', () => {
    const f = path.join(tmp, 'b.json'); const p = new Prefs(f);
    p.setBounds('n1', { x: 1.4, y: 2, width: 800, height: 600, maximized: true }); p.setBounds('bad', { x: NaN, y: 0, width: 1, height: 1 });
    const q = new Prefs(f); assert.deepStrictEqual(q.getBounds('n1'), { x: 1, y: 2, width: 800, height: 600, maximized: true }); assert.strictEqual(q.getBounds('bad'), undefined);
    for (let i = 0; i < 80; i++) p.setBounds('d' + i, { x: 0, y: 0, width: 800, height: 600 });
    assert.strictEqual(Object.keys(JSON.parse(fs.readFileSync(f, 'utf8')).bounds).length, 50);
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(f, 'utf8'))).sort(), ['bounds', 'clipSync'].filter((k) => k in JSON.parse(fs.readFileSync(f, 'utf8'))).sort());
  });
  await t('fitBounds: no saved bounds -> default size', () => assert.deepStrictEqual(fitBounds(undefined, WA, { width: 1100, height: 720 }), { bounds: { width: 1100, height: 720 }, maximized: false }));
  await t('fitBounds: visible bounds are kept (also on the second monitor)', () => {
    assert.deepStrictEqual(fitBounds({ x: 100, y: 80, width: 1000, height: 700 }, WA, { width: 1, height: 1 }).bounds, { x: 100, y: 80, width: 1000, height: 700 });
    assert.strictEqual(fitBounds({ x: 2100, y: 80, width: 1000, height: 700 }, WA, { width: 1, height: 1 }).bounds.x, 2100);
  });
  await t('fitBounds: a monitor that is gone -> no position (centred by the OS), size clamped; maximised flag kept', () => {
    const r = fitBounds({ x: 2100, y: 80, width: 5000, height: 700, maximized: true }, [WA[0]], { width: 1, height: 1 });
    assert.strictEqual(r.bounds.x, undefined); assert.strictEqual(r.bounds.width, 1920); assert.strictEqual(r.maximized, true);
  });
  await t('fitBounds: title bar above the screen is pulled back; tiny sizes get the minimum', () => {
    assert.strictEqual(fitBounds({ x: 0, y: -400, width: 1000, height: 700 }, WA, { width: 1, height: 1 }).bounds.x, undefined);
    const r = fitBounds({ x: 10, y: 10, width: 50, height: 50 }, WA, { width: 1, height: 1 }); assert.deepStrictEqual([r.bounds.width, r.bounds.height], [640, 400]);
  });
  await t('updates: no feed -> clear message, updater never touched', async () => {
    let touched = 0; const up = () => { touched++; return { checkForUpdates: async () => ({}) }; };
    const a = await checkNow(updateAvailability({ isPackaged: true, feedFileExists: false }), '0.1.0-rc.2', up);
    assert.deepStrictEqual([a.status, a.message, touched], ['unavailable', NO_FEED_MESSAGE, 0]);
    const b = await checkNow(updateAvailability({ isPackaged: false, feedFileExists: true }), '0.1.0-rc.2', up);
    assert.deepStrictEqual([b.status, b.message, touched], ['unavailable', UNPACKAGED_MESSAGE, 0]);
    assert.match(NO_FEED_MESSAGE, /not set up/);
  });
  await t('updates: feed present -> available / up to date / error', async () => {
    const av = updateAvailability({ isPackaged: true, feedFileExists: true }); assert.strictEqual(av.kind, 'ready');
    assert.strictEqual((await checkNow(av, '0.1.0-rc.2', () => ({ checkForUpdates: async () => ({ updateInfo: { version: '0.1.0' } }) }))).status, 'available');
    assert.strictEqual((await checkNow(av, '0.1.0-rc.2', () => ({ checkForUpdates: async () => ({ updateInfo: { version: '0.1.0-rc.2' } }) }))).status, 'uptodate');
    assert.strictEqual((await checkNow(av, '0.1.0-rc.2', () => ({ checkForUpdates: async () => ({ updateInfo: { version: '0.1.0-rc.1' } }) }))).status, 'uptodate', 'older feed is not an update (no downgrade)');
    const e = await checkNow(av, '1.0.0', () => ({ checkForUpdates: async () => { throw new Error('ECONNREFUSED https://secret.example/feed'); } }));
    assert.strictEqual(e.status, 'error'); assert.ok(!/secret|ECONN/.test(e.message));
    assert.strictEqual((await checkNow(av, '1.0.0', () => ({ checkForUpdates: async () => null }))).status, 'uptodate');
  });
  await t('updates: version ordering', () => {
    assert.ok(isNewer('0.1.0', '0.1.0-rc.2')); assert.ok(isNewer('0.1.0-rc.10', '0.1.0-rc.2')); assert.ok(isNewer('0.2.0-rc.1', '0.1.9'));
    assert.ok(!isNewer('0.1.0-rc.2', '0.1.0-rc.2')); assert.ok(!isNewer('0.1.0-rc.1', '0.1.0-rc.2')); assert.ok(!isNewer('0.1.0-rc.2', '0.1.0'));
  });
  await t('drop: outcome carries the destination folder (Windows and other)', async () => {
    const q = { on() {}, off() {}, cancel() {} }; const seen = [];
    const deps = (os) => ({ sessionOf: () => undefined, directOs: () => os, upload: async (c, n, p, d) => { seen.push([p, d]); return { queue: q, ids: [1] }; }, dropDir: require('../dist/launch/drop.js').dropDir, log() {} });
    const r = await handleDesktopDrop(deps('Windows 11'), { nodeid: 'n', paths: ['/home/u/Folder', '/home/u/a.txt'], client: {} });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.dest, 'C:\\Users\\Public\\Desktop'); assert.deepStrictEqual(seen[0][0], ['/home/u/Folder', '/home/u/a.txt']);
    assert.strictEqual((await handleDesktopDrop(deps('Ubuntu'), { nodeid: 'n', paths: ['/a'], client: {} })).dest, '/tmp/rivet-transfers');
  });
  await t('typeText: newline/CRLF become Enter, tab becomes Tab, text is unicode; view only types nothing', () => {
    const sent = []; const s = Object.create(DesktopSession.prototype); s.viewOnly = false; s.state = 'connected'; s.tunnel = { sendBinary: (b) => sent.push(b.toString('hex')) };
    s.typeText('a\r\nb\tc');
    // a down/up (unicode), Enter down/up (vk 13) once for CRLF, b, Tab (vk 9), c
    assert.strictEqual(sent.length, 10);
    assert.match(sent[2], /^0001/); assert.ok(sent[2].endsWith('0d')); assert.ok(sent[6].endsWith('09'));
    s.viewOnly = true; sent.length = 0; assert.strictEqual(s.typeText('x'), false); assert.strictEqual(sent.length, 0);
  });
  await t('renderer wiring: ids the tests and shortcuts rely on exist, no inline script, CSP intact', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'desktop', 'desktop.html'), 'utf8'), js = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'desktop', 'desktop.js'), 'utf8');
    for (const id of ['conn', 'timer', 'bDisc', 'bClipInd', 'bPasteType', 'cClipAuto', 'bRetry', 'bRetryCancel', 'sPreset', 'bHelp', 'xferDest', 'ovText', 'bClipSend', 'bClipGet']) assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(!/<script(?![^>]*src=)/.test(html)); assert.ok(/script-src 'self'/.test(html));
    for (const sc of ['KeyF', 'KeyD', 'KeyC', 'KeyV']) assert.ok(js.includes(sc));
    assert.ok(/aria-expanded/.test(html) && /role="toolbar"/.test(html));
  });
  await t('preload exposes only the new narrow calls', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'desktop', 'preload.ts'), 'utf8');
    assert.ok(/pasteType/.test(src) && /disconnect/.test(src)); assert.ok(!/exposeInMainWorld\('desktopApi', *ipcRenderer/.test(src));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

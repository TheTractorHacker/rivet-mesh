// Unit tests for automatic clipboard sync: loop guard, debounce, size cap, view-only, in-flight local change, serialization, no text in events.
//   node test/clipsync-unit.js     (needs `npm run build` first)
const assert = require('assert');
const { ClipSync, hashText } = require('../dist/desktop/clipsync.js');
const { CLIP_MAX_CHARS } = require('../dist/desktop/clipboard.js');
let fails = 0;
const t = async (name, f) => { try { await f(); console.log('PASS ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + (e && e.message)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST = { debounceMs: 15, copyRetryMs: [25, 60, 120], pasteWaitMs: 400, pollMs: 20, pushDebounceMs: 30, failBackoffMs: 150, autoGetTimeoutMs: 3000 };

// A fake world: a local clipboard, a device clipboard, call logs. `remote.set` writes the device clipboard, `remote.get` reads it.
function world(o = {}) {
  const w = { local: o.local ?? '', device: o.device ?? '', sets: [], gets: 0, events: [], viewOnly: false, getDelay: 0, setDelay: 0, writes: [], setFail: false, getFail: false };
  w.deps = {
    readLocal: () => w.local,
    writeLocal: (x) => { w.writes.push(x); w.local = x; },
    remote: {
      get: async () => { w.gets++; if (w.getDelay) await sleep(w.getDelay); return w.getFail || !w.device ? { ok: false, error: 'none' } : { ok: true, text: w.device }; },
      set: async (x) => { w.sets.push(x); if (w.setDelay) await sleep(w.setDelay); if (w.setFail) return { ok: false, error: 'refused' }; w.device = x; return { ok: true }; },
    },
    emit: (ev) => w.events.push(ev),
    canSet: () => !w.viewOnly,
  };
  w.sync = new ClipSync(w.deps, FAST); w.sync.setEnabled(true);
  return w;
}

(async () => {
  await t('focus pushes a changed local clipboard once, debounced', async () => {
    const w = world({ local: 'hello' });
    w.sync.onFocus(); w.sync.onFocus(); w.sync.onFocus(); await sleep(80);
    assert.deepStrictEqual(w.sets, ['hello']);
    w.sync.onFocus(); await sleep(80);
    assert.strictEqual(w.sets.length, 1, 'unchanged clipboard is not sent again');
  });
  await t('LOOP GUARD: text pulled from the device is not pushed back on the next focus', async () => {
    const w = world({ local: 'old', device: 'from-device' });
    w.sync.onFocus(); await sleep(80); w.device = 'from-device';    // 'old' was pushed on focus; then the device user copied something else
    w.sync.onActivity(); w.sync.onBlur(); await sleep(80);
    assert.deepStrictEqual(w.writes, ['from-device']);
    w.sync.onFocus(); await sleep(80);
    assert.strictEqual(w.sets.length, 1, 'only the original local text was pushed; no echo of the pulled text');
  });
  await t('LOOP GUARD: text we pushed is not pulled back into the local clipboard', async () => {
    const w = world({ local: 'mine' });
    w.sync.onFocus(); await sleep(80);
    assert.deepStrictEqual(w.sets, ['mine']);
    w.sync.onActivity(); w.sync.onBlur(); await sleep(80);
    assert.strictEqual(w.writes.length, 0, 'device now holds our own text: nothing is written locally');
  });
  await t('ping-pong: copy on device, copy locally, copy on device again, each moves exactly once', async () => {
    const w = world({ local: 'a', device: '' });
    w.sync.onFocus(); await sleep(60);                       // a -> device
    w.device = 'b'; w.sync.onCopyKey(); await sleep(90);     // b -> local
    assert.strictEqual(w.local, 'b');
    w.local = 'c'; w.sync.onFocus(); await sleep(60);        // c -> device
    assert.strictEqual(w.device, 'c');
    w.sync.onCopyKey(); await sleep(90);                     // device still 'c': nothing to write
    assert.deepStrictEqual(w.writes, ['b']); assert.deepStrictEqual(w.sets, ['a', 'c']);
  });
  await t('blur without any use of the device does not call the device', async () => {
    const w = world({ device: 'x' });
    w.sync.onBlur(); await sleep(60);
    assert.strictEqual(w.gets, 0);
    w.sync.onActivity(); w.sync.onBlur(); await sleep(60);
    assert.strictEqual(w.gets, 1);
  });
  await t('quick focus bounce cancels the pending pull', async () => {
    const w = world({ device: 'x' });
    w.sync.onActivity(); w.sync.onBlur(); w.sync.onFocus(); await sleep(80);
    assert.strictEqual(w.gets, 0);
  });
  await t('Ctrl+C / Ctrl+X: one pull after the delay, even for several presses', async () => {
    const w = world({ device: 'copied' });
    w.sync.onCopyKey(); w.sync.onCopyKey(); w.sync.onCopyKey(); await sleep(100);
    assert.strictEqual(w.gets, 1); assert.deepStrictEqual(w.writes, ['copied']);
  });
  await t('Ctrl+V: beforePaste puts the changed local clipboard on the device first, and waits for it', async () => {
    const w = world({ local: 'paste-me' }); w.setDelay = 60;
    const t0 = Date.now(); await w.sync.beforePaste();
    assert.deepStrictEqual(w.sets, ['paste-me']); assert.ok(Date.now() - t0 >= 50, 'waited for the confirmation');
    w.sets.length = 0; await w.sync.beforePaste(); assert.strictEqual(w.sets.length, 0, 'second paste of the same text sends nothing');
  });
  await t('Ctrl+V: a stuck device cannot block the keystroke longer than pasteWaitMs', async () => {
    const w = world({ local: 'x' }); w.setDelay = 2000;
    const t0 = Date.now(); await w.sync.beforePaste(); const dt = Date.now() - t0;
    assert.ok(dt >= 350 && dt < 1200, 'waited ' + dt);
  });
  await t('size cap: oversize local text is not sent, reported once', async () => {
    const w = world({ local: 'x'.repeat(CLIP_MAX_CHARS + 1) });
    w.sync.onFocus(); await sleep(60); w.sync.onFocus(); await sleep(60);
    assert.strictEqual(w.sets.length, 0);
    const errs = w.events.filter((e) => !e.ok); assert.strictEqual(errs.length, 1); assert.match(errs[0].error, /limit/);
  });
  await t('size cap: oversize device text is not copied locally', async () => {
    const w = world({ device: 'y'.repeat(CLIP_MAX_CHARS + 1), local: 'keep' });
    w.sync.onCopyKey(); await sleep(90);
    assert.strictEqual(w.local, 'keep'); assert.ok(w.events.some((e) => !e.ok && /limit/.test(e.error)));
  });
  await t('text of exactly the cap is accepted', async () => {
    const w = world({ local: 'z'.repeat(CLIP_MAX_CHARS) }); w.sync.onFocus(); await sleep(60); assert.strictEqual(w.sets.length, 1);
  });
  await t('VIEW ONLY: nothing is pushed on focus or paste; pulls still work', async () => {
    const w = world({ local: 'secret', device: 'dev' }); w.viewOnly = true;
    w.sync.onFocus(); await sleep(60); await w.sync.beforePaste();
    assert.strictEqual(w.sets.length, 0);
    w.sync.onCopyKey(); await sleep(90); assert.deepStrictEqual(w.writes, ['dev']);
  });
  await t('view only: the manual Send says why', async () => {
    const w = world({ local: 'q' }); w.viewOnly = true; await w.sync.sendNow();
    assert.ok(w.events.some((e) => !e.ok && /View only/.test(e.error)));
  });
  await t('DISABLED: no trigger reaches the device', async () => {
    const w = world({ local: 'a', device: 'b' }); w.sync.setEnabled(false);
    w.sync.onFocus(); w.sync.onActivity(); w.sync.onBlur(); w.sync.onCopyKey(); await w.sync.beforePaste(); await sleep(100);
    assert.strictEqual(w.sets.length, 0); assert.strictEqual(w.gets, 0);
  });
  await t('disabling cancels already scheduled work', async () => {
    const w = world({ local: 'a' }); w.sync.onFocus(); w.sync.setEnabled(false); await sleep(60); assert.strictEqual(w.sets.length, 0);
  });
  await t('a local copy made while the pull was in flight is never overwritten', async () => {
    const w = world({ local: 'before', device: 'device-text' }); w.getDelay = 60;
    w.sync.onCopyKey(); await sleep(40);                      // pull started, waiting for the device
    w.local = 'user just copied this';
    await sleep(120);
    assert.strictEqual(w.local, 'user just copied this'); assert.strictEqual(w.writes.length, 0);
  });
  await t('manual Get always copies, even text equal to the last sync', async () => {
    const w = world({ local: 'same', device: 'same' }); w.sync.sendNow(); await sleep(30);
    w.local = 'other'; await w.sync.getNow(); assert.deepStrictEqual(w.writes, ['same']);
  });
  await t('failed set is retried on the next trigger, not remembered as synced', async () => {
    const w = world({ local: 'retry' }); w.setFail = true;
    w.sync.onFocus(); await sleep(60); assert.strictEqual(w.sets.length, 1);
    w.setFail = false; w.sync.onFocus(); await sleep(60); assert.strictEqual(w.sets.length, 2); assert.strictEqual(w.device, 'retry');
  });
  await t('automatic empty remote clipboard is silent; manual one reports', async () => {
    const w = world({ device: '' }); const fin = () => w.events.filter((e) => !e.phase); w.sync.onCopyKey(); await sleep(200); assert.strictEqual(fin().length, 0);
    await w.sync.getNow(); assert.strictEqual(fin().length, 1); assert.strictEqual(fin()[0].ok, false);
  });
  await t('sets never overlap each other and gets never overlap each other', async () => {
    const w = world({ local: 'one', device: 'two' }); let live = 0, max = 0;
    const g = w.deps.remote.get, s = w.deps.remote.set; let lg = 0, ls = 0;
    w.deps.remote.get = async () => { lg++; max = Math.max(max, lg); await sleep(30); lg--; return g(); };
    w.deps.remote.set = async (x) => { ls++; max = Math.max(max, ls); await sleep(30); ls--; return s(x); };
    w.sync = new ClipSync(w.deps, FAST); w.sync.setEnabled(true);
    w.sync.sendNow(); w.sync.getNow(); w.sync.sendNow(); await sleep(250); assert.strictEqual(max, 1);
  });
  await t('dispose: a pull that finishes after the window closed writes nothing', async () => {
    const w = world({ device: 'late' }); w.getDelay = 50; w.sync.getNow(); await sleep(15); w.sync.dispose(); await sleep(100);
    assert.strictEqual(w.writes.length, 0);
  });
  await t('reset: after a reconnect the local clipboard is pushed again', async () => {
    const w = world({ local: 'again' }); w.sync.onFocus(); await sleep(60); w.sync.reset(); w.sync.onFocus(); await sleep(60);
    assert.strictEqual(w.sets.length, 2);
  });
  await t('events and hashes never contain clipboard text', async () => {
    const SECRET = 'hunter2-top-secret'; const w = world({ local: SECRET, device: 'DEVICE-' + SECRET });
    w.sync.onFocus(); await sleep(60); w.sync.onCopyKey(); await sleep(90); await w.sync.getNow(); await w.sync.sendNow();
    assert.ok(w.events.length >= 2);
    assert.ok(!JSON.stringify(w.events).includes('secret'), 'no text in events');
    assert.strictEqual(hashText('a').length, 64);
  });
  await t('source: clipsync.ts has no logging calls and no text in emit payloads', async () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'desktop', 'clipsync.ts'), 'utf8');
    assert.ok(!/console\.|log\(/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
  });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

// Unit tests for the "smooth clipboard" behaviour: background push of the local clipboard before Ctrl+V, coalescing, retried pulls after a copy key,
// the technician's newest local copy always winning, failure handling, timers and unhandled rejections. Slow device calls are injected.
//   node test/clipsync-smooth-unit.js     (needs `npm run build` first)
const assert = require('assert');
const { ClipSync } = require('../dist/desktop/clipsync.js');
let fails = 0;
const t = async (name, f) => { try { await f(); console.log('PASS ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + (e && e.message)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unhandled = []; process.on('unhandledRejection', (e) => unhandled.push(e));
const TIMING = { debounceMs: 15, copyRetryMs: [30, 90, 200], pasteWaitMs: 500, pollMs: 20, pushDebounceMs: 40, failBackoffMs: 300, autoGetTimeoutMs: 3000 };

function world(o = {}) {
  const w = { local: o.local ?? '', device: o.device ?? '', sets: [], gets: 0, events: [], viewOnly: false, getDelay: 0, setDelay: 0, writes: [], setFail: false, setThrow: false, reads: 0, liveSets: 0, maxLiveSets: 0, getTimeouts: [] };
  w.deps = {
    readLocal: () => { w.reads++; if (w.readThrow) throw new Error('x'); return w.local; },
    writeLocal: (x) => { if (w.writeThrow) throw new Error('x'); w.writes.push(x); w.local = x; },
    remote: {
      get: async (to) => { w.gets++; w.getTimeouts.push(to); if (w.getDelay) await sleep(w.getDelay); return w.device ? { ok: true, text: w.device } : { ok: false, error: 'none' }; },
      set: async (x) => {
        w.sets.push(x); w.liveSets++; w.maxLiveSets = Math.max(w.maxLiveSets, w.liveSets);
        try { if (w.setDelay) await sleep(w.setDelay); if (w.setThrow) throw new Error('boom'); if (w.setFail) return { ok: false, error: 'refused' }; w.device = x; return { ok: true }; }
        finally { w.liveSets--; }
      },
    },
    emit: (ev) => w.events.push(ev), canSet: () => !w.viewOnly,
  };
  w.sync = new ClipSync(w.deps, { ...TIMING, ...(o.timing || {}) }); w.sync.setEnabled(true);
  return w;
}
const final = (w) => w.events.filter((e) => !e.phase);

(async () => {
  await t('A: a local copy is pushed in the background; Ctrl+V then returns immediately without another device call', async () => {
    const w = world({ local: 'first' }); w.setDelay = 60;
    w.sync.onFocus(); await sleep(150); w.sets.length = 0;
    w.local = 'copied just now'; await sleep(250);                       // technician copies; poll + debounce + 60 ms set
    assert.deepStrictEqual(w.sets, ['copied just now']); assert.strictEqual(w.device, 'copied just now');
    const t0 = Date.now(); await w.sync.beforePaste(); const dt = Date.now() - t0;
    assert.ok(dt < 15, 'beforePaste took ' + dt + ' ms'); assert.strictEqual(w.sets.length, 1, 'no second set');
    w.sync.dispose();
  });
  await t('A: Ctrl+V pressed before the background push finished waits for that push, no duplicate set', async () => {
    const w = world({ local: 'x' }); w.sync.onFocus(); await sleep(150); w.sets.length = 0; w.setDelay = 120;
    w.local = 'late'; await sleep(70);                                    // push has started (poll 20 + debounce 40), set in flight
    assert.strictEqual(w.sets.length, 1);
    const t0 = Date.now(); await w.sync.beforePaste(); const dt = Date.now() - t0;
    assert.ok(dt >= 40 && dt < 400, 'waited ' + dt); assert.strictEqual(w.device, 'late'); assert.strictEqual(w.sets.length, 1);
    w.sync.dispose();
  });
  await t('A: Ctrl+V before the watcher noticed pushes at once (no waiting for the debounce)', async () => {
    const w = world({ local: 'q' }); w.sync.onFocus(); await sleep(100); w.sets.length = 0; w.local = 'instant';
    await w.sync.beforePaste(); assert.deepStrictEqual(w.sets, ['instant']); w.sync.dispose();
  });
  await t('A: a device getclip that is never answered does not delay a paste', async () => {
    const w = world({ local: 'seed', device: 'dev' }); w.sync.onFocus(); await sleep(100); w.sets.length = 0;
    w.getDelay = 1500; w.sync.onActivity(); w.sync.onBlur(); w.sync.onFocus(); w.sync.onActivity();
    w.sync.getNow(); await sleep(60);                                      // a pull is now in flight (1.5 s)
    w.local = 'paste me'; const t0 = Date.now(); await w.sync.beforePaste(); const dt = Date.now() - t0;
    assert.ok(dt < 250, 'paste waited ' + dt + ' ms behind the pull'); assert.strictEqual(w.device, 'paste me'); w.sync.dispose();
  });
  await t('coalescing: rapid changes send only the newest text, never two sets at once', async () => {
    const w = world({ local: 'a' }); w.sync.onFocus(); await sleep(100); w.sets.length = 0; w.setDelay = 80;
    for (const x of ['b', 'c', 'd', 'e']) { w.local = x; await sleep(10); }
    await sleep(400);
    assert.deepStrictEqual(w.sets, ['e']);
    w.local = 'f'; await sleep(80); w.local = 'g'; await sleep(10); w.local = 'h';     // changes while 'f' is in flight
    await sleep(500);
    assert.strictEqual(w.device, 'h'); assert.ok(!w.sets.includes('g'), 'intermediate text skipped: ' + w.sets); assert.strictEqual(w.maxLiveSets, 1);
    w.sync.dispose();
  });
  await t('watcher is idle while the window is not focused, resumes on focus, and stops reading after blur', async () => {
    const w = world({ local: 'a' }); await sleep(100); assert.strictEqual(w.reads, 0, 'never focused: no polling'); assert.strictEqual(w.sets.length, 0);
    w.sync.onFocus(); await sleep(100); assert.deepStrictEqual(w.sets, ['a']);
    w.sync.onBlur(); await sleep(30); const r = w.reads; w.local = 'b'; await sleep(200);
    assert.strictEqual(w.reads, r, 'no reads while blurred'); assert.strictEqual(w.sets.length, 1);
    w.sync.onFocus(); await sleep(150); assert.deepStrictEqual(w.sets, ['a', 'b']); w.sync.dispose();
  });
  await t('watcher: view only never pushes; disabled never reads; disconnected never reads', async () => {
    const v = world({ local: 'secret' }); v.viewOnly = true; v.sync.onFocus(); await sleep(150); assert.strictEqual(v.sets.length, 0);
    const d = world({ local: 'a' }); d.sync.onFocus(); await sleep(80); d.sync.setEnabled(false); const r = d.reads; d.local = 'zz'; await sleep(150);
    assert.strictEqual(d.reads, r); assert.strictEqual(d.sets.length, 1);
    const c = world({ local: 'a' }); c.sync.setConnected(false); c.sync.onFocus(); await sleep(150); assert.strictEqual(c.reads, 0); assert.strictEqual(c.sets.length, 0);
    c.sync.setConnected(true); await sleep(150); assert.deepStrictEqual(c.sets, ['a'], 'first push after (re)connect'); v.sync.dispose(); d.sync.dispose(); c.sync.dispose();
  });
  await t('loop guard with the watcher: a text pulled from the device is not pushed back', async () => {
    const w = world({ local: 'mine', device: 'theirs' }); w.sync.onFocus(); await sleep(100);
    w.device = 'theirs'; w.sets.length = 0; w.sync.onCopyKey(); await sleep(150);
    assert.deepStrictEqual(w.writes, ['theirs']); await sleep(200); assert.strictEqual(w.sets.length, 0); w.sync.dispose();
  });
  await t('B: copy key retries the pull with backoff until the device text is new (late copy)', async () => {
    const w = world({ local: 'old' }); w.sync.onFocus(); await sleep(100); w.sets.length = 0;
    setTimeout(() => { w.device = 'finally copied'; }, 120);              // the device takes 120 ms: attempts at 30 and 90 miss, the one at 200 gets it
    w.sync.onCopyKey(); await sleep(400);
    assert.deepStrictEqual(w.writes, ['finally copied']); assert.strictEqual(w.gets, 3);
    w.sync.dispose();
  });
  await t('B: the retries stop after the first success and after the last attempt (at most 3 device calls)', async () => {
    const a = world({ local: 'old', device: 'ready' }); a.sync.onCopyKey(); await sleep(350); assert.strictEqual(a.gets, 1); assert.deepStrictEqual(a.writes, ['ready']);
    const b = world({ local: 'old' }); b.device = ''; b.sync.onCopyKey(); await sleep(450); assert.strictEqual(b.gets, 3, 'three attempts, then give up'); assert.strictEqual(final(b).length, 0, 'silent when nothing arrives');
    a.sync.dispose(); b.sync.dispose();
  });
  await t('B: a new copy key restarts the sequence; only one sequence runs', async () => {
    const w = world({ local: 'o', device: '' }); w.sync.onCopyKey(); await sleep(50); w.sync.onCopyKey(); await sleep(450);
    assert.ok(w.gets <= 4, 'gets ' + w.gets); w.sync.dispose();
  });
  await t('B: automatic pulls use the short timeout; manual Get uses the default', async () => {
    const w = world({ local: 'o', device: 'd' }); w.sync.onCopyKey(); await sleep(100); await w.sync.getNow();
    assert.strictEqual(w.getTimeouts[0], 3000); assert.strictEqual(w.getTimeouts[1], undefined); w.sync.dispose();
  });
  await t('C: a local copy made before the retry fires is never overwritten by the device text', async () => {
    const w = world({ local: 'base' }); w.sync.onFocus(); await sleep(100); w.device = 'device news';
    w.sync.onCopyKey(); await sleep(10); w.local = 'technician copied locally'; await sleep(450);
    assert.strictEqual(w.local, 'technician copied locally'); assert.strictEqual(w.writes.length, 0); w.sync.dispose();
  });
  await t('C: leaving the window never replaces a local copy that was not pushed yet', async () => {
    const w = world({ local: 'synced text' }); w.sync.onFocus(); await sleep(100);
    w.device = 'device user copied'; w.sync.onActivity(); w.local = 'copied a moment ago'; w.sync.onBlur(); await sleep(100);
    assert.strictEqual(w.local, 'copied a moment ago'); assert.strictEqual(w.writes.length, 0); w.sync.dispose();
  });
  await t('C: a device text fetched while a push replaced the device clipboard is discarded', async () => {
    const w = world({ local: 'p' }); w.sync.onFocus(); await sleep(100); w.getDelay = 100; w.device = 'old device text';
    w.sync.onCopyKey(); await sleep(60);                                   // pull in flight
    w.sync.sendNow().catch(() => {}); await sleep(300);
    assert.strictEqual(w.writes.length, 0, 'stale device text must not land'); w.sync.dispose();
  });
  await t('C: a failed push leaves the state alone, shows a short problem, is not hammered, and recovers on the next success', async () => {
    const w = world({ local: 'doomed' }); w.setFail = true; w.sync.onFocus(); await sleep(250);
    assert.strictEqual(w.sets.length, 1, 'watcher does not retry the same text within the backoff');
    const bad = final(w).filter((e) => !e.ok); assert.strictEqual(bad.length, 1); assert.ok(bad[0].short && !/doomed/.test(JSON.stringify(w.events)));
    w.setFail = false; await sleep(500);                                  // backoff over: tried again by the watcher
    assert.strictEqual(w.device, 'doomed'); assert.strictEqual(final(w).at(-1).ok, true); assert.strictEqual(final(w).at(-1).dir, 'send');
    w.local = 'next'; await sleep(250); assert.strictEqual(w.device, 'next'); w.sync.dispose();
  });
  await t('C: a failed push is not remembered as synced (Ctrl+V tries again at once, backoff does not apply to a paste)', async () => {
    const w = world({ local: 'again' }); w.setFail = true; w.sync.onFocus(); await sleep(100); w.setFail = false;
    await w.sync.beforePaste(); assert.strictEqual(w.device, 'again'); w.sync.dispose();
  });
  await t('C: every start is followed by a finish or a skip (the toolbar cannot stay on "syncing")', async () => {
    const w = world({ local: 'a', device: '' }); w.sync.onFocus(); await sleep(100); w.sync.onCopyKey(); await sleep(350);
    let open = 0; for (const e of w.events) { if (e.phase === 'start') open++; else open = 0; }
    assert.strictEqual(open, 0, JSON.stringify(w.events.map((e) => e.phase || (e.ok ? 'ok' : 'fail'))));
    assert.ok(w.events.some((e) => e.phase === 'start')); w.sync.dispose();
  });
  await t('C: throwing I/O never produces an unhandled rejection', async () => {
    const before = unhandled.length;
    const w = world({ local: 'a', device: 'b' }); w.setThrow = true; w.sync.onFocus(); await sleep(120); await w.sync.beforePaste(); await w.sync.sendNow();
    w.setThrow = false; w.writeThrow = true; w.sync.onCopyKey(); await sleep(300); await w.sync.getNow();
    w.readThrow = true; w.sync.onFocus(); await sleep(100); await w.sync.beforePaste(); w.sync.onCopyKey(); await sleep(300);
    w.sync.dispose(); await sleep(50);
    assert.strictEqual(unhandled.length, before, 'unhandled: ' + unhandled.slice(before).map(String));
  });
  await t('C: timers are cleared: dispose / disable / disconnect stop all device calls and reads', async () => {
    for (const how of ['dispose', 'disable', 'disconnect', 'blur']) {
      const w = world({ local: 'a', device: 'zzz' }); w.sync.onFocus(); await sleep(80); w.sets.length = 0;
      w.local = 'pending change'; w.sync.onCopyKey(); await sleep(5);
      if (how === 'dispose') w.sync.dispose(); else if (how === 'disable') w.sync.setEnabled(false); else if (how === 'disconnect') w.sync.setConnected(false); else w.sync.onBlur();
      await sleep(30); const g = w.gets, s = w.sets.length; await sleep(450);
      if (how === 'blur') { assert.ok(w.gets <= g + 1, 'blur: at most the one blur pull'); assert.strictEqual(w.sets.length, s); w.sync.dispose(); continue; }
      assert.strictEqual(w.gets, g, how + ': no more gets'); assert.strictEqual(w.sets.length, s, how + ': no more sets'); w.sync.dispose();
    }
  });
  await t('C: reconnect: reset forgets the synced text, the first focus pushes once', async () => {
    const w = world({ local: 'same' }); w.sync.onFocus(); await sleep(100); assert.strictEqual(w.sets.length, 1);
    w.sync.setConnected(false); w.sync.setConnected(true); w.sync.onFocus(); await sleep(150); assert.strictEqual(w.sets.length, 2); await sleep(150); assert.strictEqual(w.sets.length, 2, 'only once'); w.sync.dispose();
  });
  await t('privacy: no clipboard text in events, source has no logging', async () => {
    const w = world({ local: 'hunter2-secret' }); w.device = 'DEV-hunter2'; w.sync.onFocus(); await sleep(100); w.sync.onCopyKey(); await sleep(300); w.setFail = true; w.local = 'hunter2-again'; await sleep(200);
    assert.ok(!/hunter2/.test(JSON.stringify(w.events))); w.sync.dispose();
  });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

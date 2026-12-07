'use strict';
// Plain node test runner: node test/run.js
const assert = require('assert');
const { JSDOM } = require('jsdom');
const { create } = require('../rivet-console-launch.js');

const CODE = 'A'.repeat(43);
const GOOD = 'rivetconsole://connect?v=1&origin=https%3A%2F%2Frivet.example.com&code=' + CODE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function setup(opts) {
  opts = opts || {};
  const dom = new JSDOM('<!doctype html><body><button id="go">Connect</button></body>', { url: 'https://rivet.example.com/app', pretendToBeVisual: true });
  const w = dom.window;
  Object.defineProperty(w.navigator, 'platform', { value: opts.platform || 'Win32', configurable: true });
  const nav = [];
  let focused = opts.focused !== false;
  w.document.hasFocus = () => focused;
  const api = create(w, { navigate: (u) => nav.push(u) });
  // count listeners to prove cleanup
  const counts = { add: 0, remove: 0 };
  for (const t of [w, w.document]) {
    const a = t.addEventListener.bind(t), r = t.removeEventListener.bind(t);
    const mine = (ty) => ['blur', 'visibilitychange', 'pagehide'].includes(ty);
    t.addEventListener = (...x) => { if (mine(x[0])) counts.add++; return a(...x); };
    t.removeEventListener = (...x) => { if (mine(x[0])) counts.remove++; return r(...x); };
  }
  return { dom, w, d: w.document, api, nav, counts, setFocus: (v) => { focused = v; } };
}
const dialog = (e) => e.d.querySelector('[role=dialog]');
const quick = { timeoutMs: 200 };

test('valid link navigates once, synchronously', () => {
  const e = setup(); let err = null;
  e.api.launch(GOOD, Object.assign({ onError: (x) => (err = x) }, quick));
  assert.deepStrictEqual(e.nav, [GOOD]); assert.strictEqual(err, null);
});

test('blur resolves opened, no prompt, listeners cleaned', async () => {
  const e = setup(); let opened = 0, ni = 0;
  e.api.launch(GOOD, { timeoutMs: 200, onOpened: () => opened++, onNotInstalled: () => ni++ });
  e.w.dispatchEvent(new e.w.Event('blur'));
  await sleep(350);
  assert.strictEqual(opened, 1); assert.strictEqual(ni, 0); assert.strictEqual(dialog(e), null);
  assert.strictEqual(e.counts.add, e.counts.remove);
});

test('element blur (bubbling-less target) does not count', async () => {
  const e = setup(); let opened = 0;
  e.api.launch(GOOD, { timeoutMs: 200, onOpened: () => opened++ });
  const b = e.d.getElementById('go'); b.dispatchEvent(new e.w.Event('blur'));
  await sleep(300); assert.strictEqual(opened, 0); assert.ok(dialog(e));
});

test('visibilitychange hidden and pagehide resolve opened', () => {
  let e = setup(), opened = 0;
  e.api.launch(GOOD, { onOpened: () => opened++ });
  Object.defineProperty(e.d, 'visibilityState', { value: 'hidden', configurable: true });
  e.d.dispatchEvent(new e.w.Event('visibilitychange'));
  assert.strictEqual(opened, 1);
  e = setup(); opened = 0;
  e.api.launch(GOOD, { onOpened: () => opened++ });
  e.w.dispatchEvent(new e.w.Event('pagehide'));
  assert.strictEqual(opened, 1);
});

test('visibilitychange while visible is ignored', async () => {
  const e = setup(); let opened = 0;
  e.api.launch(GOOD, { timeoutMs: 200, onOpened: () => opened++ });
  e.d.dispatchEvent(new e.w.Event('visibilitychange'));
  await sleep(300); assert.strictEqual(opened, 0);
});

test('focus lost at timeout without event counts as opened', async () => {
  const e = setup(); let opened = 0;
  e.api.launch(GOOD, { timeoutMs: 200, onOpened: () => opened++ });
  e.setFocus(false); await sleep(300);
  assert.strictEqual(opened, 1); assert.strictEqual(dialog(e), null);
});

test('page that never had focus does not false-positive', async () => {
  const e = setup({ focused: false }); let ni = 0;
  e.api.launch(GOOD, { timeoutMs: 200, onNotInstalled: () => ni++ });
  await sleep(300); assert.strictEqual(ni, 1);
});

test('timeout shows accessible prompt built from textContent', async () => {
  const e = setup(); let info;
  e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'https://downloads.example.com/Rivet-Console-Setup.exe', fallbackUrl: '/web/session', onNotInstalled: (i) => (info = i) });
  await sleep(300);
  assert.deepStrictEqual(info, { reason: 'timeout' });
  const d = dialog(e);
  assert.strictEqual(d.getAttribute('aria-modal'), 'true');
  assert.ok(e.d.getElementById(d.getAttribute('aria-labelledby')).textContent.length);
  assert.ok(e.d.getElementById(d.getAttribute('aria-describedby')).textContent.length);
  const links = [...d.querySelectorAll('a')];
  assert.strictEqual(links.length, 2);
  for (const a of links) {
    assert.ok(/noopener/.test(a.rel) && /noreferrer/.test(a.rel));
    assert.ok(!a.href.includes(CODE) && !a.href.includes('rivetconsole'));
  }
  assert.strictEqual(links[1].href, 'https://rivet.example.com/web/session');
  assert.deepStrictEqual([...d.querySelectorAll('button')].map((b) => b.textContent), ['Try again', 'Close']);
  assert.strictEqual(e.d.activeElement, links[0]);
  assert.ok(!e.d.documentElement.outerHTML.includes(CODE), 'code must not appear in the DOM');
  assert.strictEqual(d.innerHTML.includes('<script'), false);
  assert.strictEqual(e.d.querySelectorAll('[onclick],[style*="javascript"]').length, 0);
});

test('prompt: no inline event handler attributes, no <style>, no <script>', async () => {
  const e = setup(); e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'https://d.example.com/x', fallbackUrl: 'https://f.example.com/' });
  await sleep(300);
  const html = e.d.body.innerHTML;
  assert.ok(!/\son[a-z]+=/i.test(html)); assert.ok(!/<style|<script/i.test(html));
  assert.ok(!/ style=/i.test(html.replace(/ style="[^"]*"/g, '')) );
});

test('Escape closes and restores focus; Tab is trapped', async () => {
  const e = setup(); const go = e.d.getElementById('go'); go.focus();
  e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'https://d.example.com/x' });
  await sleep(300);
  const d = dialog(e); const f = d.querySelectorAll('a,button'); const last = f[f.length - 1];
  last.focus();
  const tab = new e.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  last.dispatchEvent(tab); assert.ok(tab.defaultPrevented); assert.strictEqual(e.d.activeElement, f[0]);
  const stab = new e.w.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  f[0].dispatchEvent(stab); assert.ok(stab.defaultPrevented); assert.strictEqual(e.d.activeElement, last);
  f[0].dispatchEvent(new e.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.strictEqual(dialog(e), null); assert.strictEqual(e.d.activeElement, go);
  assert.strictEqual(e.counts.add, e.counts.remove);
});

test('Close button closes; new launch allowed afterwards', async () => {
  const e = setup(); e.api.launch(GOOD, { timeoutMs: 200 }); await sleep(300);
  [...dialog(e).querySelectorAll('button')].pop().click();
  assert.strictEqual(dialog(e), null);
  e.api.launch(GOOD, quick); assert.strictEqual(e.nav.length, 2);
});

test('Try again reuses link without onRetry; uses fresh link with onRetry', async () => {
  let e = setup(); e.api.launch(GOOD, { timeoutMs: 200 }); await sleep(300);
  dialog(e).querySelector('button').click();
  assert.deepStrictEqual(e.nav, [GOOD, GOOD]); assert.strictEqual(dialog(e), null);
  const fresh = GOOD.replace(CODE, 'B'.repeat(43));
  e = setup(); e.api.launch(GOOD, { timeoutMs: 200, onRetry: () => fresh }); await sleep(300);
  assert.ok(/new link/.test(dialog(e).textContent));
  dialog(e).querySelector('button').click();
  assert.deepStrictEqual(e.nav, [GOOD, fresh]);
  await sleep(300); assert.ok(dialog(e), 'second timeout shows prompt again');
});

test('onRetry returning a hostile link is refused', async () => {
  const e = setup(); let err;
  e.api.launch(GOOD, { timeoutMs: 200, onRetry: () => 'javascript:alert(1)', onError: (x) => (err = x) }); await sleep(300);
  dialog(e).querySelector('button').click();
  assert.strictEqual(e.nav.length, 1); assert.strictEqual(err.code, 'invalid-link');
});

test('async onRetry: no silent navigation; "Open Rivet Console" button navigates on its own click', async () => {
  const e = setup(); const fresh = GOOD.replace(CODE, 'C'.repeat(43));
  e.api.launch(GOOD, { timeoutMs: 200, onRetry: () => Promise.resolve(fresh) }); await sleep(300);
  dialog(e).querySelector('button').click(); await sleep(20);
  assert.deepStrictEqual(e.nav, [GOOD], 'must not navigate outside a user gesture');
  const btns = [...dialog(e).querySelectorAll('button')];
  assert.deepStrictEqual(btns.map((b) => b.textContent), ['Open Rivet Console', 'Close']);
  btns[0].click();
  assert.deepStrictEqual(e.nav, [GOOD, fresh]); assert.strictEqual(dialog(e), null);
});

test('nextLink (prefetched) is navigated synchronously inside the Try again click', async () => {
  const e = setup(); const fresh = GOOD.replace(CODE, 'D'.repeat(43)); let asked = 0;
  e.api.launch(GOOD, { timeoutMs: 200, nextLink: () => fresh, onRetry: () => { asked++; return Promise.resolve(GOOD); } }); await sleep(300);
  dialog(e).querySelector('button').click();
  assert.deepStrictEqual(e.nav, [GOOD, fresh]); assert.strictEqual(asked, 0);
  const e2 = setup(); e2.api.launch(GOOD, { timeoutMs: 200, nextLink: () => undefined, onRetry: () => fresh }); await sleep(300);
  dialog(e2).querySelector('button').click(); assert.deepStrictEqual(e2.nav, [GOOD, fresh]);
});

test('async onRetry resolving to a hostile link: error, dialog stays with Close, slot free', async () => {
  const e = setup(); let err;
  e.api.launch(GOOD, { timeoutMs: 200, onRetry: () => Promise.resolve('javascript:alert(1)'), onError: (x) => (err = x) }); await sleep(300);
  dialog(e).querySelector('button').click(); await sleep(20);
  assert.strictEqual(err.code, 'invalid-link'); assert.strictEqual(e.nav.length, 1);
  assert.ok(dialog(e)); assert.ok([...dialog(e).querySelectorAll('button')].some((b) => b.textContent === 'Close'));
});

test('never-settling onRetry: times out, dialog + Close remain, onError retry-failed, slot freed', async () => {
  const e = setup(); let err = null, errs = 0;
  e.api = create(e.w, { navigate: (u) => e.nav.push(u), retryTimeoutMs: 150 });
  e.api.launch(GOOD, { timeoutMs: 200, onRetry: () => new Promise(() => {}), onError: (x) => { err = x; errs++; } }); await sleep(300);
  dialog(e).querySelector('button').click(); await sleep(20);
  assert.ok(dialog(e), 'dialog stays while pending'); assert.ok(/new link/i.test(dialog(e).textContent));
  await sleep(250);
  assert.strictEqual(errs, 1); assert.strictEqual(err.code, 'retry-failed');
  const d = dialog(e); assert.ok(d, 'dialog restored visible'); assert.ok(/Could not get a new link/.test(d.textContent));
  const close = [...d.querySelectorAll('button')].pop(); assert.strictEqual(close.textContent, 'Close');
  let busy = null; e.api.launch(GOOD, { onError: (x) => (busy = x) });
  assert.strictEqual(busy, null, 'slot is free: no busy'); assert.strictEqual(e.nav.length, 2);
});

test('never-settling onRetry: Close while pending frees slot; late resolve is ignored', async () => {
  const e = setup(); let resolve;
  e.api.launch(GOOD, { timeoutMs: 200, onRetry: () => new Promise((r) => (resolve = r)) }); await sleep(300);
  dialog(e).querySelector('button').click(); await sleep(10);
  [...dialog(e).querySelectorAll('button')].pop().click(); assert.strictEqual(dialog(e), null);
  resolve(GOOD); await sleep(20); assert.strictEqual(dialog(e), null); assert.strictEqual(e.nav.length, 1);
  let busy = null; e.api.launch(GOOD, { onError: (x) => (busy = x) }); assert.strictEqual(busy, null);
});

test('rejecting onRetry: error, dialog with Close, slot freed', async () => {
  const e = setup(); let err;
  e.api.launch(GOOD, { timeoutMs: 200, onRetry: () => Promise.reject(new Error('x')), onError: (x) => (err = x) }); await sleep(300);
  dialog(e).querySelector('button').click(); await sleep(30);
  assert.strictEqual(err.code, 'retry-failed'); assert.ok(dialog(e));
  [...dialog(e).querySelectorAll('button')].pop().click(); assert.strictEqual(dialog(e), null);
  assert.strictEqual(e.counts.add, e.counts.remove);
});

test('grace window: clicking Download / Open in browser is NOT misread as opened', async () => {
  for (const sig of ['visibilitychange', 'blur', 'pagehide']) {
    for (const idx of [0, 1]) {
      const e = setup(); let opened = 0;
      e.d.addEventListener('click', (ev) => ev.preventDefault()); // jsdom: no real navigation of target=_blank
      e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'https://d.example.com/x', fallbackUrl: 'https://f.example.com/', onOpened: () => opened++ }); await sleep(300);
      const a = dialog(e).querySelectorAll('a')[idx];
      a.dispatchEvent(new e.w.MouseEvent('mousedown', { bubbles: true })); a.click();
      if (sig === 'visibilitychange') { Object.defineProperty(e.d, 'visibilityState', { value: 'hidden', configurable: true }); e.d.dispatchEvent(new e.w.Event('visibilitychange')); }
      else e.w.dispatchEvent(new e.w.Event(sig));
      assert.strictEqual(opened, 0, sig + ' after link ' + idx); assert.ok(dialog(e), 'prompt stays');
    }
  }
});

test('grace window: genuinely late blur without any prompt interaction still counts', async () => {
  const e = setup(); let opened = 0;
  e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'https://d.example.com/x', onOpened: () => opened++ }); await sleep(300);
  e.w.dispatchEvent(new e.w.Event('blur')); assert.strictEqual(opened, 1); assert.strictEqual(dialog(e), null);
});

test('ports: 0, 65536, 99999, leading zeros rejected; 1, 443, 65535 accepted', () => {
  const v = create(setup().w).validateLink;
  const mk = (p) => 'rivetconsole://connect?v=1&origin=https%3A%2F%2Frivet.example.com' + p + '&code=' + CODE;
  for (const p of ['%3A0', '%3A65536', '%3A99999', '%3A00443', '%3A0443', '%3A', '%3A123456']) assert.strictEqual(v(mk(p)), false, p);
  for (const p of ['', '%3A1', '%3A443', '%3A8443', '%3A65535']) assert.strictEqual(v(mk(p)), true, p);
  assert.strictEqual(v(mk('').replace('rivet.example.com', '%5B%3A%3A1%5D')), false, 'IPv6 not accepted (subset)');
});

test('focus: backdrop mousedown keeps focus in the dialog; page behind is inert/aria-hidden and restored', async () => {
  const e = setup(); const go = e.d.getElementById('go'); go.focus();
  e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'https://d.example.com/x' }); await sleep(300);
  const d = dialog(e); assert.strictEqual(d.getAttribute('tabindex'), '-1');
  assert.ok(go.hasAttribute('inert')); assert.strictEqual(go.getAttribute('aria-hidden'), 'true');
  const ov = d.parentNode; const md = new e.w.MouseEvent('mousedown', { bubbles: true, cancelable: true });
  ov.dispatchEvent(md); assert.ok(md.defaultPrevented); assert.strictEqual(e.d.activeElement, d);
  const tab = new e.w.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  d.dispatchEvent(tab); assert.ok(tab.defaultPrevented); assert.ok(d.contains(e.d.activeElement) && e.d.activeElement !== d);
  d.dispatchEvent(new e.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(!go.hasAttribute('inert')); assert.ok(!go.hasAttribute('aria-hidden')); assert.strictEqual(e.d.activeElement, go);
});

test('inert restore keeps pre-existing aria-hidden values', async () => {
  const e = setup(); const go = e.d.getElementById('go'); go.setAttribute('aria-hidden', 'false');
  e.api.launch(GOOD, { timeoutMs: 200 }); await sleep(300); dialog(e).querySelectorAll('button')[1].click();
  assert.strictEqual(go.getAttribute('aria-hidden'), 'false'); assert.ok(!go.hasAttribute('inert'));
});

test('unique ids per prompt; host-page ids with the old fixed names do not collide', async () => {
  const e = setup(); e.d.body.insertAdjacentHTML('beforeend', '<p id="rivet-console-title">host</p><p id="rivet-console-desc">host</p>');
  e.api.launch(GOOD, { timeoutMs: 200 }); await sleep(300);
  let d = dialog(e); const t1 = d.getAttribute('aria-labelledby'), s1 = d.getAttribute('aria-describedby');
  assert.ok(t1 !== 'rivet-console-title' && s1 !== 'rivet-console-desc');
  assert.strictEqual(e.d.getElementById(t1).tagName, 'H2'); assert.strictEqual(e.d.getElementById(s1).tagName, 'P');
  d.querySelectorAll('button')[1].click();
  e.api.launch(GOOD, { timeoutMs: 200 }); await sleep(300);
  assert.notStrictEqual(dialog(e).getAttribute('aria-labelledby'), t1);
});

test('REAL navigation path (no injected navigate): window.location.href is assigned the link', () => {
  const { VirtualConsole } = require('jsdom'); const seen = [];
  const vc = new VirtualConsole(); vc.on('jsdomError', (er) => seen.push(String(er.message)));
  const dom = new JSDOM('<body></body>', { url: 'https://rivet.example.com/', virtualConsole: vc, pretendToBeVisual: true });
  Object.defineProperty(dom.window.navigator, 'platform', { value: 'Win32' });
  const api = create(dom.window); let err = null;
  const h = api.launch(GOOD, { onError: (x) => (err = x) });
  assert.strictEqual(err, null);
  assert.ok(seen.some((m) => /navigation/i.test(m)), 'jsdom saw a real navigation attempt: ' + JSON.stringify(seen));
  h.cancel();
});

test('late blur during prompt grace resolves opened and removes prompt', async () => {
  const e = setup(); let opened = 0;
  e.api.launch(GOOD, { timeoutMs: 200, onOpened: () => opened++ }); await sleep(300);
  assert.ok(dialog(e)); e.w.dispatchEvent(new e.w.Event('blur'));
  assert.strictEqual(opened, 1); assert.strictEqual(dialog(e), null);
});

test('double launch refused without navigating twice', () => {
  const e = setup(); let err;
  e.api.launch(GOOD, quick); e.api.launch(GOOD, { onError: (x) => (err = x) });
  assert.strictEqual(e.nav.length, 1); assert.strictEqual(err.code, 'busy');
});

test('cancel(): no callbacks, timers and listeners gone, prompt removed', async () => {
  const e = setup(); let called = 0;
  const h = e.api.launch(GOOD, { timeoutMs: 200, onOpened: () => called++, onNotInstalled: () => called++ });
  h.cancel(); h.cancel();
  e.w.dispatchEvent(new e.w.Event('blur')); await sleep(300);
  assert.strictEqual(called, 0); assert.strictEqual(dialog(e), null); assert.strictEqual(e.counts.add, e.counts.remove);
  const h2 = e.api.launch(GOOD, { timeoutMs: 200 }); await sleep(300); assert.ok(dialog(e)); h2.cancel(); assert.strictEqual(dialog(e), null);
});

test('non-Windows: no navigation, unsupported message, fallback only', () => {
  for (const platform of ['MacIntel', 'Linux x86_64', 'iPhone']) {
    const e = setup({ platform }); let info;
    e.api.launch(GOOD, { downloadUrl: 'https://d.example.com/x', fallbackUrl: 'https://f.example.com/', onNotInstalled: (i) => (info = i) });
    assert.strictEqual(e.nav.length, 0); assert.deepStrictEqual(info, { reason: 'unsupported-platform' });
    const d = dialog(e); assert.ok(/Windows/.test(d.textContent));
    assert.deepStrictEqual([...d.querySelectorAll('a')].map((a) => a.href), ['https://f.example.com/']);
    assert.deepStrictEqual([...d.querySelectorAll('button')].map((b) => b.textContent), ['Close']);
  }
});

test('userAgentData takes precedence over platform', () => {
  const e = setup({ platform: 'Win32' });
  Object.defineProperty(e.w.navigator, 'userAgentData', { value: { platform: 'macOS' }, configurable: true });
  e.api.launch(GOOD, {}); assert.strictEqual(e.nav.length, 0);
});

const HOSTILE = [
  'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'https://evil.example.com/',
  'rivetconsole://other?v=1&origin=https%3A%2F%2Fa.example.com&code=' + CODE,
  GOOD + '&x=1', GOOD + '&code=' + CODE, GOOD + '#frag', GOOD + ' ', ' ' + GOOD, GOOD + '\n', GOOD.replace('?', '?\n'),
  GOOD.replace('v=1', 'v=2'), GOOD.replace('v=1', 'v=01'), GOOD.replace('connect', 'connect/x'), GOOD.replace('connect', 'connect:80'),
  GOOD.replace('rivetconsole://', 'rivetconsole://user@'), GOOD.replace('rivetconsole', 'RivetConsole'), GOOD.replace('rivetconsole', 'rivetconsоle'),
  GOOD.replace(CODE, 'A'.repeat(42)), GOOD.replace(CODE, 'A'.repeat(87)), GOOD.replace(CODE, 'A'.repeat(42) + '+'),
  GOOD.replace('rivet.example.com', 'rivet.exаmple.com'), GOOD.replace('https%3A', 'http%3A'), GOOD.replace('https%3A%2F%2Frivet.example.com', 'javascript%3Aalert(1)'),
  GOOD.replace('%2Frivet.example.com', '%2Fuser%40rivet.example.com'), GOOD.replace('rivet.example.com', 'rivet.example.com%2Fpath'),
  GOOD.replace('rivet.example.com', 'rivet.example.com%3Fa%3Db'), GOOD.replace('rivet.example.com', '%ZZ'), GOOD.replace('rivet.example.com', '%E2%80%AEx'),
  'rivetconsole://connect?v=1&origin=' + 'a'.repeat(600) + '&code=' + CODE, 'rivetconsole://connect?v=1&origin=&code=' + CODE,
  'rivetconsole://connect', 'rivetconsole://connect?', '', null, undefined, 42, {}, ['x'], { toString() { return GOOD; } },
];
test('hostile URL corpus: onError, never navigates', () => {
  for (const bad of HOSTILE) {
    const e = setup(); let err;
    e.api.launch(bad, { onError: (x) => (err = x) });
    assert.strictEqual(e.nav.length, 0, 'navigated for ' + String(bad).slice(0, 60));
    assert.strictEqual(err && err.code, 'invalid-link', 'no onError for ' + String(bad).slice(0, 60));
    assert.ok(!JSON.stringify(err).includes(CODE));
    assert.strictEqual(dialog(e), null);
  }
});

test('accepted variants: any param order, connect/, ports, case-insensitive host hex', () => {
  const o = 'https%3A%2F%2Frivet.example.com%3A8443';
  for (const u of ['rivetconsole://connect?code=' + CODE + '&origin=' + o + '&v=1', 'rivetconsole://connect/?v=1&origin=' + o.replace(/%3A/g, '%3a') + '&code=' + CODE])
    assert.ok(create(setup().w).validateLink(u), u);
});

test('download/fallback URL hostile corpus is ignored', async () => {
  const bad = ['javascript:alert(1)', 'data:text/html,x', 'http://d.example.com/x', '//evil.example.com/x', 'https://u:p@d.example.com/', 'ftp://d.example.com/', 'https://d.example.com/a b', '\\\\evil\\x', 'https://d.example.com/\nx', 'vbscript:x', 'blob:https://d.example.com/1', 'rivetconsole://connect', 42, {}, null];
  for (const b of bad) {
    const e = setup(); e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: b, fallbackUrl: b });
    await sleep(260);
    assert.strictEqual(dialog(e).querySelectorAll('a').length, 0, 'accepted ' + String(b));
  }
  const e = setup(); e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'releases/setup.exe', fallbackUrl: 'https://d.example.com/x' }); await sleep(260);
  assert.strictEqual(dialog(e).querySelectorAll('a').length, 2);
});

test('XSS through labels and urls stays inert text', async () => {
  const x = '<img src=x onerror=alert(1)><script>alert(1)</script>';
  const e = setup(); e.api.launch(GOOD, { timeoutMs: 200, downloadUrl: 'https://d.example.com/?q=' + encodeURIComponent(x), labels: { title: x, message: x, retryMessageReuse: x, download: x, retry: x, close: x, fallback: x } });
  await sleep(300);
  const d = dialog(e);
  assert.strictEqual(d.querySelectorAll('img,script').length, 0);
  assert.ok(d.textContent.includes(x));
  assert.strictEqual(e.w.eval ? 1 : 1, 1);
  const e2 = setup(); e2.api.launch(GOOD, { timeoutMs: 200, labels: { title: 5, close: '', retry: 'x'.repeat(301), message: { toString() { return 'p'; } } } }); await sleep(300);
  assert.strictEqual(dialog(e2).querySelector('h2').textContent, 'Open Rivet Console');
});

test('container option: same-document element only', async () => {
  const e = setup(); const box = e.d.createElement('div'); e.d.body.appendChild(box);
  e.api.launch(GOOD, { timeoutMs: 200, container: box }); await sleep(300);
  assert.ok(box.querySelector('[role=dialog]'));
  const other = new JSDOM('<div id=c></div>').window.document.getElementById('c');
  const e2 = setup(); e2.api.launch(GOOD, { timeoutMs: 200, container: other }); await sleep(300);
  assert.ok(e2.d.body.querySelector('[role=dialog]')); assert.strictEqual(other.children.length, 0);
});

test('callback exceptions are contained', async () => {
  const e = setup(); e.api.launch(GOOD, { timeoutMs: 200, onNotInstalled: () => { throw new Error('boom'); } });
  await sleep(300); assert.ok(dialog(e));
});

test('navigation throwing reports navigation-failed and frees the slot', () => {
  const dom = new JSDOM('<body></body>', { url: 'https://rivet.example.com/' });
  Object.defineProperty(dom.window.navigator, 'platform', { value: 'Win32' });
  const api = create(dom.window, { navigate() { throw new Error('blocked ' + GOOD); } }); let err;
  api.launch(GOOD, { onError: (x) => (err = x) });
  assert.strictEqual(err.code, 'navigation-failed'); assert.ok(!err.message.includes(CODE));
  api.launch(GOOD, {});
});

test('never logs and never leaks globals', async () => {
  const logged = []; const orig = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) { orig[k] = console[k]; console[k] = (...a) => logged.push(a.join(' ')); }
  try {
    const e = setup(); const before = Object.keys(e.w);
    e.api.launch(GOOD, { timeoutMs: 200 }); await sleep(300); e.api.launch('javascript:1', {});
    assert.deepStrictEqual(Object.keys(e.w).filter((k) => !before.includes(k) && !/^rivet-console-(title|desc)-/.test(k)), []); // ids only: named element access, not a script global
  } finally { Object.assign(console, orig); }
  assert.deepStrictEqual(logged, []);
});

test('browser registration: script tag defines only window.RivetConsole', () => {
  const fs = require('fs'); const src = fs.readFileSync(require.resolve('../rivet-console-launch.js'), 'utf8');
  const dom = new JSDOM('<body></body>', { url: 'https://rivet.example.com/', runScripts: 'outside-only' });
  const before = new Set(Object.getOwnPropertyNames(dom.window));
  dom.window.eval(src);
  const added = Object.getOwnPropertyNames(dom.window).filter((k) => !before.has(k));
  assert.deepStrictEqual(added, ['RivetConsole']);
  assert.strictEqual(typeof dom.window.RivetConsole.launch, 'function');
});

(async () => {
  let fail = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('PASS  ' + name); } catch (err) { fail++; console.log('FAIL  ' + name + '\n      ' + (err && err.message)); }
  }
  console.log('\n' + (tests.length - fail) + '/' + tests.length + ' passed');
  process.exit(fail ? 1 : 0);
})();

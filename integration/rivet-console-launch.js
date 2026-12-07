/*! rivet-console-launch 1.0.0 - opens the Rivet Console from a click, or offers the download.
 *  No dependencies. CSP friendly: no inline script, no inline handlers, no innerHTML,
 *  styles are applied through the CSSOM only. Exposes one global: RivetConsole. */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = { create: factory };
  else root.RivetConsole = factory(root);
})(typeof self !== 'undefined' ? self : this, function create(win, hooks) {
  'use strict';
  var doc = win.document;
  var navigateHook = hooks && hooks.navigate;
  var active = null; // the single running launch
  var RETRY_TIMEOUT_MS = 10000; // a never-settling onRetry promise must not trap the user
  var seq = 0;
  var GRACE_MS = 2000; // late "app opened" signals still count while the prompt is showing
  var LABELS = {
    title: 'Open Rivet Console',
    message: 'Rivet Console did not open. It may not be installed on this computer.',
    retryMessage: 'If you just installed it, choose Try again. Rivet will issue a new link.',
    retryMessageReuse: 'If you just installed it, choose Try again. If that fails, click Connect in Rivet again to get a new link.',
    download: 'Download Rivet Console',
    fallback: 'Open in browser instead',
    retry: 'Try again',
    close: 'Close',
    retrying: 'Getting a new link...',
    retryFailed: 'Could not get a new link. Close this and choose Connect in Rivet again.',
    readyMessage: 'A new link is ready. Choose Open Rivet Console to continue.',
    openNow: 'Open Rivet Console',
    unsupportedTitle: 'Rivet Console needs Windows',
    unsupportedMessage: 'Rivet Console is only available for Windows.'
  };
  var HOST = '(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*';
  var ORIGIN_RE = new RegExp('^https://' + HOST + '(?::([0-9]+))?$');

  // Strict check, a SUBSET of the contract's link shape: lowercase scheme, https origin with a DNS host
  // (no IPv6 literal), optional port 1-65535 without leading zeros. Returns true/false only.
  function validateLink(url) {
    if (typeof url !== 'string' || url.length > 512) return false;
    if (!/^[\x21-\x7e]+$/.test(url)) return false; // printable ASCII only: no space, newline, unicode
    var m = /^rivetconsole:\/\/connect\/?\?([^#]+)$/.exec(url);
    if (!m) return false;
    var seen = {};
    var parts = m[1].split('&');
    if (parts.length !== 3) return false;
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf('=');
      if (eq < 1) return false;
      var k = parts[i].slice(0, eq), v = parts[i].slice(eq + 1);
      if ((k !== 'v' && k !== 'origin' && k !== 'code') || Object.prototype.hasOwnProperty.call(seen, k)) return false;
      seen[k] = v;
    }
    if (seen.v !== '1' || !/^[A-Za-z0-9_-]{43,86}$/.test(seen.code)) return false;
    if (!/^(?:[A-Za-z0-9\-._~]|%[0-9A-Fa-f]{2})+$/.test(seen.origin)) return false;
    var origin;
    try { origin = decodeURIComponent(seen.origin); } catch (e) { return false; }
    var om = ORIGIN_RE.exec(origin);
    if (!om) return false;
    if (om[1] !== undefined && !(/^[1-9][0-9]{0,4}$/.test(om[1]) && Number(om[1]) <= 65535)) return false; // no leading zeros, 1-65535
    return true;
  }

  // https absolute URL, or a same-origin relative path. Anything else becomes null.
  function safeHttpUrl(u) {
    if (typeof u !== 'string' || u.length === 0 || u.length > 2048 || /[\x00-\x20\x7f-￿\\]/.test(u)) return null;
    var abs = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(u);
    if (!abs && (u.charAt(0) === '/' && u.charAt(1) === '/')) return null;
    try {
      var p = new win.URL(u, win.location.href);
      if (p.username || p.password) return null;
      if (abs) return p.protocol === 'https:' ? p.href : null;
      return p.origin === win.location.origin && (p.protocol === 'https:' || p.protocol === 'http:') ? p.href : null;
    } catch (e) { return null; }
  }

  function isWindows() {
    var n = win.navigator || {};
    if (n.userAgentData && typeof n.userAgentData.platform === 'string' && n.userAgentData.platform) return n.userAgentData.platform === 'Windows';
    if (typeof n.platform === 'string' && n.platform) return /^Win/i.test(n.platform);
    return /Windows/.test(n.userAgent || '') && !/Windows Phone/.test(n.userAgent || '');
  }

  function uid(base) { var id; do { id = base + '-' + (++seq) + '-' + Math.floor(Math.random() * 1e9).toString(36); } while (doc.getElementById(id)); return id; }
  function css(el, props) { for (var k in props) el.style.setProperty(k, props[k]); }
  function call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* edition callback errors must not break the page */ } } }

  function launch(url, options) {
    var o = options && typeof options === 'object' ? options : {};
    var noop = { cancel: function () {} };
    if (active) { call(o.onError, { code: 'busy', message: 'A launch is already in progress.' }); return noop; }
    if (!validateLink(url)) { call(o.onError, { code: 'invalid-link', message: 'The Rivet Console link is not valid.' }); return noop; }

    var timeoutMs = typeof o.timeoutMs === 'number' && o.timeoutMs >= 200 && o.timeoutMs <= 30000 ? o.timeoutMs : 2500;
    var downloadUrl = safeHttpUrl(o.downloadUrl), fallbackUrl = safeHttpUrl(o.fallbackUrl);
    var host = o.container && o.container.nodeType === 1 && o.container.ownerDocument === doc ? o.container : doc.body;
    var L = {};
    for (var key in LABELS) {
      var lv = o.labels && typeof o.labels === 'object' ? o.labels[key] : undefined;
      L[key] = typeof lv === 'string' && lv.length > 0 && lv.length <= 300 ? lv : LABELS[key];
    }
    var retryTimeoutMs = hooks && typeof hooks.retryTimeoutMs === 'number' ? hooks.retryTimeoutMs : RETRY_TIMEOUT_MS;
    var s = { done: false, off: [], timer: null, overlay: null, prevFocus: null, startFocused: false, retryTimer: null, retryId: 0, readyLink: null, inerted: [] };
    var handle = { cancel: function () { end(); } };
    active = s;

    function listen(target, type, fn) { target.addEventListener(type, fn); s.off.push(function () { target.removeEventListener(type, fn); }); }
    function stopWatch() {
      while (s.off.length) s.off.pop()();
      if (s.timer) { win.clearTimeout(s.timer); s.timer = null; }
    }
    function removePrompt() {
      if (!s.overlay) return;
      if (s.overlay.parentNode) s.overlay.parentNode.removeChild(s.overlay);
      s.overlay = null;
      restoreInert();
      var pf = s.prevFocus; s.prevFocus = null;
      if (pf && typeof pf.focus === 'function' && doc.contains(pf)) { try { pf.focus(); } catch (e) { /* ignore */ } }
    }
    function end() { s.done = true; s.retryId++; clearRetryTimer(); stopWatch(); removePrompt(); if (active === s) active = null; }
    function fail(code, message) { end(); call(o.onError, { code: code, message: message }); }
    function opened() { if (s.done) return; end(); call(o.onOpened); }

    function attempt(link) {
      if (!validateLink(link)) return fail('invalid-link', 'The Rivet Console link is not valid.');
      stopWatch();
      removePrompt();
      s.startFocused = typeof doc.hasFocus === 'function' && doc.hasFocus();
      listen(win, 'blur', function (e) { if (e.target === win) opened(); }); // not element blurs
      listen(doc, 'visibilitychange', function () { if (doc.visibilityState === 'hidden' || doc.hidden) opened(); });
      listen(win, 'pagehide', opened);
      s.timer = win.setTimeout(onTimeout, timeoutMs);
      try {
        // Must stay synchronous inside the user's click (or the click of the 'Open Rivet Console' button):
        // browsers only launch an external protocol with recent user activation.
        if (navigateHook) navigateHook(link); else win.location.href = link;
      } catch (e) { fail('navigation-failed', 'The browser refused to open Rivet Console.'); }
    }

    function onTimeout() {
      s.timer = null;
      if (s.startFocused && typeof doc.hasFocus === 'function' && !doc.hasFocus()) return opened();
      showPrompt('notinstalled');
      call(o.onNotInstalled, { reason: 'timeout' });
      // Small allowance for a genuinely late app-window focus. It is dropped the moment the user
      // touches the prompt (pointer or key), so clicking Download / Open in browser, whose new tab
      // hides or blurs this page, is never mistaken for "the app opened".
      if (!s.done) s.timer = win.setTimeout(stopWatch, GRACE_MS);
    }

    function clearRetryTimer() { if (s.retryTimer) { win.clearTimeout(s.retryTimer); s.retryTimer = null; } }
    // Retry failed (rejected, timed out, bad link): free the slot but keep a visible dialog with Close.
    function failRetry(code, message) {
      if (s.done) return;
      s.done = true; s.retryId++; clearRetryTimer(); stopWatch();
      if (active === s) active = null;
      showPrompt('failed');
      call(o.onError, { code: code, message: message });
    }

    // Runs inside the "Try again" click. A link that is available synchronously (nextLink prefetched
    // before the click, or a synchronous onRetry) is navigated right here, inside the user gesture.
    // A Promise from onRetry cannot be: the navigation would happen after a network round trip, outside
    // the gesture, and Chrome/Edge may block it silently. So the user gets an "Open Rivet Console"
    // button to click, which is a fresh gesture, and that click navigates synchronously.
    function retry() {
      var next = null, pending = null;
      if (typeof o.nextLink === 'function') { try { next = o.nextLink(); } catch (e) { next = null; } }
      if (typeof next !== 'string' || !next) {
        next = url;
        if (typeof o.onRetry === 'function') {
          try { pending = o.onRetry(); } catch (e) { return fail('retry-failed', 'Could not get a new link.'); }
          if (typeof pending === 'string') next = pending;
          else if (pending && typeof pending.then === 'function') return awaitLink(pending);
        }
      }
      attempt(next);
    }

    function awaitLink(pending) {
      var id = ++s.retryId;
      stopWatch();
      showPrompt('pending');
      s.retryTimer = win.setTimeout(function () { s.retryTimer = null; if (id === s.retryId) failRetry('retry-failed', 'Getting a new link timed out.'); }, retryTimeoutMs);
      pending.then(function (l) {
        if (s.done || id !== s.retryId) return;
        clearRetryTimer();
        if (!validateLink(l)) return failRetry('invalid-link', 'The Rivet Console link is not valid.');
        s.readyLink = l;
        showPrompt('ready');
      }, function () { if (!s.done && id === s.retryId) failRetry('retry-failed', 'Could not get a new link.'); });
    }

    function markInert() {
      var node = s.overlay;
      while (node && node !== doc.documentElement && node.parentNode) {
        var sibs = node.parentNode.children;
        for (var i = 0; i < sibs.length; i++) {
          var el = sibs[i];
          if (el === node || el.nodeType !== 1) continue;
          s.inerted.push({ el: el, inert: el.getAttribute('inert'), hidden: el.getAttribute('aria-hidden') });
          el.setAttribute('inert', ''); el.setAttribute('aria-hidden', 'true');
        }
        node = node.parentNode;
      }
    }
    function restoreInert() {
      while (s.inerted.length) {
        var r = s.inerted.pop();
        if (r.inert === null) r.el.removeAttribute('inert'); else r.el.setAttribute('inert', r.inert);
        if (r.hidden === null) r.el.removeAttribute('aria-hidden'); else r.el.setAttribute('aria-hidden', r.hidden);
      }
    }

    // mode: 'unsupported' | 'notinstalled' | 'pending' | 'ready' | 'failed'
    function showPrompt(mode) {
      var unsupported = mode === 'unsupported';
      var rerender = !!s.overlay;
      if (rerender) { if (s.overlay.parentNode) s.overlay.parentNode.removeChild(s.overlay); s.overlay = null; }
      else s.prevFocus = doc.activeElement;
      var ov = doc.createElement('div');
      var dark = typeof win.matchMedia === 'function' && win.matchMedia('(prefers-color-scheme: dark)').matches;
      css(ov, { position: 'fixed', top: '0', left: '0', right: '0', bottom: '0', 'z-index': '2147483000', display: 'flex', 'align-items': 'center', 'justify-content': 'center', background: 'rgba(0,0,0,0.5)' });
      var dlg = doc.createElement('div');
      var tid = uid('rivet-console-title'), did = uid('rivet-console-desc');
      dlg.setAttribute('role', 'dialog');
      dlg.setAttribute('aria-modal', 'true');
      dlg.setAttribute('aria-labelledby', tid);
      dlg.setAttribute('aria-describedby', did);
      dlg.setAttribute('tabindex', '-1');
      css(dlg, { 'box-sizing': 'border-box', width: 'min(92vw, 420px)', padding: '20px', 'border-radius': '8px', 'font-family': 'system-ui, sans-serif', 'font-size': '15px', 'line-height': '1.4', background: dark ? '#1f2328' : '#ffffff', color: dark ? '#f0f3f6' : '#1f2328', 'box-shadow': '0 8px 32px rgba(0,0,0,0.4)', outline: 'none' });
      var h = doc.createElement('h2'); h.id = tid; h.textContent = unsupported ? L.unsupportedTitle : L.title;
      css(h, { margin: '0 0 8px', 'font-size': '18px' });
      var p = doc.createElement('p'); p.id = did;
      p.textContent = unsupported ? L.unsupportedMessage : mode === 'pending' ? L.retrying : mode === 'ready' ? L.readyMessage : mode === 'failed' ? L.retryFailed
        : L.message + ' ' + (typeof o.onRetry === 'function' || typeof o.nextLink === 'function' ? L.retryMessage : L.retryMessageReuse);
      css(p, { margin: '0 0 16px' });
      var row = doc.createElement('div');
      css(row, { display: 'flex', 'flex-wrap': 'wrap', gap: '8px', 'align-items': 'center' });
      var style = function (el, primary) { css(el, { padding: '8px 14px', 'border-radius': '6px', border: '1px solid ' + (dark ? '#8b949e' : '#57606a'), background: primary ? '#0969da' : 'transparent', color: primary ? '#ffffff' : 'inherit', 'font-size': '14px', 'text-decoration': 'none', cursor: 'pointer', 'font-family': 'inherit' }); };
      var link = function (href, text, primary) {
        var a = doc.createElement('a');
        a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.setAttribute('referrerpolicy', 'no-referrer');
        a.textContent = text; style(a, primary); return a;
      };
      var btn = function (text, fn, primary) { var b = doc.createElement('button'); b.type = 'button'; b.textContent = text; style(b, primary); b.addEventListener('click', fn); return b; };
      if (mode === 'notinstalled' && downloadUrl) row.appendChild(link(downloadUrl, L.download, true));
      if ((mode === 'notinstalled' || mode === 'failed' || unsupported) && fallbackUrl) row.appendChild(link(fallbackUrl, L.fallback, false));
      if (mode === 'notinstalled') row.appendChild(btn(L.retry, retry));
      // Fresh user gesture for the async-retry path: navigates synchronously inside this click.
      if (mode === 'ready') row.appendChild(btn(L.openNow, function () { var l = s.readyLink; s.readyLink = null; attempt(l); }, true));
      row.appendChild(btn(L.close, end));
      dlg.appendChild(h); dlg.appendChild(p); dlg.appendChild(row); ov.appendChild(dlg);
      ov.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' || e.key === 'Esc') { e.preventDefault(); end(); return; }
        if (e.key !== 'Tab') return;
        var f = dlg.querySelectorAll('a[href],button:not([disabled])'), first = f[0], last = f[f.length - 1];
        if (!dlg.contains(doc.activeElement)) { e.preventDefault(); first.focus(); }
        else if (e.shiftKey && (doc.activeElement === first || doc.activeElement === dlg)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
      });
      // Backdrop click must not move focus to the page behind the dialog.
      ov.addEventListener('mousedown', function (e) { if (e.target === ov) { e.preventDefault(); dlg.focus(); } });
      // Any user interaction with the prompt: stop attributing blur/hidden to the app.
      ['pointerdown', 'mousedown', 'click', 'auxclick', 'keydown'].forEach(function (t) {
        ov.addEventListener(t, function (e) { if (e.key !== 'Escape' && !s.done) stopWatch(); }, true);
      });
      host.appendChild(ov);
      s.overlay = ov;
      if (!rerender) markInert();
      var first = dlg.querySelector('a[href],button');
      if (first) first.focus(); else dlg.focus();
    }

    if (!isWindows()) {
      showPrompt('unsupported');
      call(o.onNotInstalled, { reason: 'unsupported-platform' });
    } else {
      attempt(url);
    }
    return handle;
  }

  return { launch: launch, validateLink: validateLink, version: '1.0.0' };
});

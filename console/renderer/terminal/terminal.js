(async () => {
  const $ = (id) => document.getElementById(id);
  const setStatus = (text, cls) => { $('status').textContent = text; $('state').className = cls || ''; }; // textContent: remote text never becomes HTML
  const T = window.TermLogic;
  const store = { get() { try { return localStorage.getItem('rivet.term.font'); } catch { return null; } }, set(v) { try { localStorage.setItem('rivet.term.font', String(v)); } catch { /* private mode etc.: not remembered */ } } };
  const term = new Terminal({
    cursorBlink: true, fontSize: store.get() ? T.clampFont(store.get()) : T.DEFAULT, scrollback: 5000, allowProposedApi: false,
    fontFamily: 'ui-monospace, "DejaVu Sans Mono", Menlo, Consolas, monospace',
    theme: { background: '#14171c', foreground: '#e6e8eb', cursor: '#e6e8eb', selectionBackground: '#3b4a63' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($('term'));
  const doFit = () => { try { fit.fit(); } catch {} };
  const setFont = (n) => { term.options.fontSize = n; $('fs').textContent = n; store.set(n); doFit(); };
  $('fs').textContent = term.options.fontSize;
  doFit();

  const info = await window.term.info();
  if (info) document.title = info.title;
  let live = false, waiting = false;

  term.onData((d) => { if (live) window.term.input(d); });
  term.onResize(({ cols, rows }) => { if (live) window.term.resize(cols, rows); });
  new ResizeObserver(doFit).observe($('wrap'));

  // Copy on select; Ctrl+Shift+C / Ctrl+Shift+V.
  const paste = () => window.term.clipRead().then((t) => { if (t && live) term.paste(t); }).catch(() => {});
  const copy = () => { const s = term.getSelection(); if (s) window.term.clipWrite(s); };
  let copyTimer = 0; // debounce: don't write the clipboard on every mouse-move of a drag
  term.onSelectionChange(() => { clearTimeout(copyTimer); copyTimer = setTimeout(copy, 200); });
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && e.ctrlKey && e.shiftKey) {
      if (e.code === 'KeyC') { copy(); return false; }
      if (e.code === 'KeyV') { e.preventDefault(); paste(); return false; }
      if (e.code === 'KeyA') { e.preventDefault(); term.selectAll(); return false; }
      if (e.code === 'KeyK') { e.preventDefault(); term.clear(); return false; }
    }
    if (e.type === 'keydown' && e.ctrlKey && !e.shiftKey && !e.altKey) { // font size, as in other terminals
      if (e.key === '+' || e.key === '=') { e.preventDefault(); setFont(T.stepFont(term.options.fontSize, 1)); return false; }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); setFont(T.stepFont(term.options.fontSize, -1)); return false; }
      if (e.key === '0') { e.preventDefault(); setFont(T.stepFont(term.options.fontSize, 0)); return false; }
    }
    return true;
  });

  $('bCopy').onclick = () => { copy(); term.focus(); };
  $('bPaste').onclick = () => { paste(); term.focus(); };
  $('bAll').onclick = () => { term.selectAll(); term.focus(); };
  $('bClear').onclick = () => { term.clear(); term.focus(); };
  $('bSmall').onclick = () => { setFont(T.stepFont(term.options.fontSize, -1)); term.focus(); };
  $('bBig').onclick = () => { setFont(T.stepFont(term.options.fontSize, 1)); term.focus(); };

  window.term.onData((b) => { const n = b.length; term.write(b, () => window.term.ack(n)); });
  window.term.onStatus((s) => {
    waiting = !!s.text; if (s.text) setStatus(s.text, 'wait'); else setStatus('Connected', 'on');
  });
  window.term.onEnded((x) => {
    live = false; $('re').hidden = false;
    setStatus(x.reason === 'user' ? 'Closed' : 'Session ended' + (x.message ? ': ' + x.message : ''), '');
    term.write('\r\n\x1b[90m[session ended]\x1b[0m\r\n');
  });

  async function connect() {
    waiting = false; $('re').hidden = true; setStatus('Connecting...', 'wait');
    doFit();
    const r = await window.term.open(term.cols, term.rows);
    if (!r.ok) { setStatus('Could not connect: ' + r.error, ''); $('re').hidden = false; return; }
    live = true; if (!waiting) setStatus('Connected', 'on'); term.focus();
  }
  $('re').addEventListener('click', () => { term.reset(); connect(); });
  window.addEventListener('beforeunload', () => { window.term.close(); });
  connect();
})();

'use strict';
const api = window.desktopApi;
const L = window.DesktopLogic;
const $ = (id) => document.getElementById(id);
const cv = $('cv'), ctx = cv.getContext('2d', { alpha: false });
let name = 'Device', state = 'connecting', viewOnly = false, viewOnlyForced = false, fitMode = 'fit';
let remoteW = 0, remoteH = 0, frames = 0, dirty = false, fps = 0;
let priorSecs = 0, swapMouse = false, reverseWheel = false, rttMs = -1, selDisplay = 0, reconnects = 0, lastSummary = '';
const meter = new L.RateMeter(5000);
let drawChain = Promise.resolve(), epoch = 0;

// ---- connection state pill, session timer, automatic reconnect ------------------------------------------------------
let wasConnected = false, closing = false, retryN = 0, retryT = null, timerT = null, since = 0;
const CONN_TEXT = { connecting: 'Connecting', waiting: 'Waiting for consent', connected: 'Connected', closed: 'Disconnected' };
function setConn(st) { $('conn').dataset.state = st; $('connText').textContent = CONN_TEXT[st] || st; }
const pad = (n) => String(n).padStart(2, '0');
function tick() { const s = Math.floor((Date.now() - since) / 1000); $('timer').textContent = (s >= 3600 ? pad(Math.floor(s / 3600)) + ':' : '') + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60); }
function startTimer() { if (timerT) return; since = Date.now(); tick(); $('timer').hidden = false; timerT = setInterval(tick, 1000); }
function stopTimer() { if (timerT) { clearInterval(timerT); timerT = null; } }
// An unexpected drop of a session that was working is retried 3 times (2 s, 5 s, 10 s). A refusal (consent denied, no rights) is not retried.
const NO_RETRY = /launch again|denied|refus|declin|rights|not allowed|not signed in/i;
function stopRetry() { if (retryT) { clearInterval(retryT); retryT = null; } $('bRetryCancel').hidden = true; }
function scheduleRetry(detail) {
  if (retryN >= 3 || NO_RETRY.test(detail)) return;
  const wait = [2, 5, 10][retryN]; let left = wait; retryN++; const n = retryN;
  const show = () => overlay(`Disconnected${detail ? ': ' + detail : ''}. Reconnecting in ${left} s (attempt ${n} of 3)...`, true);
  show(); $('bRetryCancel').hidden = false;
  retryT = setInterval(() => { left--; if (left <= 0) { stopRetry(); reconnectNow(); } else show(); }, 1000);
}
function reconnectNow() { stopRetry(); reconnects++; overlay('Connecting...'); remoteW = 0; api.reconnect(); }

// ---- clipboard sync indicator -------------------------------------------------------------------------------------------
let clipOn = false, clipAllowed = true, clipNote = '';
function renderClipInd() {
  const b = $('bClipInd'); b.hidden = !clipAllowed; b.setAttribute('aria-pressed', String(clipOn));
  b.classList.toggle('err', clipOn && /^!/.test(clipNote));
  b.textContent = 'Clipboard sync: ' + (clipOn ? 'on' : 'off') + (clipOn && clipNote ? ' (' + clipNote.replace(/^!/, '') + ')' : '');
  $('cClipAuto').checked = clipOn;
}
function setClipMode(on) { clipOn = !!on; clipNote = ''; clipLast = ''; renderClipInd(); }
const hhmm = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
let clipProblem = false;
let clipLast = ''; // the last finished note ("sent 14:02"); "syncing" is shown over it and a no-op returns to it
function clipEvent(ev) {
  if (ev.auto) { // automatic sync: the indicator says what happened; only a problem also goes to the status line (a toast per paste would be noise)
    if (ev.phase === 'start') { clipNote = 'syncing'; }
    else if (ev.phase === 'skip') { clipNote = clipLast; }
    else if (ev.ok) { clipLast = clipNote = (ev.dir === 'send' ? 'sent ' : 'received ') + hhmm(); } // the next success also clears an earlier "problem"
    else { clipLast = clipNote = '!problem' + (ev.short ? ': ' + String(ev.short).slice(0, 40) : ''); clipProblem = true; status(ev.error || 'Clipboard sync failed', true); $('bClipInd').title = ev.error || 'Clipboard sync problem'; }
    if (ev.ok && !ev.phase && clipProblem) { clipProblem = false; status(''); $('bClipInd').title = 'Clipboard sync'; } // recovered: clear the problem text
    renderClipInd(); return;
  }
  if (ev.ok) toast(ev.dir === 'send' ? `Clipboard sent (${ev.chars} characters)` : `Clipboard received (${ev.chars} characters)`);
  else { toast(ev.error || 'Clipboard sync failed', true); status(ev.error || 'Clipboard sync failed', true); }
}

// ---- title / fps ----------------------------------------------------------------------------------------------
function setTitle() {
  const label = state === 'connected' ? `Connected  fps:${fps}` : state === 'waiting' ? 'Waiting for user consent' : state === 'closed' ? 'Disconnected' : 'Connecting';
  document.title = `${name} ${label}`;
}
// Cheap always-on counters, read by test/perf-desktop.js through window.__perf. The per-sample arrays are only filled when a test sets __perf.detail.
const perf = window.__perf = { detail: false, tiles: 0, bytes: 0, drawn: 0, stale: 0, pending: 0, maxPending: 0, decodeMs: 0, drawMs: 0, frames: 0, latMax: 0, lat: [], transit: [] };
let oldestUndrawn = 0, rafQueued = false;
// A frame is only requested while something was drawn since the last one. (A permanent requestAnimationFrame loop kept an idle,
// static session at about 2% renderer CPU plus GPU wakeups; see docs/PERFORMANCE.md.)
function frame() {
  rafQueued = false;
  if (!dirty) return;
  frames++; dirty = false; perf.frames++;
  const l = performance.now() - oldestUndrawn; if (l > perf.latMax) perf.latMax = l; if (perf.detail && perf.lat.length < 20000) perf.lat.push(l); oldestUndrawn = 0;
}
function markDirty(t0) { if (!oldestUndrawn) oldestUndrawn = t0; dirty = true; if (!rafQueued) { rafQueued = true; requestAnimationFrame(frame); } }
let shownFps = -1, shownState = '';
setInterval(() => { fps = frames; frames = 0; if (fps !== shownFps || state !== shownState) { shownFps = fps; shownState = state; setTitle(); } }, 1000);

// ---- overlay / status -----------------------------------------------------------------------------------------
function overlay(text, retry) { $('overlay').hidden = !text; $('ovText').textContent = text || ''; $('bRetry').hidden = !retry; if (!text || !/^Disconnected/.test(text)) $('ovSummary').hidden = true; }
let toastT;
function toast(text, err) { const t = $('toast'); t.textContent = text; t.className = err ? 'err' : ''; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, err ? 9000 : 3500); }
function status(text, err) { const s = $('status'); s.textContent = text || ''; s.className = err ? 'err' : ''; s.title = text || ''; }

// ---- drawing: tiles decode concurrently but draw strictly in arrival order -------------------------------------
function resetCanvas(w, h) {
  epoch++; remoteW = w; remoteH = h; cv.width = w; cv.height = h; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h); layout();
}
const MIMES = ['image/jpeg', 'image/png', 'image/webp'];
// A batch of tiles (one IPC message). All bitmaps are decoded in parallel, then drawn in arrival order in one synchronous run and
// acknowledged to main with ONE message, so main can pause the tunnel when we fall behind (drawn, stale or undecodable all count).
function drawTiles(ev) {
  const my = epoch, t0 = performance.now(), n = ev.n, meta = ev.meta;
  perf.tiles += n; perf.bytes += ev.data.length; perf.pending += n; if (perf.pending > perf.maxPending) perf.maxPending = perf.pending;
  if (ev.ts && perf.detail && perf.transit.length < 20000) perf.transit.push(Date.now() - ev.ts);
  const ps = new Array(n); let off = 0;
  for (let i = 0; i < n; i++) { const len = meta[i * 4 + 3]; ps[i] = createImageBitmap(new Blob([ev.data.subarray(off, off + len)], { type: MIMES[meta[i * 4 + 2]] || 'image/jpeg' })).catch(() => null); off += len; }
  const all = Promise.all(ps); all.then(() => { perf.decodeMs += performance.now() - t0; });
  drawChain = drawChain.then(() => all).then((bmps) => {
    try {
      const d0 = performance.now(); let drawn = 0;
      for (let i = 0; i < n; i++) { const bmp = bmps[i]; if (!bmp) continue; if (my === epoch) { ctx.drawImage(bmp, meta[i * 4], meta[i * 4 + 1]); drawn++; } else perf.stale++; bmp.close(); }
      if (drawn) { perf.drawMs += performance.now() - d0; perf.drawn += drawn; markDirty(t0); }
    } finally { perf.pending -= n; api.tileAck(n); }
  }).catch(() => { perf.pending -= n; api.tileAck(n); });
}
function layout() {
  if (!remoteW) return;
  const st = $('stage');
  const z = L.zoomSize(fitMode, remoteW, remoteH, st.clientWidth, st.clientHeight);
  cv.style.width = z.w + 'px'; cv.style.height = z.h + 'px';
  st.style.alignItems = z.scroll ? 'flex-start' : 'center'; st.style.justifyContent = z.scroll ? 'flex-start' : 'center';
}
window.addEventListener('resize', layout);
new ResizeObserver(() => layout()).observe($('stage')); // the stage also changes size without a window resize (notify banner shown or dismissed)

// ---- events from main -----------------------------------------------------------------------------------------
api.onEvent((ev) => {
  switch (ev.t) {
    case 'state':
      state = ev.state; setTitle(); setConn(ev.state);
      if (ev.state === 'connected') { stopRetry(); startTimer(); overlay(remoteW ? '' : 'Waiting for the first frame...'); }
      else if (ev.state === 'waiting') overlay('Waiting for the user at the device to accept the connection...');
      else if (ev.state === 'closed') {
        const wasLive = timerT !== null; rttMs = -1; renderRtt();
        if (wasLive) { showSummary(); priorSecs = sessionSecs(); }
        stopTimer(); const revivable = !/launch again from Rivet/i.test(ev.detail || ''); // an expired launch session cannot be revived here
        overlay('Disconnected' + (ev.detail ? ': ' + ev.detail : ''), revivable);
        if (wasLive) { $('ovSummary').textContent = lastSummary; $('ovSummary').hidden = false; }
        if (revivable && wasConnected && !closing) scheduleRetry(ev.detail || '');
      }
      else overlay('Connecting...');
      break;
    case 'screen': resetCanvas(ev.w, ev.h); overlay(''); wasConnected = true; retryN = 0; cv.focus(); break;
    case 'tiles': drawTiles(ev); break;
    case 'displays': {
      const sel = $('sDisplay'); const list = ev.displays || []; selDisplay = ev.selected;
      sel.hidden = list.length < 2; sel.textContent = '';
      for (const d of list) { const o = document.createElement('option'); o.value = String(d); o.textContent = L.displayLabel(d, ev.geometry); if (d === ev.selected) o.selected = true; sel.appendChild(o); }
      break;
    }
    case 'rtt': rttMs = Number(ev.ms); renderRtt(); break;
    case 'message': status(ev.text); break;
    case 'consent': overlay(ev.text || 'Waiting for the user at the device to accept the connection...'); break;
    case 'inputlock': $('bLock').setAttribute('aria-pressed', String(!!ev.locked)); break;
    case 'viewonly': setViewOnly(ev.on, ev.forced); break;
    case 'fullscreen': $('bFull').setAttribute('aria-pressed', String(ev.on)); break;
    case 'clipmode': setClipMode(ev.on); break;
    case 'typed': toast(`Typed ${ev.chars} character${ev.chars === 1 ? '' : 's'} on the device`); break;
    case 'dropped': toast(`Sending ${ev.count} dropped item${ev.count === 1 ? '' : 's'} to the device...`); $('drop').hidden = true; $('xfer').hidden = false; break;
    case 'dropfail': toast(ev.text || 'Could not send the files.', true); status(ev.text || 'Could not send the files.', true); $('drop').hidden = true; break;
    case 'xfer': xferUpdate(ev.job); break;
    case 'dropdest': xdest = ev.dest; $('xferDest').textContent = 'Saved on the device in ' + ev.dest; $('xferDest').hidden = false; break;
    case 'clip': clipEvent(ev); break;
  }
});

// ---- input ----------------------------------------------------------------------------------------------------
function remotePos(e) {
  const r = cv.getBoundingClientRect();
  // Clamped: a button released outside the canvas must land on the nearest remote edge pixel, not at (0,y) or off-screen.
  const cl = (v, n) => Math.max(0, Math.min(n - 1, v));
  return { x: cl(Math.floor(((e.clientX - r.left) * cv.width) / (r.width || 1)), cv.width), y: cl(Math.floor(((e.clientY - r.top) * cv.height) / (r.height || 1)), cv.height) };
}
const btnName = (b) => { const n = b === 0 ? 'left' : b === 1 ? 'middle' : b === 2 ? 'right' : null; return n && L.swapButton(n, swapMouse); };
let pendingMove = null, moveQueued = false;
cv.addEventListener('mousemove', (e) => {
  if (viewOnly) return; pendingMove = remotePos(e);
  if (moveQueued) return; moveQueued = true;
  requestAnimationFrame(() => { moveQueued = false; const p = pendingMove; pendingMove = null; if (p) api.mouse({ kind: 'move', x: p.x, y: p.y }); });
});
cv.addEventListener('mousedown', (e) => { cv.focus(); if (viewOnly) return; const b = btnName(e.button); if (!b) return; const p = remotePos(e); api.mouse({ kind: 'down', x: p.x, y: p.y, button: b }); e.preventDefault(); });
window.addEventListener('mouseup', (e) => { if (viewOnly) return; const b = btnName(e.button); if (!b) return; const p = remotePos(e); api.mouse({ kind: 'up', x: p.x, y: p.y, button: b }); });
cv.addEventListener('wheel', (e) => {
  e.preventDefault(); if (viewOnly) return;
  const p = remotePos(e); const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
  const delta = L.wheelDelta(Math.max(-1440, Math.min(1440, Math.round(-e.deltaY * unit * 3.6))), reverseWheel);
  if (delta) api.mouse({ kind: 'wheel', x: p.x, y: p.y, delta });
}, { passive: false });
cv.addEventListener('contextmenu', (e) => e.preventDefault());

function sendKey(e, down) {
  if (viewOnly || document.activeElement !== cv) return;
  if (e.key === 'Dead' || e.isComposing) return;
  e.preventDefault(); e.stopPropagation();
  if (e.repeat && !down) return;
  api.key({ code: e.code, key: e.key, down, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey, altGr: !!(e.getModifierState && e.getModifierState('AltGraph')) });
}
// Local shortcuts. They are checked first and never reach the device. Ctrl+Alt+Shift is also what AltGr+Shift reports on some layouts;
// only these four letters are taken, everything else on that layer still goes to the device.
function shortcut(e) {
  if (e.key === 'Escape' && menus.some(([, p]) => !$(p).hidden)) { closeMenus(); return true; } // Esc closes an open menu; with none open it goes to the device
  if (e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey && ['KeyF', 'KeyD', 'KeyC'].includes(e.code)) {
    if (e.repeat) return true;
    api.releaseKeys();
    if (e.code === 'KeyF') { api.setFullscreen($('bFull').getAttribute('aria-pressed') !== 'true'); return true; }
    if (e.code === 'KeyD') { $('bDisc').click(); return true; }
    if (e.code === 'KeyC' && clipAllowed) { api.clipAuto(!clipOn); return true; }
  }
  if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'KeyV') { if (e.repeat) return true; api.releaseKeys(); api.pasteType(); return true; } // the device already saw Ctrl and Shift go down: release them first or the typed text would arrive as shortcuts
  return false;
}
window.addEventListener('keydown', (e) => { if (shortcut(e)) { e.preventDefault(); e.stopPropagation(); return; } sendKey(e, true); }, true);
window.addEventListener('keyup', (e) => { if (e.ctrlKey && e.shiftKey && ['KeyF', 'KeyD', 'KeyC', 'KeyV'].includes(e.code) && (e.altKey || e.code === 'KeyV')) return; sendKey(e, false); }, true);
window.addEventListener('blur', () => api.releaseKeys());

// ---- toolbar --------------------------------------------------------------------------------------------------
function setViewOnly(on, forced) {
  viewOnly = on; viewOnlyForced = !!forced; const b = $('bView');
  b.setAttribute('aria-pressed', String(on)); b.disabled = viewOnlyForced; $('viewBadge').hidden = !on; for (const id of ['bKeys', 'bTypeGo', 'bCad']) $(id).disabled = on; b.title = forced ? 'Your rights on this device are view only' : b.title;
  if (on) api.releaseKeys();
}
$('bView').onclick = () => api.setViewOnly(!viewOnly);
$('bLock').onclick = () => api.setInputLock($('bLock').getAttribute('aria-pressed') !== 'true');
$('bCad').onclick = () => { if (!viewOnly) api.ctrlAltDel(); };
$('bFull').onclick = () => api.setFullscreen($('bFull').getAttribute('aria-pressed') !== 'true');
$('bRetry').onclick = reconnectNow;
$('bRetryCancel').onclick = () => { stopRetry(); retryN = 3; overlay($('ovText').textContent.replace(/\. Reconnecting in.*$/, ''), true); };
$('bDisc').onclick = () => { closing = true; api.disconnect(); setTimeout(() => { closing = false; }, 1500); }; // a cancelled close (running transfer kept) must not leave auto reconnect off
$('bPasteType').onclick = () => { api.pasteType(); closeMenus(); };
$('bClipInd').onclick = () => api.clipAuto(!clipOn);
$('sDisplay').onchange = (e) => api.setDisplay(Number(e.target.value));
$('bClipSend').onclick = () => { status('Sending clipboard...'); api.clipSend(); closeMenus(); };
$('bClipGet').onclick = () => { status('Fetching device clipboard...'); api.clipGet(); closeMenus(); };
$('cClipAuto').onchange = (e) => api.clipAuto(e.target.checked);
clipAllowed = false; renderClipInd(); // until main says what this window may do

const menus = [['bKeys', 'pKeys'], ['bClip', 'pClip'], ['bType', 'pType'], ['bKbd', 'pKbd'], ['bDet', 'pDet'], ['bSet', 'pSet'], ['bHelp', 'pHelp']];
function hideMenus() { for (const [b, p] of menus) { $(p).hidden = true; $(b).setAttribute('aria-expanded', 'false'); } }
function closeMenus() { hideMenus(); cv.focus(); }
for (const [b, p] of menus) $(b).onclick = (e) => { e.stopPropagation(); const open = $(p).hidden; hideMenus(); $(p).hidden = !open; $(b).setAttribute('aria-expanded', String(open)); if (open && p === 'pDet') renderDetails(); if (open && p === 'pType') $('tText').focus(); };
document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) hideMenus(); });

// ---- settings: sent to the device and remembered per device (main stores only these validated fields) -----------------------
function currentView() {
  return { preset: $('sPreset').value, quality: Number($('rQ').value), scalePct: Number($('rS').value), timer: Number($('sT').value), type: Number($('sE').value), zoom: fitMode, swapMouse, reverseWheel };
}
function saveView() { api.saveView(currentView()); }
function pushSettings() {
  $('oQ').textContent = $('rQ').value; $('oS').textContent = $('rS').value;
  api.setSettings({ type: Number($('sE').value), quality: Number($('rQ').value), scalePct: Number($('rS').value), timer: Number($('sT').value) });
  saveView();
}
function applyView(v) {
  if (!v) return;
  $('sPreset').value = v.preset; $('rQ').value = v.quality; $('rS').value = v.scalePct; $('sT').value = String(v.timer); $('sE').value = String(v.type);
  $('oQ').textContent = v.quality; $('oS').textContent = v.scalePct;
  fitMode = v.zoom || 'fit'; $('sFit').value = fitMode; swapMouse = !!v.swapMouse; reverseWheel = !!v.reverseWheel; $('cSwap').checked = swapMouse; $('cRev').checked = reverseWheel; layout();
}
for (const id of ['rQ', 'rS', 'sT', 'sE']) $(id).onchange = () => { $('sPreset').value = 'custom'; pushSettings(); };
const PRESETS = { low: { q: 20, s: 50, t: '100' }, bal: { q: 40, s: 100, t: '50' }, sharp: { q: 75, s: 100, t: '50' } };
$('sPreset').onchange = (e) => { const p = PRESETS[e.target.value]; if (!p) { saveView(); return; } $('rQ').value = p.q; $('rS').value = p.s; $('sT').value = p.t; pushSettings(); };
$('rQ').oninput = () => { $('oQ').textContent = $('rQ').value; }; $('rS').oninput = () => { $('oS').textContent = $('rS').value; };
$('sFit').onchange = (e) => { fitMode = e.target.value; layout(); saveView(); };
$('cSwap').onchange = (e) => { swapMouse = e.target.checked; saveView(); };
$('cRev').onchange = (e) => { reverseWheel = e.target.checked; saveView(); };
$('bRefresh').onclick = () => { api.refresh(); closeMenus(); };

// On-screen keyboard stub: sends physical key codes through the same path as the real keyboard.
const KEYS = [['Esc', 'Escape', 'Escape'], ['Tab', 'Tab', 'Tab'], ['Win', 'MetaLeft', 'Meta'], ['Ctrl', 'ControlLeft', 'Control'], ['Alt', 'AltLeft', 'Alt'], ['Shift', 'ShiftLeft', 'Shift'], ['Del', 'Delete', 'Delete'], ['Home', 'Home', 'Home'], ['End', 'End', 'End'], ['PgUp', 'PageUp', 'PageUp'], ['PgDn', 'PageDown', 'PageDown'], ['Left', 'ArrowLeft', 'ArrowLeft'], ['Up', 'ArrowUp', 'ArrowUp'], ['Down', 'ArrowDown', 'ArrowDown'], ['Right', 'ArrowRight', 'ArrowRight']];
for (let i = 1; i <= 12; i++) KEYS.push(['F' + i, 'F' + i, 'F' + i]);
const held = new Set();
for (const [label, code, key] of KEYS) {
  const b = document.createElement('button'); b.textContent = label;
  const modifier = /^(Control|Alt|Shift|Meta)/.test(code);
  b.onclick = () => {
    if (viewOnly) return;
    if (modifier) { const on = !held.has(code); on ? held.add(code) : held.delete(code); b.setAttribute('aria-pressed', String(on)); api.key({ code, key, down: on, ctrl: false, alt: false, meta: false }); }
    else { api.key({ code, key, down: true, ctrl: false, alt: false, meta: false }); api.key({ code, key, down: false, ctrl: false, alt: false, meta: false }); }
  };
  $('keys').appendChild(b);
}

// ---- special keys menu (the chords come from main, so the list and the wire format live in one place: src/desktop/specialkeys.ts) ---------------
function buildKeys(combos) {
  const root = $('pKeys'); root.textContent = '';
  const add = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.setAttribute('role', 'menuitem'); b.onclick = () => { if (!viewOnly) fn(); closeMenus(); }; root.appendChild(b); };
  const head = (t) => { const d = document.createElement('div'); d.className = 'grp'; d.textContent = t; root.appendChild(d); };
  head('System'); add('Ctrl+Alt+Del', () => api.ctrlAltDel());
  const groups = [['system', null], ['window', 'Windows and tasks'], ['keys', 'Single keys']];
  for (const [g, title] of groups) {
    const list = (combos || []).filter((c) => c.group === g); if (!list.length) continue;
    if (title) head(title);
    for (const c of list) add(c.label, () => api.combo(c.id));
  }
}

// ---- type text (a typed-in box; unrelated to the clipboard, so it needs no clipboard permission) ------------------------------------
$('tText').oninput = () => { $('tCount').textContent = $('tText').value.length + ' / 2000'; };
$('bTypeGo').onclick = () => {
  const t = $('tText').value; if (!t || viewOnly) return;
  api.typeText(t.replace(/\r\n?/g, '\n')); toast(`Typing ${t.length} character${t.length === 1 ? '' : 's'} on the device...`); closeMenus();
};

// ---- screenshot of the remote screen (saved through a native save dialog in main; nothing is logged) ----------------------------------
$('bShot').onclick = () => {
  if (!remoteW) { toast('There is no screen to capture yet.', true); return; }
  cv.toBlob(async (blob) => {
    try {
      if (!blob) { toast('Could not capture the screen.', true); return; }
      const r = await api.screenshot(await blob.arrayBuffer());
      if (r && r.ok) toast('Screenshot saved' + (r.name ? ' (' + r.name + ')' : ''));
      else if (r && !r.canceled) toast(r.error || 'Could not save the screenshot.', true);
    } catch { toast('Could not save the screenshot.', true); }
  }, 'image/png');
};

// ---- connection details, round trip, session summary ------------------------------------------------------------------------------
function renderRtt() { const r = $('rtt'); r.hidden = !(rttMs >= 0); r.textContent = rttMs >= 0 ? rttMs + ' ms' : ''; }
function sessionSecs() { return priorSecs + (since && timerT ? (Date.now() - since) / 1000 : 0); }
function filesCount() { const all = [...xjobs.values()]; return { sent: all.filter((x) => x.state === 'done').length, failed: all.filter((x) => x.state === 'failed').length }; }
function showSummary() { const f = filesCount(); lastSummary = L.summarizeSession({ secs: sessionSecs(), bytes: perf.bytes, reconnects, filesSent: f.sent, filesFailed: f.failed }); }
function renderDetails() {
  const dl = $('detList'); if ($('pDet').hidden) return; dl.textContent = '';
  const encs = { 1: 'JPEG', 2: 'PNG', 4: 'WebP' }, fpsMax = { 100: 10, 50: 20, 33: 30, 20: 50 };
  const z = remoteW ? L.zoomSize(fitMode, remoteW, remoteH, $('stage').clientWidth, $('stage').clientHeight) : null;
  const rows = [
    ['State', $('connText').textContent],
    ['Remote screen', remoteW ? remoteW + ' x ' + remoteH : 'not known yet'],
    ['Shown at', z ? z.w + ' x ' + z.h + ' (' + Math.round((z.w / remoteW) * 100) + '%)' : '-'],
    ['Display', $('sDisplay').hidden ? 'Single display' : L.displayLabel(selDisplay, null)],
    ['Frame rate', fps + ' fps'],
    ['Bitrate', L.fmtRate(meter.rate())],
    ['Received', L.fmtBytes(perf.bytes)],
    ['Round trip', rttMs >= 0 ? rttMs + ' ms' : 'not measured'],
    ['Encoding', (encs[Number($('sE').value)] || '?') + ', quality ' + $('rQ').value + ', ' + $('rS').value + '% scale, up to ' + (fpsMax[Number($('sT').value)] || '?') + ' fps'],
    ['Connected for', timerT ? L.fmtDuration(sessionSecs()) : '-'],
  ];
  for (const [k, v] of rows) { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; dl.append(dt, dd); }
}
setInterval(() => { meter.push(Date.now(), perf.bytes); renderDetails(); }, 1000);

// ---- file transfer list (progress and Cancel for dropped files) ---------------------------------------------------
const fmt = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B');
const xjobs = new Map(); let xdest = '';
function xferUpdate(j) {
  if (!j || typeof j.id !== 'number') return;
  xjobs.set(j.id, j); $('xfer').hidden = false;
  let row = document.getElementById('xr' + j.id);
  if (!row) { row = document.createElement('div'); row.id = 'xr' + j.id; row.innerHTML = '<span class="n"></span><span class="s"></span><progress max="1" value="0"></progress>'; $('xferRows').appendChild(row); }
  row.className = 'xr ' + j.state;
  row.children[0].textContent = j.name; row.children[0].title = j.name;
  const pct = j.size > 0 ? Math.min(1, j.transferred / j.size) : (j.state === 'done' ? 1 : 0);
  row.children[1].textContent = j.state === 'running' ? `${Math.round(pct * 100)}% of ${fmt(j.size)}` : j.state === 'queued' ? 'waiting' : j.state === 'done' ? `sent (${fmt(j.size)})` : j.state === 'cancelled' ? 'cancelled' : j.state === 'skipped' ? 'skipped' : (j.error || 'failed');
  row.children[1].title = row.children[1].textContent;
  row.children[2].value = pct; row.children[2].hidden = !(j.state === 'running' || j.state === 'queued');
  const all = [...xjobs.values()], live = all.filter((x) => x.state === 'running' || x.state === 'queued').length;
  $('xferTitle').textContent = live ? `Sending files (${live} left)` : `File transfer finished (${all.filter((x) => x.state === 'done').length} of ${all.length} sent)`;
  $('xferCancel').disabled = !live;
}
$('xferCancel').onclick = () => api.cancelTransfers();
$('xferClose').onclick = () => { $('xfer').hidden = true; cv.focus(); };

// ---- what this session may do (set from main; launch sessions can be narrower than direct mode) ------------------------------------
let filesAllowed = true;
function applyCaps(caps) {
  if (!caps) return;
  $('mClip').hidden = !caps.clipboard; clipAllowed = !!caps.clipboard; renderClipInd();
  filesAllowed = !!caps.files;
  $('drop').classList.toggle('off', !filesAllowed);
  $('dropText').textContent = filesAllowed ? 'Drop files or folders to send them to the device' : 'File transfer is not enabled for this session';
}

// ---- drag and drop visuals (the preload owns the actual drop and path extraction) ------------------------------
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer && e.dataTransfer.types.includes('Files')) { dragDepth++; $('drop').hidden = false; } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop').hidden = true; });
window.addEventListener('drop', () => { dragDepth = 0; $('drop').hidden = true; });

api.ready().then((info) => {
  if (!info) return; name = String(info.name || 'Device'); setTitle(); applyCaps(info.caps); setClipMode(!!info.clipAuto); setViewOnly(!!info.viewOnly, !!info.forced); buildKeys(info.combos); applyView(info.view);
});

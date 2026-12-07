'use strict';
const api = window.desktopApi;
const $ = (id) => document.getElementById(id);
const cv = $('cv'), ctx = cv.getContext('2d', { alpha: false });
let name = 'Device', state = 'connecting', viewOnly = false, viewOnlyForced = false, fitMode = 'fit';
let remoteW = 0, remoteH = 0, frames = 0, dirty = false, fps = 0;
let drawChain = Promise.resolve(), epoch = 0;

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
function overlay(text, retry) { $('overlay').hidden = !text; $('ovText').textContent = text || ''; $('bRetry').hidden = !retry; }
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
  if (fitMode === 'actual') { cv.style.width = remoteW + 'px'; cv.style.height = remoteH + 'px'; st.style.alignItems = 'flex-start'; st.style.justifyContent = 'flex-start'; return; }
  st.style.alignItems = 'center'; st.style.justifyContent = 'center';
  const k = Math.min(st.clientWidth / remoteW, st.clientHeight / remoteH);
  cv.style.width = Math.max(1, Math.floor(remoteW * k)) + 'px'; cv.style.height = Math.max(1, Math.floor(remoteH * k)) + 'px';
}
window.addEventListener('resize', layout);
new ResizeObserver(() => layout()).observe($('stage')); // the stage also changes size without a window resize (notify banner shown or dismissed)

// ---- events from main -----------------------------------------------------------------------------------------
api.onEvent((ev) => {
  switch (ev.t) {
    case 'state':
      state = ev.state; setTitle();
      if (ev.state === 'connected') overlay(remoteW ? '' : 'Waiting for the first frame...');
      else if (ev.state === 'waiting') overlay('Waiting for the user at the device to accept the connection...');
      else if (ev.state === 'closed') overlay('Disconnected' + (ev.detail ? ': ' + ev.detail : ''), !/launch again from Rivet/i.test(ev.detail || '')); // an expired launch session cannot be revived here
      else overlay('Connecting...');
      break;
    case 'screen': resetCanvas(ev.w, ev.h); overlay(''); cv.focus(); break;
    case 'tiles': drawTiles(ev); break;
    case 'displays': {
      const sel = $('sDisplay'); const list = ev.displays || [];
      sel.hidden = list.length < 2; sel.textContent = '';
      for (const d of list) { const o = document.createElement('option'); o.value = String(d); o.textContent = d === 65535 ? 'All displays' : 'Display ' + d; if (d === ev.selected) o.selected = true; sel.appendChild(o); }
      break;
    }
    case 'message': status(ev.text); break;
    case 'consent': overlay(ev.text || 'Waiting for the user at the device to accept the connection...'); break;
    case 'inputlock': $('bLock').setAttribute('aria-pressed', String(!!ev.locked)); break;
    case 'viewonly': setViewOnly(ev.on, ev.forced); break;
    case 'fullscreen': $('bFull').setAttribute('aria-pressed', String(ev.on)); break;
    case 'dropped': toast(`Sending ${ev.count} dropped item${ev.count === 1 ? '' : 's'} to the device...`); $('drop').hidden = true; $('xfer').hidden = false; break;
    case 'dropfail': toast(ev.text || 'Could not send the files.', true); status(ev.text || 'Could not send the files.', true); $('drop').hidden = true; break;
    case 'xfer': xferUpdate(ev.job); break;
    case 'clip':
      if (ev.ok) toast(ev.dir === 'send' ? `Clipboard sent (${ev.chars} characters)` : `Clipboard received (${ev.chars} characters)`);
      else { toast(ev.error || 'Clipboard sync failed', true); status(ev.error || 'Clipboard sync failed', true); }
      break;
  }
});

// ---- input ----------------------------------------------------------------------------------------------------
function remotePos(e) {
  const r = cv.getBoundingClientRect();
  // Clamped: a button released outside the canvas must land on the nearest remote edge pixel, not at (0,y) or off-screen.
  const cl = (v, n) => Math.max(0, Math.min(n - 1, v));
  return { x: cl(Math.floor(((e.clientX - r.left) * cv.width) / (r.width || 1)), cv.width), y: cl(Math.floor(((e.clientY - r.top) * cv.height) / (r.height || 1)), cv.height) };
}
const btnName = (b) => (b === 0 ? 'left' : b === 1 ? 'middle' : b === 2 ? 'right' : null);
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
  const delta = Math.max(-1440, Math.min(1440, Math.round(-e.deltaY * unit * 3.6)));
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
window.addEventListener('keydown', (e) => sendKey(e, true), true);
window.addEventListener('keyup', (e) => sendKey(e, false), true);
window.addEventListener('blur', () => api.releaseKeys());

// ---- toolbar --------------------------------------------------------------------------------------------------
function setViewOnly(on, forced) {
  viewOnly = on; viewOnlyForced = !!forced; const b = $('bView');
  b.setAttribute('aria-pressed', String(on)); b.disabled = viewOnlyForced; b.title = forced ? 'Your rights on this device are view only' : b.title;
  if (on) api.releaseKeys();
}
$('bView').onclick = () => api.setViewOnly(!viewOnly);
$('bLock').onclick = () => api.setInputLock($('bLock').getAttribute('aria-pressed') !== 'true');
$('bCad').onclick = () => { if (!viewOnly) api.ctrlAltDel(); };
$('bFull').onclick = () => api.setFullscreen($('bFull').getAttribute('aria-pressed') !== 'true');
$('bRetry').onclick = () => { overlay('Connecting...'); remoteW = 0; api.reconnect(); };
$('sDisplay').onchange = (e) => api.setDisplay(Number(e.target.value));
$('bClipSend').onclick = () => { status('Sending clipboard...'); api.clipSend(); closeMenus(); };
$('bClipGet').onclick = () => { status('Fetching device clipboard...'); api.clipGet(); closeMenus(); };
$('cClipAuto').onchange = (e) => api.clipAuto(e.target.checked);

const menus = [['bClip', 'pClip'], ['bKbd', 'pKbd'], ['bSet', 'pSet']];
function closeMenus() { for (const [, p] of menus) $(p).hidden = true; cv.focus(); }
for (const [b, p] of menus) $(b).onclick = (e) => { e.stopPropagation(); const open = $(p).hidden; for (const [, q] of menus) $(q).hidden = true; $(p).hidden = !open; };
document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) for (const [, p] of menus) $(p).hidden = true; });

function pushSettings() {
  $('oQ').textContent = $('rQ').value; $('oS').textContent = $('rS').value;
  api.setSettings({ type: Number($('sE').value), quality: Number($('rQ').value), scalePct: Number($('rS').value), timer: Number($('sT').value) });
}
for (const id of ['rQ', 'rS', 'sT', 'sE']) $(id).onchange = pushSettings;
$('rQ').oninput = () => { $('oQ').textContent = $('rQ').value; }; $('rS').oninput = () => { $('oS').textContent = $('rS').value; };
$('sFit').onchange = (e) => { fitMode = e.target.value; layout(); };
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

// ---- file transfer list (progress and Cancel for dropped files) ---------------------------------------------------
const fmt = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' B');
const xjobs = new Map();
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
  $('mClip').hidden = !caps.clipboard;
  filesAllowed = !!caps.files;
  $('drop').classList.toggle('off', !filesAllowed);
  $('dropText').textContent = filesAllowed ? 'Drop files to send them to the device' : 'File transfer is not enabled for this session';
}

// ---- drag and drop visuals (the preload owns the actual drop and path extraction) ------------------------------
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer && e.dataTransfer.types.includes('Files')) { dragDepth++; $('drop').hidden = false; } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop').hidden = true; });
window.addEventListener('drop', () => { dragDepth = 0; $('drop').hidden = true; });

api.ready().then((info) => {
  if (!info) return; name = String(info.name || 'Device'); setTitle(); applyCaps(info.caps); setViewOnly(!!info.viewOnly, !!info.forced);
});

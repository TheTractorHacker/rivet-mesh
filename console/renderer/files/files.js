'use strict';
// Dual-pane file manager. All remote-supplied strings are written with textContent (never innerHTML).
const api = window.filesApi;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const DND = 'application/x-bgfiles';

const fmtSize = (n) => { if (!n) return '0 B'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + ' ' + u[i]; };
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString() : '');
const setStatus = (t, err) => { const s = $('status'); s.textContent = t || ''; s.className = err ? 'err' : ''; };

// ---- modal (confirm/prompt without window.confirm) -------------------------------------------------------------
function dialog({ title, message = '', input, buttons }) {
  return new Promise((resolve) => {
    $('mt').textContent = title; $('mm').textContent = message;
    const mi = $('mi'); mi.hidden = input === undefined; if (input !== undefined) mi.value = input;
    const mb = $('mb'); mb.replaceChildren();
    const finish = (v) => { $('modal').hidden = true; document.removeEventListener('keydown', onKey, true); resolve(v === undefined ? null : { value: v, text: mi.value }); };
    for (const b of buttons) { const x = el('button', b.danger ? 'danger' : b.plain ? 'plain' : '', b.label); x.onclick = () => finish(b.value); mb.append(x); }
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(undefined); } else if (e.key === 'Enter' && input !== undefined) { e.stopPropagation(); finish(buttons.find((b) => !b.plain).value); } };
    document.addEventListener('keydown', onKey, true);
    $('modal').hidden = false; (input !== undefined ? mi : mb.lastChild).focus(); if (input !== undefined) mi.select();
  });
}
const confirmDlg = (title, message, label) => dialog({ title, message, buttons: [{ label: 'Cancel', value: false, plain: true }, { label, value: true, danger: true }] }).then((r) => !!(r && r.value));
const promptDlg = (title, message, initial, label) => dialog({ title, message, input: initial, buttons: [{ label: 'Cancel', value: false, plain: true }, { label, value: true }] }).then((r) => (r && r.value ? r.text.trim() : null));

// ---- panes -------------------------------------------------------------------------------------------------------
function makePane(root, kind, label) {
  const S = { kind, path: null, parent: null, sep: '/', entries: [], sel: new Set(), anchor: null, loading: false };
  const isRemote = kind === 'remote';
  const be = isRemote
    ? { ls: api.remoteLs, mkdir: api.remoteMkdir, rename: api.remoteRename, del: api.remoteDelete }
    : { ls: api.localLs, mkdir: api.localMkdir, rename: api.localRename, del: api.localDelete };

  root.append(el('div', 'ptitle', label));
  const tools = el('div', 'tools'); root.append(tools);
  const mkBtn = (t, fn, title) => { const b = el('button', 'plain', t); b.title = title || t; b.onclick = fn; tools.append(b); return b; };
  const bHome = mkBtn('Home', () => S.home()), bRefresh = mkBtn('Refresh', () => S.refresh()), bUp = mkBtn('Up', () => S.up());
  const bNew = mkBtn('New folder', () => S.newFolder()), bRen = mkBtn('Rename', () => S.rename()), bDel = mkBtn('Delete', () => S.remove());
  const roots = el('select'); roots.title = 'Drives'; roots.hidden = true; tools.append(roots);
  const bar = el('div', 'pathbar'); const pin = el('input'); pin.setAttribute('aria-label', label + ' path'); pin.spellcheck = false; bar.append(pin); root.append(bar);
  const tw = el('div', 'tw'); root.append(tw);
  const tbl = el('table'); const thead = el('thead'); const hr = el('tr');
  for (const h of ['Name', 'Size', 'Last modified', 'Permissions', 'Owner']) hr.append(el('th', '', h));
  thead.append(hr); const tb = el('tbody'); tbl.append(thead, tb); tw.append(tbl);
  const empty = el('div', 'empty'); tw.append(empty);

  const join = (name) => { if (!S.path) return name.endsWith(':') ? name + '\\' : name; return S.path.endsWith(S.sep) ? S.path + name : S.path + S.sep + name; };
  const selected = () => S.entries.filter((e) => S.sel.has(e.name));
  S.selectedPaths = () => selected().map((e) => e.path || join(e.name));
  S.selectedNames = () => selected().map((e) => e.name);
  S.names = () => new Set(S.entries.map((e) => e.name));

  function syncButtons() {
    const n = S.sel.size, atRoots = S.path === '' && S.entries.some((e) => e.type === 'drive');
    bUp.disabled = S.parent === null || S.parent === undefined; bNew.disabled = atRoots; bRen.disabled = n !== 1 || atRoots; bDel.disabled = n < 1 || atRoots;
    $(isRemote ? 'recv' : 'send').disabled = n < 1;
  }
  S.syncButtons = syncButtons;

  // Big folders: building 5 cells for every entry of a 10k+ folder froze the window (and one click rebuilt them all). Above VIRT_MIN entries
  // only the rows in view (plus a buffer) are in the DOM, between two spacer rows that keep the scroll height. Rows are single-line and uniform.
  const VIRT_MIN = 400, BUF = 15;
  let rowH = 0, vFirst = -1, vLast = -1, virtual = false;
  const rowOf = (e) => {
    const tr = el('tr', (e.type !== 'file' ? 'dir ' : '') + (S.sel.has(e.name) ? 'sel' : ''));
    tr.draggable = true; tr.dataset.name = e.name;
    const c0 = el('td'); c0.append(el('span', 'ic', e.type === 'drive' ? '⛁' : e.type === 'dir' ? '▸' : '·'), document.createTextNode(e.name)); c0.title = e.name;
    tr.append(c0, el('td', 'num', e.type === 'file' ? fmtSize(e.size) : e.type === 'drive' && e.size ? fmtSize(e.size) : ''), el('td', '', fmtDate(e.mtime)), el('td', '', e.mode || '-'), el('td', '', e.owner || '-'));
    return tr;
  };
  const spacer = (h) => { const tr = el('tr', 'sp'), td = el('td'); td.colSpan = 5; td.style.cssText = `height:${h}px;padding:0;border:0`; tr.append(td); return tr; };
  function paintWindow(force) {
    const total = S.entries.length;
    if (!rowH) { tb.replaceChildren(rowOf(S.entries[0])); rowH = tb.firstChild.getBoundingClientRect().height || 25; vFirst = -1; }
    const head = tbl.tHead.offsetHeight, top = Math.max(0, tw.scrollTop - head), vh = tw.clientHeight || 600;
    const first = Math.max(0, Math.floor(top / rowH) - BUF), last = Math.min(total, Math.ceil((top + vh) / rowH) + BUF);
    if (!force && first === vFirst && last === vLast) return;
    vFirst = first; vLast = last;
    const nodes = [spacer(first * rowH)];
    for (let k = first; k < last; k++) nodes.push(rowOf(S.entries[k]));
    nodes.push(spacer((total - last) * rowH));
    tb.replaceChildren(...nodes);
  }
  let scrollQueued = false;
  tw.addEventListener('scroll', () => { if (!virtual || scrollQueued) return; scrollQueued = true; requestAnimationFrame(() => { scrollQueued = false; if (virtual) paintWindow(false); }); });
  new ResizeObserver(() => { if (virtual) paintWindow(false); }).observe(tw); // the window grew: more rows are in view
  // Selection changes touch only the rows that exist.
  S.paintSel = () => { for (const tr of tb.children) if (tr.dataset.name !== undefined) tr.classList.toggle('sel', S.sel.has(tr.dataset.name)); };

  function render() {
    virtual = S.entries.length > VIRT_MIN;
    if (virtual) paintWindow(true);
    else tb.replaceChildren(...S.entries.map(rowOf));
    empty.textContent = S.entries.length ? '' : (S.loading ? 'Loading...' : 'This folder is empty'); empty.hidden = S.entries.length > 0 ? true : false;
    syncButtons();
  }

  async function load(path, keepSel) {
    S.loading = true; setStatus('');
    const r = await be.ls(path);
    S.loading = false;
    if (!r.ok) { setStatus(`${label}: ${r.error}`, true); render(); return false; }
    const prev = keepSel ? S.sel : new Set();
    if (r.path !== S.path) { tw.scrollTop = 0; vFirst = vLast = -1; }
    S.path = r.path; S.parent = r.parent; S.sep = r.sep || (/^[A-Za-z]:|\\/.test(r.path) ? '\\' : '/'); S.entries = r.entries;
    const have = new Set(S.entries.map((e) => e.name)); S.sel = new Set([...prev].filter((n) => have.has(n))); S.anchor = null;
    pin.value = S.path;
    render(); return true;
  }
  S.load = load;
  S.refresh = () => load(S.path, true);
  S.up = () => { if (S.parent !== null && S.parent !== undefined) load(S.parent); };
  S.home = () => (isRemote ? load(S.winRemote ? '' : '/') : api.localHome().then((r) => (r.ok ? load(r.path) : setStatus(r.error, true))));
  S.open = (e) => { if (e.type === 'dir' || e.type === 'drive') load(e.path || join(e.name)); };

  S.newFolder = async () => {
    const name = await promptDlg('New folder', `Create a folder in ${S.path}`, 'New folder', 'Create'); if (!name) return;
    const r = await be.mkdir(S.path, name); if (!r.ok) setStatus(r.error, true); await S.refresh();
  };
  S.rename = async () => {
    const [e] = selected(); if (!e) return;
    const name = await promptDlg('Rename', `Rename "${e.name}" to:`, e.name, 'Rename'); if (!name || name === e.name) return;
    const r = await be.rename(S.path, e.name, name); if (!r.ok) setStatus(r.error, true); else S.sel = new Set([name]); await S.refresh();
  };
  S.remove = async () => {
    const names = S.selectedNames(); if (!names.length) return;
    const list = names.slice(0, 8).join('\n') + (names.length > 8 ? `\n... and ${names.length - 8} more` : '');
    if (!(await confirmDlg(`Delete ${names.length} item${names.length > 1 ? 's' : ''}?`, `${list}\n\nFolders are deleted with everything inside. This cannot be undone.`, 'Delete'))) return;
    const r = await be.del(S.path, names); if (!r.ok) setStatus(r.error, true); S.sel.clear(); await S.refresh();
  };

  // selection: click, ctrl/cmd-click, shift-click, double-click to open
  tb.addEventListener('click', (ev) => {
    const tr = ev.target.closest('tr'); if (!tr || tr.dataset.name === undefined) return; const name = tr.dataset.name, idx = S.entries.findIndex((e) => e.name === name);
    if (ev.shiftKey && S.anchor !== null) { const [a, b] = [S.anchor, idx].sort((x, y) => x - y); S.sel = new Set(S.entries.slice(a, b + 1).map((e) => e.name)); }
    else if (ev.ctrlKey || ev.metaKey) { S.sel.has(name) ? S.sel.delete(name) : S.sel.add(name); S.anchor = idx; }
    else { S.sel = new Set([name]); S.anchor = idx; }
    S.paintSel(); syncButtons();
  });
  tb.addEventListener('dblclick', (ev) => { const tr = ev.target.closest('tr'); if (tr && tr.dataset.name !== undefined) S.open(S.entries.find((e) => e.name === tr.dataset.name)); });
  tw.addEventListener('click', (ev) => { if (ev.target === tw || ev.target === empty) { S.sel.clear(); S.paintSel(); syncButtons(); } });
  pin.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') load(pin.value); });
  roots.addEventListener('change', () => { if (roots.value !== '') load(roots.value); });
  S.fillRoots = (list) => { roots.replaceChildren(el('option', '', 'Drives')); roots.firstChild.value = ''; for (const r of list) { const o = el('option', '', r); o.value = r; roots.append(o); } roots.value = ''; roots.hidden = list.length === 0; };

  // drag source
  tb.addEventListener('dragstart', (ev) => {
    const tr = ev.target.closest('tr'); if (!tr) return;
    if (tr.dataset.name === undefined) return;
    if (!S.sel.has(tr.dataset.name)) { S.sel = new Set([tr.dataset.name]); S.paintSel(); syncButtons(); }
    ev.dataTransfer.setData(DND, JSON.stringify({ pane: kind, paths: S.selectedPaths() })); ev.dataTransfer.effectAllowed = 'copy';
  });
  // drop target
  const accepts = (dt) => dt && [...dt.types].some((t) => t === DND || (isRemote && t === 'Files'));
  tw.addEventListener('dragover', (ev) => { if (accepts(ev.dataTransfer)) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; tw.classList.add('drop'); } });
  tw.addEventListener('dragleave', (ev) => { if (ev.target === tw) tw.classList.remove('drop'); });
  tw.addEventListener('drop', (ev) => {
    ev.preventDefault(); tw.classList.remove('drop');
    // A drop on a folder row targets that folder, otherwise the pane's current folder.
    const tr = ev.target.closest('tr'); const row = tr && S.entries.find((e) => e.name === tr.dataset.name);
    const dest = row && row.type === 'dir' ? row.path || join(row.name) : S.path;
    const raw = ev.dataTransfer.getData(DND);
    if (raw) { let d; try { d = JSON.parse(raw); } catch { return; } if (d.pane !== kind && Array.isArray(d.paths)) (isRemote ? doSend : doReceive)(d.paths, dest, row && row.type === 'dir' ? null : S); return; }
    if (isRemote && ev.dataTransfer.files.length) { const paths = api.pathsFor([...ev.dataTransfer.files]); if (paths.length) doSend(paths, dest, row && row.type === 'dir' ? null : S); }
  });
  return S;
}

const local = makePane($('pane-local'), 'local', 'Local: this machine');
const remote = makePane($('pane-remote'), 'remote', 'Remote: ...');

// ---- transfers -----------------------------------------------------------------------------------------------------
// Conflicts are checked against the destination pane's listing when the drop/send lands in its current folder.
async function askConflict(namesIn, destPane) {
  if (!destPane) return 'rename';
  const have = destPane.names(), clash = namesIn.filter((n) => have.has(n));
  if (!clash.length) return 'rename';
  const r = await dialog({ title: 'Items already exist', message: `${clash.length} item${clash.length > 1 ? 's' : ''} already exist in the destination:\n${clash.slice(0, 6).join('\n')}${clash.length > 6 ? '\n...' : ''}`,
    buttons: [{ label: 'Cancel', value: null, plain: true }, { label: 'Skip existing', value: 'skip', plain: true }, { label: 'Keep both', value: 'rename', plain: true }, { label: 'Overwrite', value: 'overwrite', danger: true }] });
  return r && r.value;
}
const baseName = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
async function doSend(paths, remoteDir, destPane) {
  if (!remoteDir) { setStatus('Open a drive or folder on the remote side first', true); return; }
  const policy = await askConflict(paths.map(baseName), destPane); if (!policy) return;
  setStatus('Preparing upload...');
  const r = await api.send(paths, remoteDir, policy);
  setStatus(r.ok ? `Queued ${r.ids.length} item${r.ids.length === 1 ? '' : 's'} for upload` : r.error, !r.ok);
}
async function doReceive(paths, localDir, destPane) {
  if (!localDir) { setStatus('Open a folder on the local side first', true); return; }
  const policy = await askConflict(paths.map(baseName), destPane); if (!policy) return;
  setStatus('Preparing download...');
  const r = await api.receive(paths, localDir, policy);
  setStatus(r.ok ? `Queued ${r.ids.length} item${r.ids.length === 1 ? '' : 's'} for download` : r.error, !r.ok);
}
$('send').onclick = () => doSend(local.selectedPaths(), remote.path, remote);
$('recv').onclick = () => doReceive(remote.selectedPaths(), local.path, local);

const rows = new Map(); const speed = new Map(); let refreshTimer = null;
function updateSummary() {
  const all = [...rows.values()].map((r) => r.job), act = all.filter((j) => j.state === 'running' || j.state === 'queued').length;
  $('qsummary').textContent = all.length ? `${act} active, ${all.filter((j) => j.state === 'done').length} done, ${all.filter((j) => j.state === 'failed').length} failed` : '';
  $('qempty').hidden = all.length > 0; $('cancelall').disabled = act === 0;
}
function paintJob(j) {
  let r = rows.get(j.id);
  if (!r) {
    const div = el('div', 'job'), arrow = el('span', '', j.kind === 'upload' ? '▲' : '▼'), nm = el('div', 'nm', j.name), bar = el('div', 'bar'), fill = el('i'), st = el('div', 'st'), act = el('div');
    nm.title = j.kind === 'upload' ? `${j.src}  ->  ${j.dst}` : `${j.src}  ->  ${j.dst}`; bar.append(fill); div.append(arrow, nm, bar, st, act);
    $('qrows').prepend(div); r = { div, fill, st, act, job: j, btn: null }; rows.set(j.id, r);
  }
  r.job = j; r.div.className = 'job ' + j.state;
  const pct = j.state === 'done' ? 100 : j.size ? Math.min(100, (j.transferred / j.size) * 100) : 0;
  r.fill.style.width = pct.toFixed(1) + '%';
  let txt = j.state;
  if (j.state === 'running') {
    const now = Date.now(), s = speed.get(j.id); let rate = s && s.rate || 0;
    if (!s || j.transferred < s.b) speed.set(j.id, { t: now, b: j.transferred, rate: 0 });
    else if (now - s.t >= 700) { rate = (j.transferred - s.b) / ((now - s.t) / 1000); speed.set(j.id, { t: now, b: j.transferred, rate }); }
    txt = `${pct.toFixed(0)}%  ${fmtSize(j.transferred)} / ${fmtSize(j.size)}${rate ? '  ' + fmtSize(rate) + '/s' : ''}`;
  } else if (j.state === 'done') txt = `done${j.verified === 'sha384' ? ', SHA-384 verified' : j.verified === 'size' ? ', size verified' : ''}${j.warning ? ' (' + j.warning + ')' : ''}`;
  else if (j.error) txt = `${j.state}: ${j.error}`;
  r.st.textContent = txt; r.st.title = txt;
  const want = j.state === 'queued' || j.state === 'running' ? 'Cancel' : j.state === 'failed' || j.state === 'cancelled' ? 'Retry' : '';
  if ((r.btn && r.btn.textContent) !== want) {
    r.act.replaceChildren(); r.btn = null;
    if (want) { const b = el('button', 'plain', want); b.onclick = () => (want === 'Cancel' ? api.cancel(j.id) : api.retry(j.id)); r.act.append(b); r.btn = b; }
  }
  updateSummary();
  if (j.state === 'done' || j.state === 'skipped') { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { local.refresh(); remote.refresh(); }, 600); }
}
api.onUpdate(paintJob);
api.onCleared(() => { for (const [id, r] of rows) if (['done', 'failed', 'cancelled', 'skipped'].includes(r.job.state)) { r.div.remove(); rows.delete(id); speed.delete(id); } updateSummary(); });
$('cancelall').onclick = () => api.cancel('all');
$('clearq').onclick = () => api.clearFinished();
$('close').onclick = () => api.close();

document.addEventListener('keydown', (ev) => {
  if (!$('modal').hidden || ev.target.tagName === 'INPUT') return;
  const p = lastPane;
  if (ev.key === 'F5') { ev.preventDefault(); p.refresh(); }
  else if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'a' || ev.key === 'A')) { ev.preventDefault(); p.sel = new Set(p.entries.filter((x) => x.type !== 'drive').map((x) => x.name)); p.paintSel(); p.syncButtons(); }
  else if (ev.key === 'Escape') { p.sel = new Set(); p.paintSel(); p.syncButtons(); }
  else if (ev.key === 'F2') p.rename(); else if (ev.key === 'Delete') p.remove(); else if (ev.key === 'Backspace') p.up();
  else if (ev.key === 'Enter') { const [e] = p.entries.filter((x) => p.sel.has(x.name)); if (e) p.open(e); }
});
let lastPane = local;
$('pane-local').addEventListener('mousedown', () => { lastPane = local; }); $('pane-remote').addEventListener('mousedown', () => { lastPane = remote; });

// Keep the Send/Receive buttons in step with the selection of the active pane.
(async () => {
  const init = await api.init();
  if (!init.ok) { setStatus(init.error, true); return; }
  $('title').textContent = `Files: ${init.host}`; document.title = `Files: ${init.host}`;
  $('pane-remote').firstChild.textContent = `Remote: ${init.host}`;
  local.platform = init.platform; remote.winRemote = init.remoteWindows;
  local.sep = init.sep;
  $('send').disabled = $('recv').disabled = true;
  for (const j of init.jobs) paintJob(j);
  if (init.platform === 'win32') api.localLs('').then((r) => r.ok && local.fillRoots(r.entries.map((e) => e.path)));
  await local.load(init.localHome);
  setStatus('Connecting to device...');
  await remote.home();
  if (remote.path !== null) setStatus('');
  if (init.remoteWindows) api.remoteLs('').then((r) => r.ok && remote.fillRoots(r.entries.filter((e) => e.type === 'drive').map((e) => e.path)));
})();

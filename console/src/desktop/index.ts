import { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent, clipboard } from 'electron';
import * as path from 'path';
import { MeshClient } from '../mesh';
import { DesktopSession, DesktopSettings, desktopRights } from './session';
import { RemoteClipboard, CLIP_MAX_CHARS } from './clipboard';

/**
 * Remote desktop windows. One BrowserWindow + one DesktopSession per open desktop.
 *
 * Lead wiring (see the IPC list in the module report):
 *   const desktop = registerDesktop(ipcMain, { getClient: () => client, onDrop: (d) => fileTransfer.upload(d.nodeid, d.paths) });
 *   desktop.open(nodeid, name, { rights });           // or via the 'desktop:open' IPC handle from the devices page
 */
export interface DesktopHost {
  getClient(): MeshClient | null;
  /** Called when files are dropped on a desktop window. The desktop module does not transfer anything itself. */
  onDrop?(info: { nodeid: string; name: string; paths: string[]; window: BrowserWindow; client: MeshClient | null }): void;
  /** Called when the technician switches automatic clipboard sync on or off in a desktop window (never carries clipboard text). */
  onClipSync?(info: { nodeid: string; client: MeshClient | null; on: boolean }): void;
}

interface Entry { win: BrowserWindow; client?: MeshClient; nodeid: string; name: string; rights?: number; session?: DesktopSession; clip?: RemoteClipboard; auto: boolean; lastClip: string; started: boolean; viewOnly: boolean }

const MAX_TYPE = 4096;
const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);

export function registerDesktop(ipc: IpcMain, host: DesktopHost) {
  const entries = new Map<number, Entry>(); // webContents.id -> entry
  const page = path.join(__dirname, '..', '..', 'renderer', 'desktop', 'desktop.html');
  const preload = path.join(__dirname, 'preload.js');

  // Tile batching. Tiles that arrive in the same turn of the event loop (one socket read usually carries many) go to the window as ONE
  // message: a single IPC send and a single copy into one ArrayBuffer instead of one structured-clone message plus one ack per tile.
  // Any other event flushes the batch first, so ordering against 'screen' (canvas reset) and 'state' is unchanged.
  const MIMES = ['image/jpeg', 'image/png', 'image/webp']; // index sent in the batch metadata
  const MAX_BATCH_BYTES = 1 << 20, MAX_BATCH_TILES = 64;
  interface Batch { meta: number[]; parts: Uint8Array[]; bytes: number; armed: boolean }
  const batches = new Map<Entry, Batch>();
  const send = (e: Entry, ev: Record<string, unknown>) => { if (!e.win.isDestroyed()) e.win.webContents.send('desktop:ev', ev); };
  const flushTiles = (e: Entry) => {
    const b = batches.get(e); if (!b || !b.parts.length) return;
    batches.delete(e);
    if (e.win.isDestroyed()) { e.session?.ackTiles(b.parts.length); return; }
    const data = new Uint8Array(b.bytes); let off = 0;
    for (const p of b.parts) { data.set(p, off); off += p.length; }
    send(e, { t: 'tiles', n: b.parts.length, meta: b.meta, data });
  };
  const queueTile = (e: Entry, x: number, y: number, mime: string, d: Uint8Array) => {
    let b = batches.get(e); if (!b) batches.set(e, b = { meta: [], parts: [], bytes: 0, armed: false });
    b.meta.push(x, y, Math.max(0, MIMES.indexOf(mime)), d.length); b.parts.push(d); b.bytes += d.length;
    if (b.bytes >= MAX_BATCH_BYTES || b.parts.length >= MAX_BATCH_TILES) { flushTiles(e); return; }
    if (!b.armed) { b.armed = true; setImmediate(() => flushTiles(e)); }
  };
  const emit = (e: Entry, ev: Record<string, unknown>) => { flushTiles(e); send(e, ev); };
  const by = (ev: IpcMainEvent | IpcMainInvokeEvent) => entries.get(ev.sender.id);

  async function connect(e: Entry) {
    const client = e.client ?? host.getClient(); // a launch session's window uses that session's own client
    if (!client) { emit(e, { t: 'state', state: 'closed', detail: 'Not signed in' }); return; }
    e.session?.removeAllListeners(); e.session?.close();
    const s = new DesktopSession(client, e.nodeid, { viewOnly: e.viewOnly });
    e.session = s; e.clip = new RemoteClipboard(client, e.nodeid);
    s.on('state', (state, detail) => emit(e, { t: 'state', state, detail }));
    s.on('screen', (v) => emit(e, { t: 'screen', ...v }));
    s.on('tile', (v) => { if (e.win.isDestroyed()) { s.ackTiles(1); return; } queueTile(e, v.x, v.y, v.mime, v.data); });
    s.on('displays', (v) => emit(e, { t: 'displays', ...v }));
    s.on('message', (m) => emit(e, { t: 'message', text: m }));
    s.on('consent', (m) => emit(e, { t: 'consent', text: m }));
    s.on('inputlock', (v) => emit(e, { t: 'inputlock', locked: v }));
    s.on('keystate', (v) => emit(e, { t: 'keystate', value: v }));
    s.on('cursor', (v) => emit(e, { t: 'cursor', index: v }));
    try { await s.start(); } catch { /* state event already carries the error */ }
  }

  async function sendLocalClip(e: Entry, quiet: boolean) {
    if (e.win.isDestroyed()) return;
    const text = await clipboard.readText();
    if (e.win.isDestroyed()) return;
    if (!text) { if (!quiet) emit(e, { t: 'clip', dir: 'send', ok: false, error: 'The local clipboard has no text.' }); return; }
    if (quiet && text === e.lastClip) return; // echo suppression
    if (text.length > CLIP_MAX_CHARS) { emit(e, { t: 'clip', dir: 'send', ok: false, error: `Clipboard is ${text.length} characters; the limit is ${CLIP_MAX_CHARS}.` }); return; }
    const r = await e.clip!.set(text);
    if (r.ok) e.lastClip = text;
    emit(e, { t: 'clip', dir: 'send', ok: r.ok, error: r.error, chars: text.length });
  }
  async function getRemoteClip(e: Entry, quiet: boolean) {
    const r = await e.clip!.get();
    if (e.win.isDestroyed()) return; // window closed while waiting: do not touch the OS clipboard
    if (r.ok && r.text !== undefined) {
      if (r.text.length > CLIP_MAX_CHARS) { emit(e, { t: 'clip', dir: 'get', ok: false, error: 'Remote clipboard is larger than the size limit; not copied.' }); return; }
      if (!(quiet && r.text === e.lastClip)) { await clipboard.writeText(r.text); }
      e.lastClip = r.text;
      emit(e, { t: 'clip', dir: 'get', ok: true, chars: r.text.length });
    } else if (!quiet) emit(e, { t: 'clip', dir: 'get', ok: false, error: r.error });
  }

  function open(nodeid: string, name: string, opts: { rights?: number; viewOnly?: boolean; client?: MeshClient } = {}): { ok: boolean; error?: string } {
    const r = openWindow(nodeid, name, opts); return r.ok ? { ok: true } : { ok: false, error: r.error };
  }
  function openWindow(nodeid: string, name: string, opts: { rights?: number; viewOnly?: boolean; client?: MeshClient } = {}): { ok: boolean; error?: string; window?: BrowserWindow } {
    if (typeof nodeid !== 'string' || !nodeid.startsWith('node/')) return { ok: false, error: 'Invalid device id' };
    const r = desktopRights(opts.rights);
    if (!r.allowed) return { ok: false, error: 'You do not have remote desktop rights on this device.' };
    // One window per device: focus the existing one.
    for (const e of entries.values()) if (e.nodeid === nodeid && e.client === opts.client && !e.win.isDestroyed()) { e.win.focus(); return { ok: true, window: e.win }; }
    const win = new BrowserWindow({
      width: 1100, height: 720, backgroundColor: '#0e1014', title: `${String(name).slice(0, 80)} Connecting`, autoHideMenuBar: true,
      webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false },
    });
    win.removeMenu();
    win.webContents.on('will-navigate', (ev) => ev.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // HTML collapses the double space of the required title format, so the window title is set here.
    win.on('page-title-updated', (ev, t) => { ev.preventDefault(); win.setTitle(t.replace(/ Connected fps:/, ' Connected  fps:')); });
    const id = win.webContents.id;
    const e: Entry = { win, client: opts.client, nodeid, name: String(name), rights: opts.rights, auto: false, lastClip: '', started: false, viewOnly: r.viewOnly || !!opts.viewOnly };
    entries.set(id, e);
    win.on('focus', () => { if (e.auto && e.clip && e.session?.state === 'connected') sendLocalClip(e, true); });
    win.on('blur', () => { if (e.auto && e.clip && e.session?.state === 'connected') getRemoteClip(e, true); });
    win.on('enter-full-screen', () => emit(e, { t: 'fullscreen', on: true }));
    win.on('leave-full-screen', () => emit(e, { t: 'fullscreen', on: false }));
    win.on('closed', () => { batches.delete(e); e.session?.removeAllListeners(); e.session?.close(); entries.delete(id); });
    win.loadFile(page);
    return { ok: true, window: win };
  }

  // ---- IPC ---------------------------------------------------------------------------------------------------
  ipc.handle('desktop:open', (_ev, a: { nodeid: string; name?: string; rights?: number; viewOnly?: boolean }) => open(a?.nodeid, a?.name || 'Device', { rights: a?.rights, viewOnly: a?.viewOnly }));
  ipc.handle('desktop:ready', (ev) => {
    const e = by(ev); if (!e) return null;
    if (!e.started) { e.started = true; setTimeout(() => connect(e), 0); }
    return { name: e.name, nodeid: e.nodeid, viewOnly: e.viewOnly, forced: desktopRights(e.rights).viewOnly, settings: e.session?.settings };
  });
  ipc.on('desktop:reconnect', (ev) => { const e = by(ev); if (e) connect(e); });
  ipc.on('desktop:mouse', (ev, m: any) => {
    const e = by(ev); if (!e?.session || !m) return;
    if (!['move', 'down', 'up', 'dblclick', 'wheel'].includes(m.kind)) return;
    e.session.mouse(m.kind, num(m.x, 0, 65535, 0), num(m.y, 0, 65535, 0), ['left', 'middle', 'right'].includes(m.button) ? m.button : 'none', num(m.delta, -32768, 32767, 0));
  });
  ipc.on('desktop:key', (ev, k: any) => {
    const e = by(ev); if (!e?.session || !k || typeof k.code !== 'string' || typeof k.key !== 'string') return;
    e.session.key({ code: k.code.slice(0, 32), key: k.key.slice(0, 32), down: !!k.down, ctrl: !!k.ctrl, alt: !!k.alt, meta: !!k.meta, altGr: !!k.altGr });
  });
  // The renderer acknowledges tiles it has drawn or discarded; this releases the tunnel backpressure.
  ipc.on('desktop:tileAck', (ev, n: unknown) => { by(ev)?.session?.ackTiles(typeof n === 'number' ? n : 0); });
  ipc.on('desktop:releaseKeys', (ev) => by(ev)?.session?.releaseKeys());
  ipc.on('desktop:cad', (ev) => by(ev)?.session?.ctrlAltDel());
  ipc.on('desktop:refresh', (ev) => by(ev)?.session?.refresh());
  ipc.on('desktop:setDisplay', (ev, n: number) => { if (Number.isInteger(n) && n >= 0 && n <= 65535) by(ev)?.session?.setDisplay(n); });
  ipc.on('desktop:viewOnly', (ev, v: boolean) => { const e = by(ev); if (!e) return; const r = desktopRights(e.rights); e.viewOnly = r.viewOnly || !!v; e.session?.setViewOnly(e.viewOnly); emit(e, { t: 'viewonly', on: e.viewOnly, forced: r.viewOnly }); });
  ipc.on('desktop:lock', (ev, v: boolean) => by(ev)?.session?.setRemoteInputLock(!!v));
  ipc.on('desktop:typeText', (ev, s: string) => { if (typeof s === 'string') by(ev)?.session?.typeText(s.slice(0, MAX_TYPE)); });
  ipc.on('desktop:settings', (ev, s: Partial<DesktopSettings>) => {
    const e = by(ev); if (!e?.session || !s) return;
    const t = [1, 2, 3, 4].includes(s.type as number) ? (s.type as 1 | 2 | 3 | 4) : undefined;
    e.session.applySettings({ ...(t ? { type: t } : {}), quality: num(s.quality, 1, 100, 40), scalePct: num(s.scalePct, 10, 100, 100), timer: num(s.timer, 10, 1000, 50) });
    e.session.refresh();
  });
  ipc.on('desktop:fullscreen', (ev, on: boolean) => by(ev)?.win.setFullScreen(!!on));
  ipc.on('desktop:clip:auto', (ev, on: boolean) => { const e = by(ev); if (!e) return; const was = e.auto; e.auto = !!on; if (was !== e.auto) host.onClipSync?.({ nodeid: e.nodeid, client: e.client ?? host.getClient(), on: e.auto }); });
  ipc.handle('desktop:clip:send', async (ev) => { const e = by(ev); if (e?.clip) await sendLocalClip(e, false); return true; });
  ipc.handle('desktop:clip:get', async (ev) => { const e = by(ev); if (e?.clip) await getRemoteClip(e, false); return true; });
  // Sent by the window preload on an OS file drop (paths from webUtils.getPathForFile). Forwarded to the lead's handler.
  ipc.on('desktop:drop', (ev, paths: unknown) => {
    const e = by(ev); if (!e || !Array.isArray(paths)) return;
    const clean = paths.filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length < 4096 && path.isAbsolute(p)).slice(0, 1000);
    if (!clean.length) return;
    emit(e, { t: 'dropped', count: clean.length });
    host.onDrop?.({ nodeid: e.nodeid, name: e.name, paths: clean, window: e.win, client: e.client ?? host.getClient() });
  });

  return {
    open, openWindow,
    closeAll() { for (const e of entries.values()) if (!e.win.isDestroyed()) e.win.close(); },
    /** Per-window clipboard helpers exposed for tests/lead. */
    windows: () => [...entries.values()].map((e) => ({ nodeid: e.nodeid, name: e.name, window: e.win, session: e.session })),
  };
}

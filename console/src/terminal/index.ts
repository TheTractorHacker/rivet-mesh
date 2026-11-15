import { BrowserWindow, clipboard, ipcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import * as path from 'path';
import { MeshClient } from '../mesh';
import { TerminalSession, isTermProtocol, TermProtocol } from './session';

export { TerminalSession } from './session';

/**
 * IPC channels (all validated; sessions are keyed by the sender's webContents id):
 *  invoke  'term:info'    ()                        -> {name, protocol, title}
 *  invoke  'term:open'    ({cols,rows})             -> {ok:true} | {ok:false,error}   (also used to reconnect after 'ended')
 *  send    'term:input'   (string)                  keystrokes/paste
 *  send    'term:resize'  ({cols,rows})
 *  invoke  'term:close'   ()                        -> true
 *  main->renderer 'term:data' (Uint8Array), 'term:status' ({kind,text,msgid}), 'term:ended' ({reason,message})
 *  main-side API: openTerminalWindow(device, protocol) -> BrowserWindow
 */
interface Entry { nodeid: string; name: string; protocol: TermProtocol; session?: TerminalSession; inflight: number; paused: boolean; client?: MeshClient }
const entries = new Map<number, Entry>();
let getClient: () => MeshClient | null = () => null;
let registered = false;

const HIGH_WATER = 1 << 20, LOW_WATER = 256 << 10, MAX_CLIP = 1 << 20;
const isDim = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 1000;

export function registerTerminalIpc(clientGetter: () => MeshClient | null) {
  getClient = clientGetter;
  if (registered) return; registered = true;
  const entryOf = (e: IpcMainEvent | IpcMainInvokeEvent) => entries.get(e.sender.id);

  ipcMain.handle('term:info', (e) => { const en = entryOf(e); return en ? { name: en.name, protocol: en.protocol, title: `${en.name} - Terminal` } : null; });
  ipcMain.handle('term:open', async (e, a: { cols?: number; rows?: number }) => {
    const en = entryOf(e);
    if (!en) return { ok: false, error: 'Unknown window' };
    const c = en.client ?? getClient(); // a launch session's window uses that session's own client
    if (!c) return { ok: false, error: 'Not signed in' };
    const old = en.session; en.session = undefined; en.inflight = 0; en.paused = false;
    if (old) { old.removeAllListeners(); old.close(); } // no spurious 'ended' for the replaced session
    const cols = isDim(a?.cols) ? a.cols : 80, rows = isDim(a?.rows) ? a.rows : 25;
    const s = new TerminalSession(c, en.nodeid, en.protocol, { cols, rows });
    en.session = s;
    const wc = e.sender;
    const send = (ch: string, p: unknown) => { if (!wc.isDestroyed()) wc.send(ch, p); };
    s.on('data', (b: Buffer) => {
      if (en.session !== s) return;
      en.inflight += b.length; send('term:data', new Uint8Array(b));
      if (!en.paused && en.inflight > HIGH_WATER) { en.paused = true; s.pause(); }
    });
    s.on('status', (st) => send('term:status', st));
    s.on('ended', (x) => { if (en.session === s) send('term:ended', x); });
    try { await s.open(); return { ok: true }; }
    catch (err: any) { if (en.session === s) en.session = undefined; return { ok: false, error: String(err?.message || err) }; }
  });
  ipcMain.on('term:input', (e, d) => { if (typeof d === 'string' && d.length < 1 << 20) entryOf(e)?.session?.write(d); });
  ipcMain.on('term:resize', (e, a) => { if (a && isDim(a.cols) && isDim(a.rows)) entryOf(e)?.session?.resize(a.cols, a.rows); });
  // Renderer acks bytes xterm has actually parsed; the tunnel is paused while too many are unacked.
  ipcMain.on('term:ack', (e, n) => {
    const en = entryOf(e); if (!en || typeof n !== 'number' || !Number.isFinite(n) || n < 0) return;
    en.inflight = Math.max(0, en.inflight - Math.min(n, en.inflight));
    if (en.paused && en.inflight < LOW_WATER) { en.paused = false; en.session?.resume(); }
  });
  ipcMain.on('term:clip-write', (e, t) => { if (entryOf(e) && typeof t === 'string' && t.length <= MAX_CLIP) clipboard.writeText(t); });
  ipcMain.handle('term:clip-read', async (e) => (entryOf(e) ? String(await clipboard.readText()).slice(0, MAX_CLIP) : ''));
  ipcMain.handle('term:close', (e) => { entryOf(e)?.session?.close(); return true; });
}

/**
 * Open a terminal window for a device. protocol: 1 admin shell (default), 6 admin PowerShell, 8 user shell, 9 user PowerShell.
 * `client`: the MeshClient this window must use (a launch session's own client); omitted = the direct-mode client.
 */
export function openTerminalWindow(device: { id: string; name: string }, protocol: number = 1, client?: MeshClient): BrowserWindow {
  if (!isTermProtocol(protocol)) throw new Error('Unsupported terminal protocol');
  const w = new BrowserWindow({
    width: 900, height: 560, backgroundColor: '#14171c', title: `${device.name} - Terminal`, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false },
  });
  const id = w.webContents.id;
  entries.set(id, { nodeid: device.id, name: device.name, protocol, inflight: 0, paused: false, client });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.on('closed', () => { const s = entries.get(id)?.session; s?.removeAllListeners(); s?.close(); entries.delete(id); });
  w.loadFile(path.join(__dirname, '..', '..', 'renderer', 'terminal', 'terminal.html'));
  return w;
}

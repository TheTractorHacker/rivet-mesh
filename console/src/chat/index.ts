import { BrowserWindow, clipboard, IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { MeshClient } from '../mesh';
import { ChatSession, ChatOptions, exportTranscript } from './session';

export { ChatSession, exportTranscript } from './session';

/**
 * IPC channels (chat windows are keyed by the sender's webContents id; every payload is validated):
 *  invoke  'chat:info'        ()          -> {name, title} | null
 *  invoke  'chat:open'        ()          -> {ok:true} | {ok:false,error}   (start; also re-opens after 'ended', history kept)
 *  invoke  'chat:history'     ()          -> {state, peerTyping, messages[]}
 *  send    'chat:send'        (string)    send a message (ignored unless connected)
 *  send    'chat:typing'      (boolean)
 *  invoke  'chat:ask-again'   ()          -> boolean   ask the device to open the chat page again (waiting only)
 *  invoke  'chat:copy'        ()          -> true      copy the plain-text transcript to the clipboard
 *  invoke  'chat:close'       ()          -> true
 *  main->renderer 'chat:state' ({state,detail}), 'chat:message' ({seq,from,text,ts}), 'chat:typing' (boolean),
 *                 'chat:ended' ({reason,message})
 *  main-side: registerChat(ipc, getClient, hooks?), openChatWindow(device, opts?) -> BrowserWindow,
 *             getChatTranscript(win) -> string | null,  hooks.onEnded(device, transcript, session)
 */
export interface ChatHooks { onEnded?: (device: { id: string; name: string }, transcript: string, session: ChatSession) => void }
interface Entry { device: { id: string; name: string }; opts: ChatOptions; session?: ChatSession; client?: MeshClient }
const entries = new Map<number, Entry>();
let getClient: () => MeshClient | null = () => null;
let hooks: ChatHooks = {};
let registered = false;
const MAX_SEND = 8000;

export function registerChat(ipc: Pick<IpcMain, 'handle' | 'on'>, clientGetter: () => MeshClient | null, h: ChatHooks = {}) {
  getClient = clientGetter; hooks = h;
  if (registered) return; registered = true;
  const chatUrl = pathToFileURL(path.join(__dirname, '..', '..', 'renderer', 'chat', 'chat.html')).href;
  // Only the chat page itself (top frame, our file URL) may drive a chat session.
  const entryOf = (e: IpcMainEvent | IpcMainInvokeEvent) => {
    const f = e.senderFrame; const u = f?.url ?? '';
    if (!f || f !== f.top || (u.split(/[?#]/)[0] !== chatUrl)) return undefined;
    return entries.get(e.sender.id);
  };

  ipc.handle('chat:info', (e) => { const en = entryOf(e); return en ? { name: en.device.name, title: `${en.device.name} - Chat` } : null; });
  ipc.handle('chat:history', (e) => { const s = entryOf(e)?.session; return s ? { state: s.state, peerTyping: s.peerTyping, messages: s.history.slice() } : { state: 'idle', peerTyping: false, messages: [] }; });
  ipc.handle('chat:open', async (e) => {
    const en = entryOf(e);
    if (!en) return { ok: false, error: 'Unknown window' };
    const c = en.client ?? getClient();
    if (!c) return { ok: false, error: 'Not signed in' };
    const wc = e.sender;
    const send = (ch: string, p: unknown) => { if (!wc.isDestroyed()) wc.send(ch, p); };
    let s = en.session;
    if (s && s.state !== 'ended' && s.state !== 'idle') return { ok: true };
    if (!s) {
      s = new ChatSession(c, en.device.id, { ...en.opts, deviceName: en.device.name });
      const ses = s; en.session = ses;
      ses.on('state', (x) => send('chat:state', x));
      ses.on('message', (m) => send('chat:message', m));
      ses.on('typing', (v) => send('chat:typing', v));
      ses.on('ended', (x) => { send('chat:ended', x); try { hooks.onEnded?.(en.device, exportTranscript(ses), ses); } catch { /* hook errors never break the chat */ } });
    }
    try { await s.open(); return { ok: true }; }
    catch (err: any) { return { ok: false, error: String(err?.message || err) }; }
  });
  ipc.on('chat:send', (e, t) => { if (typeof t === 'string' && t.length > 0 && t.length <= MAX_SEND) entryOf(e)?.session?.send(t); });
  ipc.on('chat:typing', (e, v) => { if (typeof v === 'boolean') entryOf(e)?.session?.setTyping(v); });
  ipc.handle('chat:ask-again', (e) => !!entryOf(e)?.session?.askAgain());
  ipc.handle('chat:copy', (e) => { const s = entryOf(e)?.session; if (s) clipboard.writeText(exportTranscript(s)); return true; });
  ipc.handle('chat:close', (e) => { entryOf(e)?.session?.close(); return true; });
}

/** Open a chat window for a device. The chat starts when the page loads. */
export function openChatWindow(device: { id: string; name: string }, opts: ChatOptions = {}, client?: MeshClient): BrowserWindow {
  const w = new BrowserWindow({
    width: 440, height: 600, minWidth: 320, minHeight: 360, backgroundColor: '#14171c', title: `${device.name} - Chat`, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, spellcheck: false },
  });
  const id = w.webContents.id;
  entries.set(id, { device: { id: device.id, name: device.name }, opts, client });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.on('closed', () => { const s = entries.get(id)?.session; s?.close(); entries.delete(id); });
  w.loadFile(path.join(__dirname, '..', '..', 'renderer', 'chat', 'chat.html'));
  return w;
}

/** Plain-text transcript for a chat window (for saving to a ticket), or null. */
export function getChatTranscript(w: BrowserWindow): string | null {
  const s = entries.get(w.webContents.id)?.session; return s ? exportTranscript(s) : null;
}

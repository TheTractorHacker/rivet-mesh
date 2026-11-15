import { contextBridge, ipcRenderer } from 'electron';

// Narrow API for the chat page only.
contextBridge.exposeInMainWorld('chat', {
  info: () => ipcRenderer.invoke('chat:info'),
  open: () => ipcRenderer.invoke('chat:open'),
  history: () => ipcRenderer.invoke('chat:history'),
  send: (t: string) => ipcRenderer.send('chat:send', String(t)),
  typing: (v: boolean) => ipcRenderer.send('chat:typing', !!v),
  askAgain: () => ipcRenderer.invoke('chat:ask-again'),
  copy: () => ipcRenderer.invoke('chat:copy'),
  close: () => ipcRenderer.invoke('chat:close'),
  onState: (cb: (s: { state: string; detail?: string }) => void) => ipcRenderer.on('chat:state', (_e, s) => cb(s)),
  onMessage: (cb: (m: { seq: number; from: string; text: string; ts: number }) => void) => ipcRenderer.on('chat:message', (_e, m) => cb(m)),
  onTyping: (cb: (v: boolean) => void) => ipcRenderer.on('chat:typing', (_e, v) => cb(!!v)),
  onEnded: (cb: (x: { reason: string; message?: string }) => void) => ipcRenderer.on('chat:ended', (_e, x) => cb(x)),
});

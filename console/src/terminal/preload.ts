import { contextBridge, ipcRenderer } from 'electron';

// Narrow API for the terminal page only.
contextBridge.exposeInMainWorld('term', {
  info: () => ipcRenderer.invoke('term:info'),
  open: (cols: number, rows: number) => ipcRenderer.invoke('term:open', { cols, rows }),
  input: (s: string) => ipcRenderer.send('term:input', String(s)),
  resize: (cols: number, rows: number) => ipcRenderer.send('term:resize', { cols, rows }),
  ack: (n: number) => ipcRenderer.send('term:ack', Number(n) || 0),
  clipWrite: (t: string) => ipcRenderer.send('term:clip-write', String(t)),
  clipRead: (): Promise<string> => ipcRenderer.invoke('term:clip-read'),
  close: () => ipcRenderer.invoke('term:close'),
  onData: (cb: (b: Uint8Array) => void) => ipcRenderer.on('term:data', (_e, b) => cb(b)),
  onStatus: (cb: (s: { kind: string; text: string | null; msgid?: number }) => void) => ipcRenderer.on('term:status', (_e, s) => cb(s)),
  onEnded: (cb: (x: { reason: string; message?: string }) => void) => ipcRenderer.on('term:ended', (_e, x) => cb(x)),
});

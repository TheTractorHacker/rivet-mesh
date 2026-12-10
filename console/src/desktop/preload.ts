import { contextBridge, ipcRenderer, webUtils } from 'electron';

// Preload for remote-desktop windows only. Narrow API: no raw ipcRenderer, no Node.
// File drops are handled HERE (preload runs in the isolated world and may call webUtils.getPathForFile, which needs a
// File object); the page only learns how many files were dropped, never the paths.
const cb = <T>(ch: string, f: (v: T) => void) => { ipcRenderer.on(ch, (_e, v) => f(v)); };

window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = Array.from(e.dataTransfer?.files || []);
  const paths: string[] = [];
  for (const f of files) { try { const p = webUtils.getPathForFile(f); if (p) paths.push(p); } catch { /* not a disk file */ } }
  if (paths.length) ipcRenderer.send('desktop:drop', paths);
});

contextBridge.exposeInMainWorld('desktopApi', {
  ready: () => ipcRenderer.invoke('desktop:ready'),
  onEvent: (f: (ev: any) => void) => cb('desktop:ev', f),
  reconnect: () => ipcRenderer.send('desktop:reconnect'),
  mouse: (m: { kind: string; x: number; y: number; button?: string; delta?: number }) => ipcRenderer.send('desktop:mouse', m),
  key: (k: { code: string; key: string; down: boolean; ctrl: boolean; alt: boolean; meta: boolean; altGr?: boolean }) => ipcRenderer.send('desktop:key', k),
  tileAck: (n: number) => ipcRenderer.send('desktop:tileAck', n),
  releaseKeys: () => ipcRenderer.send('desktop:releaseKeys'),
  ctrlAltDel: () => ipcRenderer.send('desktop:cad'),
  combo: (id: string) => ipcRenderer.send('desktop:combo', id),
  saveView: (v: unknown) => ipcRenderer.send('desktop:saveView', v),
  screenshot: (png: ArrayBuffer): Promise<{ ok: boolean; canceled?: boolean; error?: string; name?: string }> => ipcRenderer.invoke('desktop:screenshot', png),
  refresh: () => ipcRenderer.send('desktop:refresh'),
  setDisplay: (n: number) => ipcRenderer.send('desktop:setDisplay', n),
  setViewOnly: (v: boolean) => ipcRenderer.send('desktop:viewOnly', v),
  setInputLock: (v: boolean) => ipcRenderer.send('desktop:lock', v),
  typeText: (s: string) => ipcRenderer.send('desktop:typeText', s),
  setSettings: (s: { type?: number; quality: number; scalePct: number; timer: number }) => ipcRenderer.send('desktop:settings', s),
  setFullscreen: (on: boolean) => ipcRenderer.send('desktop:fullscreen', on),
  cancelTransfers: () => ipcRenderer.send('desktop:xfer:cancel', 'all'),
  pasteType: () => ipcRenderer.send('desktop:pasteType'),
  disconnect: () => ipcRenderer.send('desktop:disconnect'),
  clipAuto: (on: boolean) => ipcRenderer.send('desktop:clip:auto', on),
  clipSend: () => ipcRenderer.invoke('desktop:clip:send'),
  clipGet: () => ipcRenderer.invoke('desktop:clip:get'),
});

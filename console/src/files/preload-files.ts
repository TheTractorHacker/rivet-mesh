import { contextBridge, ipcRenderer, webUtils } from 'electron';

// Narrow API for the file manager window. Every call is an explicit channel; no ipcRenderer or Node is exposed.
const call = (ch: string, a?: unknown) => ipcRenderer.invoke(ch, a);
contextBridge.exposeInMainWorld('filesApi', {
  init: () => call('files:init'),
  localLs: (path: string) => call('files:local:ls', { path }),
  localHome: () => call('files:local:home'),
  localMkdir: (dir: string, name: string) => call('files:local:mkdir', { dir, name }),
  localRename: (dir: string, oldName: string, newName: string) => call('files:local:rename', { dir, oldName, newName }),
  localDelete: (dir: string, names: string[]) => call('files:local:delete', { dir, names }),
  remoteLs: (path: string) => call('files:remote:ls', { path }),
  remoteMkdir: (dir: string, name: string) => call('files:remote:mkdir', { dir, name }),
  remoteRename: (dir: string, oldName: string, newName: string) => call('files:remote:rename', { dir, oldName, newName }),
  remoteDelete: (dir: string, names: string[]) => call('files:remote:delete', { dir, names }),
  send: (paths: string[], remoteDir: string, conflict: string) => call('files:send', { paths, remoteDir, conflict }),
  receive: (paths: string[], localDir: string, conflict: string) => call('files:receive', { paths, localDir, conflict }),
  queueList: () => call('files:queue:list'),
  cancel: (id: number | 'all') => call('files:queue:cancel', { id }),
  retry: (id: number) => call('files:queue:retry', { id }),
  clearFinished: () => call('files:queue:clear'),
  close: () => call('files:close'),
  /** Absolute local paths for File objects dropped from the OS (File.path no longer exists in sandboxed renderers). */
  pathsFor: (files: File[]) => Array.from(files).map((f) => { try { return webUtils.getPathForFile(f); } catch { return ''; } }).filter(Boolean),
  onUpdate: (cb: (j: unknown) => void) => ipcRenderer.on('files:update', (_e, j) => cb(j)),
  onCleared: (cb: () => void) => ipcRenderer.on('files:cleared', () => cb()),
});

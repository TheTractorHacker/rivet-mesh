import { contextBridge, ipcRenderer } from 'electron';

// Narrow, explicit API surface for the renderer. No raw ipcRenderer or Node access is exposed.
contextBridge.exposeInMainWorld('api', {
  canPersist: () => ipcRenderer.invoke('creds:canPersist'),
  loadCredentials: () => ipcRenderer.invoke('creds:load'),
  login: (d: { server: string; user: string; pass: string; token?: string; remember: boolean; trustHash?: string }) => ipcRenderer.invoke('auth:login', d),
  logout: () => ipcRenderer.invoke('auth:logout'),
  openDevice: (kind: 'desktop' | 'terminal' | 'terminal-ps' | 'files' | 'chat', node: string) => ipcRenderer.invoke('device:open', { kind, node }),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  getStatus: () => ipcRenderer.invoke('status:get'),
  onStatus: (cb: (m: unknown) => void) => ipcRenderer.on('status:msg', (_e, m) => cb(m)),
  listDevices: () => ipcRenderer.invoke('devices:list'),
  onDevices: (cb: (d: unknown) => void) => ipcRenderer.on('devices:update', (_e, d) => cb(d)),
});

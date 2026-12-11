// libuv's default pool is 4 threads; a few stuck filesystem calls (network drives, cloud placeholders) must not starve DNS and sockets.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';
const T_REQ0 = Date.now(); // for the 'startup: modules loaded' mark
import { app, BrowserWindow, ipcMain, session, Notification, dialog, Menu } from 'electron';
import { log, mark, initDiagnostics, openLogDir } from './log';
import * as path from 'path';
import * as fs from 'fs';
import { saveCredentials, loadCredentials, clearCredentials, canPersist, getPin, setPin } from './store';
import { MeshClient, MeshError, Device, probeCert } from './mesh';
import { registerTerminalIpc, openTerminalWindow } from './terminal';
import { registerFilesIpc, openFileManager, uploadToDevice } from './files/host';
import { registerDesktop } from './desktop';
import { registerChat, openChatWindow } from './chat';
import { LaunchManager, OpenResult } from './launch';
import { OriginStore, electronPrompter } from './launch/origins';
import { electronTransport } from './launch/http';
import { showNotice } from './launch/banner';
import { readDirectMode } from './policy';
import { setFilesAudit, getTransferQueue, anyTransferActive } from './files/host';
import { handleDesktopDrop, whenDropsQueued, dropDir, dropsInFlight } from './launch/drop';
import type { EffectiveCapabilities } from './launch/capabilities';
import { Prefs } from './prefs';
import { updateAvailability, checkNow, CheckResult } from './updates';
mark('main script start'); log(`startup: requires took ${Date.now() - T_REQ0} ms`);

/**
 * Updates: only in an installed build that was packaged with a feed (resources/app-update.yml).
 * Never silent: the user clicks the notification to download, then confirms the restart.
 * Signature/publisher verification is enforced by electron-updater; there is deliberately no fallback.
 */
function initUpdater(): void {
  if (!app.isPackaged || !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return;
  const { autoUpdater } = require('electron-updater') as typeof import('electron-updater');
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.on('update-available', (info) => {
    const n = new Notification({ title: 'Update available', body: `Version ${info.version} is available. Click to download.` });
    n.on('click', () => { autoUpdater.downloadUpdate().catch(() => { /* reported via 'error' */ }); });
    n.show();
  });
  autoUpdater.on('update-downloaded', async (info) => {
    const r = await dialog.showMessageBox({ type: 'question', buttons: ['Restart and install', 'Later'], defaultId: 0, cancelId: 1, message: `Version ${info.version} is ready to install.` });
    if (r.response === 0) autoUpdater.quitAndInstall();
  });
  autoUpdater.on('error', (e) => console.error('updater:', e && e.message));
  autoUpdater.checkForUpdates().catch(() => { /* offline or feed unreachable */ });
}

/** Help > Check for updates. With no feed (the default) this only explains why; it never makes a network call then. */
async function manualUpdateCheck(parent?: BrowserWindow | null): Promise<CheckResult> {
  const av = updateAvailability({ isPackaged: app.isPackaged, feedFileExists: app.isPackaged && fs.existsSync(path.join(process.resourcesPath, 'app-update.yml')) });
  const r = await checkNow(av, app.getVersion(), () => (require('electron-updater') as typeof import('electron-updater')).autoUpdater);
  log(`update check: ${r.status}`);
  const box = { type: 'info' as const, title: 'Check for updates', message: r.message, buttons: r.status === 'available' ? ['Download', 'Later'] : ['OK'], defaultId: 0, cancelId: r.status === 'available' ? 1 : 0, noLink: true };
  const res = parent && !parent.isDestroyed() ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box);
  if (r.status === 'available' && res.response === 0) { try { await (require('electron-updater') as typeof import('electron-updater')).autoUpdater.downloadUpdate(); } catch { /* reported by the updater's error event */ } }
  return r;
}

let win: BrowserWindow | null = null;
let client: MeshClient | null = null;   // the DIRECT-mode client (only when machine policy allows direct mode); launch sessions have their own
let devices: Device[] = [];
let desktop: ReturnType<typeof registerDesktop> | null = null;
let launch: LaunchManager | null = null;
let directMode = false;
let appReady = false;
const earlyLinks: string[] = [];
const statusLog: { text: string; level: 'info' | 'error'; ts: number }[] = [];

type Kind = 'desktop' | 'terminal' | 'terminal-ps' | 'files' | 'chat';
const KINDS: Kind[] = ['desktop', 'terminal', 'terminal-ps', 'files', 'chat'];
const NODE_RE = /^node\/\/[A-Za-z0-9@$_-]{20,100}$/; // direct mode (default domain) device ids
const PROTOCOL = 'rivetconsole';
/** Development/test exception: an http://localhost Rivet origin. Never available in a packaged build. */
// Development flag, read from a module that is not part of the packaged app (launch/devhooks.ts): absent in release builds.
const TEST_LINK_RATE = (() => { if (app.isPackaged) return undefined; try { return (require('./launch/devhooks') as typeof import('./launch/devhooks')).linkRate(); } catch { return undefined; } })();
const TEST_CLOSE = (() => { if (app.isPackaged) return null; try { return (require('./launch/devhooks') as typeof import('./launch/devhooks')).closeChoice(); } catch { return null; } })();
const DEV_LOCALHOST = (() => { if (app.isPackaged) return false; try { return (require('./launch/devhooks') as typeof import('./launch/devhooks')).devLocalhost(); } catch { return false; } })();


/** Direct mode only: a device from the signed-in technician's own Mesh list. Launch sessions never come through here. */
function openSession(kind: Kind, nodeid: string): { ok: boolean; error?: string } {
  log(`open session (direct) kind=${kind} node=${nodeid.slice(0, 14)}…`);
  const dev = devices.find((d) => d.id === nodeid);
  if (!directMode || !client || !dev) return { ok: false, error: 'Device not found' };
  if (!dev.online) return { ok: false, error: `${dev.name} is offline` };
  if (kind === 'desktop') return desktop!.open(dev.id, dev.name);
  if (kind === 'terminal') { openTerminalWindow({ id: dev.id, name: dev.name }, 1); return { ok: true }; }
  if (kind === 'terminal-ps') { openTerminalWindow({ id: dev.id, name: dev.name }, 6); return { ok: true }; }
  if (kind === 'chat') { openChatWindow({ id: dev.id, name: dev.name }, { userid: client.userid, techName: client.userinfo?.name }); return { ok: true }; }
  openFileManager(client, { id: dev.id, name: dev.name, os: dev.os }, win ?? undefined); return { ok: true };
}

/** A launch session's window, bound to that session's OWN client (never the direct-mode one). Chat is not launchable. */
function openLaunchSession(kind: string, node: string, dev: { name: string; os: string }, c: MeshClient, caps: EffectiveCapabilities): OpenResult {
  if (kind === 'desktop') return desktop!.openWindow(node, dev.name, { client: c, caps });
  if (kind === 'terminal' || kind === 'terminal-ps') return { ok: true, window: openTerminalWindow({ id: node, name: dev.name }, kind === 'terminal' ? 1 : 6, c) };
  if (kind === 'files') return { ok: true, window: openFileManager(c, { id: node, name: dev.name, os: dev.os }) };
  return { ok: false, error: 'This session type is not supported.' };
}

/** Links go to the launch manager (queued, one at a time). Anything else on the command line is ignored. */
function handleLaunchUrl(raw: string) {
  if (!appReady || !launch) { if (earlyLinks.length < 5) earlyLinks.push(raw); return; }
  launch.handleLink(raw);
}
const linkOf = (argv: string[]) => argv.find((a) => typeof a === 'string' && a.toLowerCase().startsWith(PROTOCOL + ':'));

function pushStatus(text: string, level: 'info' | 'error') {
  const m = { text: String(text).slice(0, 400), level, ts: Date.now() };
  statusLog.push(m); if (statusLog.length > 8) statusLog.shift();
  if (win && !win.isDestroyed() && !directMode) win.webContents.send('status:msg', m);
}

const page = (f: string) => path.join(__dirname, '..', 'renderer', f);

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 420, height: 520, backgroundColor: '#14171c', title: 'Console',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return w;
}

function showDevices() {
  if (!win) return;
  win.setResizable(true); win.setSize(1000, 640); win.center();
  win.loadFile(page('devices.html'));
}

async function refreshDevices() {
  if (!client) return;
  try {
    devices = await client.getDevices(); win?.webContents.send('devices:update', devices);
  } catch { /* retried on next event */ }
}

function startSession(c: MeshClient) {
  client = c;
  c.on('event', (e: any) => {
    if (['nodeconnect', 'addnode', 'removenode', 'changenode'].includes(e.action) || e.nodeListChange) refreshDevices();
  });
  c.on('closed', () => { client = null; win?.loadFile(page('login.html')); win?.setSize(420, 520); });
}

interface LoginArgs { server: string; user: string; pass: string; token?: string; remember: boolean; trustHash?: string }

async function doLogin(d: LoginArgs) {
  log(`login attempt server=${d.server} user=${d.user} remember=${d.remember}`);
  try {
    new URL(d.server);
    if (d.trustHash) setPin(d.server, d.trustHash);
    const c = new MeshClient(d.server, getPin(d.server));
    await c.connect(d.user, d.pass, d.token);
    // Keep a revocable login token, never the account password.
    if (d.remember && canPersist()) {
      try { const t = await c.createLoginToken('Console ' + app.getName()); saveCredentials({ server: d.server, user: t.user, pass: t.pass }); } catch { /* login still succeeds */ }
    }
    startSession(c); await refreshDevices(); showDevices();
    log(`login ok, ${devices.length} device(s)`);
    return { ok: true };
  } catch (e) {
    log(`login failed: ${e instanceof MeshError ? e.cause + ' ' + e.message : (e as Error).message}`);
    if (e instanceof MeshError) {
      if (e.cause === 'untrusted') return { ok: false, error: e.message, untrustedHash: e.extra?.hash };
      if (e.cause === 'noauth' && /token/i.test(e.message)) return { ok: false, error: 'Two-factor code required', needToken: true };
      return { ok: false, error: e.message === e.cause ? `Login failed (${e.cause})` : e.message };
    }
    return { ok: false, error: 'Invalid server URL' };
  }
}

// One running instance; a second launch (e.g. from a browser link) is forwarded to it.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); } // this process only hands its command line to the running instance and must not start anything itself
else {
  app.on('second-instance', (_e, argv) => { const l = linkOf(argv); if (l) handleLaunchUrl(l); else if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.on('open-url', (e, url) => { e.preventDefault(); handleLaunchUrl(url); }); // macOS
}
app.setAsDefaultProtocolClient(PROTOCOL);

app.whenReady().then(async () => {
  if (!gotLock) return;
  mark('app ready');
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  initDiagnostics();
  // Direct mode (sign-in screen + device list) is OFF unless machine policy turns it on. Read asynchronously; failure = off.
  directMode = await readDirectMode({ isPackaged: app.isPackaged });
  log(`direct mode ${directMode ? 'ON (machine policy)' : 'off'}`);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    { label: 'Help', submenu: [{ label: 'Check for updates...', click: () => { void manualUpdateCheck(BrowserWindow.getFocusedWindow() ?? win); } }, { label: 'Open log folder', click: () => openLogDir() }, { label: `Version ${app.getVersion()}`, enabled: false }] },
  ]));
  initUpdater();

  launch = new LaunchManager({
    store: new OriginStore(path.join(app.getPath('userData'), 'trusted-origins.json')),
    prompter: electronPrompter,
    transport: electronTransport,
    clientInfo: { app: 'rivet-console', version: app.getVersion(), platform: process.platform },
    allowDevLocalhost: DEV_LOCALHOST,
    maxLinksPerMinute: TEST_LINK_RATE,
    probeCert,
    createClient: (server, pin, domain) => new MeshClient(server, pin, domain),
    openSession: openLaunchSession,
    showNotice,
    status: pushStatus,
    log,
    drain: (c, node) => new Promise<void>((resolve) => {
      // a drop that is still being enumerated has no jobs yet: wait for it to queue them, then for the queue to go idle
      void whenDropsQueued(c).then(() => {
        const q = getTransferQueue(c, node); if (q.active === 0) return resolve();
        const t = setTimeout(resolve, 10 * 60 * 1000); q.once('idle', () => { clearTimeout(t); resolve(); });
      });
    }),
  });
  // Audit hooks: events from windows that belong to a launch session are reported to Core; direct-mode windows report nothing.
  setFilesAudit((c, ev) => launch?.sessionOf(c)?.reporter.add(ev.type, ev));

  // Each window resolves its own client; the direct-mode getter below only serves windows opened from the direct device list.
  registerTerminalIpc(() => client);
  registerFilesIpc(ipcMain);
  registerChat(ipcMain, () => client);
  desktop = registerDesktop(ipcMain, {
    getClient: () => client,
    ...(TEST_CLOSE ? { confirmClose: async () => TEST_CLOSE } : {}),
    // The upload runs on the client that belongs to THIS window: a launch session's own client, or (direct mode) the signed-in one.
    // No client means no upload and a visible message, never a silent drop.
    onDrop: (d) => handleDesktopDrop({
      sessionOf: (c) => launch?.sessionOf(c),
      directOs: (nodeid) => devices.find((x) => x.id === nodeid)?.os,
      upload: async (c, nodeid, paths, dir) => {
        const q = getTransferQueue(c, nodeid);
        const b = await uploadToDevice(c, nodeid, paths, dir, 'rename', { createDir: true });
        return { queue: q, ids: b.ids };
      },
      dropDir, log,
    }, { nodeid: d.nodeid, paths: d.paths, client: d.client }),
    prefs: new Prefs(path.join(app.getPath('userData'), 'prefs.json')),
    onClipSync: (i) => launch?.sessionOf(i.client)?.reporter.add(i.on ? 'clipboard_sync_on' : 'clipboard_sync_off'),
  });

  const denied = { ok: false as const, error: 'Direct sign-in is turned off by your administrator. Launch sessions from Rivet.' };
  ipcMain.handle('device:open', (_e, a: { kind: Kind; node: string }) => (!directMode ? denied : KINDS.includes(a?.kind) && NODE_RE.test(a?.node || '') ? openSession(a.kind, a.node) : { ok: false, error: 'Invalid request' }));
  ipcMain.handle('creds:canPersist', () => directMode && canPersist());
  ipcMain.handle('creds:load', () => { if (!directMode) return null; const c = loadCredentials(); return c ? { server: c.server } : null; });
  ipcMain.handle('auth:login', (_e, d: LoginArgs) => (directMode ? doLogin(d) : denied));
  ipcMain.handle('auth:logout', () => { if (!directMode) return false; clearCredentials(); client?.close(); return true; });
  ipcMain.handle('devices:list', () => (directMode ? devices : []));
  ipcMain.handle('updates:check', async () => { const r = await manualUpdateCheck(win); return { status: r.status, message: r.message }; });
  ipcMain.handle('status:get', () => ({ version: app.getVersion(), directMode, messages: statusLog.slice() }));

  win = createWindow();
  mark('window created');
  win.once('ready-to-show', () => mark('first paint (ready-to-show)'));
  win.webContents.once('did-finish-load', () => mark('page loaded'));
  appReady = true;
  const l0 = linkOf(process.argv); if (l0) earlyLinks.unshift(l0);
  const flushLinks = () => { for (const l of earlyLinks.splice(0)) launch!.handleLink(l); };

  if (!directMode) {
    win.setSize(460, 390); win.center();
    await win.loadFile(page('status.html'));
    flushLinks();
    return;
  }
  flushLinks();
  // Silent sign-in with the stored login token, if any.
  const saved = loadCredentials();
  if (saved) {
    const r = await doLogin({ server: saved.server, user: saved.user, pass: saved.pass, remember: false });
    if (r.ok) return;
    clearCredentials();
  }
  win.loadFile(page('login.html'));
});

app.on('window-all-closed', async () => {
  // Let a launch that is still starting finish (it opens a window), and let final audit reports go out, before quitting.
  // A running file transfer keeps the app alive until it finishes (the window-close prompt already let the technician cancel it):
  // the 15 s grace counts from the last moment a transfer was active; the hard cap is the drain's own 10 minutes plus margin.
  const start = Date.now(); let t0 = start, told = false;
  while (launch && (launch.busy > 0 || launch.activeSessions > 0)) {
    const xfer = anyTransferActive() || dropsInFlight() > 0;
    if (xfer) { t0 = Date.now(); if (!told) { told = true; log('quit deferred: a file transfer is still running'); try { if (Notification.isSupported()) new Notification({ title: 'Rivet Console', body: 'A file transfer is still running. Rivet Console will close when it finishes.' }).show(); } catch { /* notification is best effort */ } } }
    if (Date.now() - t0 >= 15000 || Date.now() - start >= 11 * 60 * 1000) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (BrowserWindow.getAllWindows().length === 0) app.quit();
});

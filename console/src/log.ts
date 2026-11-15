import { app, BrowserWindow, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

// Plain-text diagnostic log in <userData>/logs/console.log (rotated at 2 MB, one backup).
// NEVER log credentials, tokens, cookies or message/clipboard contents. Log events and error messages only.
let file = '';
function ensure(): string {
  if (file) return file;
  const dir = path.join(app.getPath('userData'), 'logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
  file = path.join(dir, 'console.log');
  try { if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, file + '.1'); } catch { /* new file */ }
  return file;
}
/** Startup timing: ms since the OS created this process (Electron's own boot is included), written to the log as `startup: <what> +N ms`. */
export function mark(what: string): void {
  let t = 0; try { t = Date.now() - (process as any).getCreationTime(); } catch { /* not in Electron */ }
  log(`startup: ${what} +${Math.round(t)} ms`);
}
export function logDir(): string { return path.dirname(ensure()); }
// One descriptor kept open for the life of the process: a write is a single syscall, with no open/close per line (that pair is what real-time
// antivirus and indexers hook on Windows). Lines still go straight to the OS (no in-process buffer), so nothing is lost on a crash.
const MAX_LOG = 2 * 1024 * 1024;
let fd = -1, written = 0, sinceCheck = 0;
function openLog(): number {
  const f = ensure();
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); } catch { /* best effort */ }
  try { written = fs.statSync(f).size; } catch { written = 0; }
  return fs.openSync(f, 'a');
}
export function log(msg: string): void {
  try {
    const line = `${new Date().toISOString()} ${msg}\n`;
    if (fd < 0) fd = openLog();
    if (fd >= 0 && ++sinceCheck >= 64) { sinceCheck = 0; if (!fs.existsSync(file)) { try { fs.closeSync(fd); } catch { /* ignore */ } fd = openLog(); } } // user deleted the log while we hold it
    if (written > MAX_LOG) { // rotate while running too, not only at start-up
      try { fs.closeSync(fd); } catch { /* ignore */ }
      fd = -1;
      try { fs.renameSync(file, file + '.1'); } catch { /* another instance has it, or gone */ }
      fd = openLog();
    }
    written += fs.writeSync(fd, line);
  } catch {
    // disk full, file deleted or locked: drop the descriptor so the next line retries; never throw from logging
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* ignore */ } fd = -1; }
  }
}

/** Process-wide diagnostics: crashes, unresponsive windows, and main-process stalls (event-loop lag). */
export function initDiagnostics(): void {
  log(`start v${app.getVersion()} electron ${process.versions.electron} ${process.platform} ${process.arch} packaged=${app.isPackaged}`);
  process.on('uncaughtException', (e) => log(`uncaughtException: ${e && (e.stack || e.message)}`));
  process.on('unhandledRejection', (e: any) => log(`unhandledRejection: ${e && (e.stack || e.message || e)}`));
  app.on('render-process-gone', (_e, wc, d) => log(`render-process-gone: ${d.reason} (${d.exitCode}) url=${wc.getURL().split('?')[0]}`));
  app.on('child-process-gone', (_e, d) => log(`child-process-gone: ${d.type} ${d.reason} (${d.exitCode})`));
  app.on('browser-window-created', (_e, w: BrowserWindow) => {
    const t = () => { try { return w.getTitle(); } catch { return '?'; } };
    log(`window created: ${t()}`);
    w.on('unresponsive', () => log(`window UNRESPONSIVE: ${t()}`));
    w.on('responsive', () => log(`window responsive again: ${t()}`));
    w.on('closed', () => log(`window closed: ${t()}`));
  });
  // Main-process stall detector: a timer that fires >1.5 s late means something blocked the main thread.
  let last = Date.now();
  setInterval(() => { const now = Date.now(), lag = now - last - 500; if (lag > 1500) log(`MAIN PROCESS STALL ${lag} ms`); last = now; }, 500).unref();
}
export function openLogDir(): void { shell.openPath(logDir()).catch(() => { /* ignore */ }); }

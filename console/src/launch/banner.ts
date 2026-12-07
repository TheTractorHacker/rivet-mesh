// Technician-side banner for `notice: "notify"`. It says only what is true: the client has a notify policy, and this console cannot
// notify the end user (only the Mesh device group's consent flags can). The text is a constant; no remote string is injected.
import type { BrowserWindow } from 'electron';

export const NOTICE_TEXT = 'This client has a notify policy. This console cannot notify the end user; only the Mesh device group consent settings can.';

export function noticeScript(): string {
  return `(() => {
    if (document.getElementById('rivet-notice') || !document.body) return;
    const d = document.createElement('div'); d.id = 'rivet-notice'; d.setAttribute('role', 'status');
    d.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#92602a;color:#fff;font:12px system-ui,sans-serif;padding:6px 10px;display:flex;gap:10px;align-items:center';
    const t = document.createElement('span'); t.style.flex = '1'; t.textContent = ${JSON.stringify(NOTICE_TEXT)};
    const b = document.createElement('button'); b.textContent = 'Dismiss'; b.addEventListener('click', () => d.remove());
    d.append(t, b); (document.body || document.documentElement).appendChild(d);
    // The bar must not cover the bottom of the window (the remote taskbar, the last terminal line, the transfer list): reserve its height.
    const bd = document.body, prev = [bd.style.paddingBottom, bd.style.boxSizing];
    bd.style.boxSizing = 'border-box'; bd.style.paddingBottom = d.offsetHeight + 'px';
    const rs = () => { if (d.isConnected) bd.style.paddingBottom = d.offsetHeight + 'px'; }; window.addEventListener('resize', rs);
    b.addEventListener('click', () => { bd.style.paddingBottom = prev[0]; bd.style.boxSizing = prev[1]; window.removeEventListener('resize', rs); });
  })()`;
}

/** Show the banner in a window now and after every load. */
export function showNotice(win: BrowserWindow): void {
  const inject = () => { if (!win.isDestroyed()) win.webContents.executeJavaScript(noticeScript()).catch(() => { /* page gone */ }); };
  win.webContents.on('did-finish-load', inject);
  if (!win.webContents.isLoading()) inject();
}

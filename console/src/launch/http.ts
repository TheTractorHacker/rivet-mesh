// Minimal HTTP transport for talking to Rivet Core. The default implementation uses Electron's `net` (Chromium network stack,
// OS trust store, proxy settings), never follows redirects, enforces a timeout and a response size cap.
// Tests inject their own Transport. Nothing here logs request bodies, headers or URLs beyond the host.

export interface HttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxBytes: number;
}
export interface HttpResponse { status: number; headers: Record<string, string>; body: string }
export type HttpErrorKind = 'timeout' | 'too_large' | 'redirect' | 'network';
export class HttpError extends Error { constructor(public kind: HttpErrorKind, msg?: string) { super(msg || kind); } }
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

/** Production transport: Electron net. Redirects are an error, not followed. Cookies are not used. */
export const electronTransport: Transport = (req) => new Promise((resolve, reject) => {
  const { net } = require('electron') as typeof import('electron');
  let settled = false;
  const done = (f: () => void) => { if (!settled) { settled = true; clearTimeout(timer); f(); } };
  const r = net.request({ url: req.url, method: req.method, redirect: 'error', useSessionCookies: false, credentials: 'omit' } as any);
  const timer = setTimeout(() => { done(() => reject(new HttpError('timeout'))); try { r.abort(); } catch { /* done */ } }, req.timeoutMs);
  for (const [k, v] of Object.entries(req.headers)) r.setHeader(k, v);
  r.on('redirect', () => { done(() => reject(new HttpError('redirect'))); try { r.abort(); } catch { /* done */ } });
  r.on('error', (e: Error) => done(() => reject(new HttpError(/redirect/i.test(String(e && e.message)) ? 'redirect' : 'network'))));
  r.on('abort', () => done(() => reject(new HttpError('network'))));
  r.on('response', (res) => {
    const status = res.statusCode;
    if (status >= 300 && status < 400) { done(() => reject(new HttpError('redirect'))); try { r.abort(); } catch { /* done */ } return; }
    const chunks: Buffer[] = []; let n = 0;
    res.on('data', (c: Buffer) => {
      n += c.length;
      if (n > req.maxBytes) { done(() => reject(new HttpError('too_large'))); try { r.abort(); } catch { /* done */ } return; }
      chunks.push(c);
    });
    res.on('end', () => done(() => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') });
    }));
    res.on('error', () => done(() => reject(new HttpError('network'))));
  });
  r.write(req.body);
  r.end();
});

/** Node http(s) transport with the same rules (no redirects, timeout, size cap). Used by unit/integration tests outside Electron. */
export const nodeTransport: Transport = (req) => new Promise((resolve, reject) => {
  const u = new URL(req.url);
  const mod = u.protocol === 'https:' ? require('https') : require('http');
  let settled = false;
  const done = (f: () => void) => { if (!settled) { settled = true; clearTimeout(timer); f(); } };
  const r = mod.request(req.url, { method: req.method, headers: { ...req.headers, 'content-length': Buffer.byteLength(req.body) } }, (res: any) => {
    const status: number = res.statusCode;
    if (status >= 300 && status < 400) { done(() => reject(new HttpError('redirect'))); res.destroy(); return; }
    const chunks: Buffer[] = []; let n = 0;
    res.on('data', (c: Buffer) => { n += c.length; if (n > req.maxBytes) { done(() => reject(new HttpError('too_large'))); res.destroy(); return; } chunks.push(c); });
    res.on('end', () => done(() => resolve({ status, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), body: Buffer.concat(chunks).toString('utf8') })));
    res.on('error', () => done(() => reject(new HttpError('network'))));
  });
  const timer = setTimeout(() => { done(() => reject(new HttpError('timeout'))); r.destroy(); }, req.timeoutMs);
  r.on('error', () => done(() => reject(new HttpError('network'))));
  r.write(req.body); r.end();
});

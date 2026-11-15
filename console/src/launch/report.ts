// Best-effort audit event reporter to Rivet Core (contract section 5). Reports are supplementary: failure NEVER blocks a session.
// Never sent: clipboard text, chat text, file contents, cookies, codes. File paths only when Core said report.paths is true.
// The bearer token is only ever placed in the Authorization header; it is not logged.
import { Transport } from './http';
import { CONTROL_RE } from './redeem';

export const REPORT_TYPES = ['session_start', 'session_end', 'file_upload', 'file_download', 'file_delete', 'file_rename', 'file_mkdir', 'clipboard_sync_on', 'clipboard_sync_off'] as const;
export type ReportType = typeof REPORT_TYPES[number];
export interface ReportEvent { type: ReportType; ts: string; kind: string; node: string; result: 'ok' | 'error' | 'cancelled'; bytes?: number; count?: number; path?: string }
export interface ReportExtra { result?: 'ok' | 'error' | 'cancelled'; bytes?: number; count?: number; path?: string }

export const MAX_PATH_CHARS = 256;
const MAX_QUEUE = 500, BATCH = 100;


/** Remove control characters (incl. bidi/line separators) and cap at 256 characters. */
export function sanitisePath(p: unknown): string {
  if (typeof p !== 'string') return '';
  return Array.from(p.replace(CONTROL_RE, '')).slice(0, MAX_PATH_CHARS).join('');
}
const nonNegInt = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined);

export interface ReporterOptions {
  url: string; token: string; sessionId: string; kind: string; node: string;
  /** From the redeem response (report.paths). When false no path is ever included. */
  paths: boolean;
  transport: Transport;
  flushMs?: number;
  log?: (msg: string) => void;
}

export class Reporter {
  private queue: ReportEvent[] = [];
  private timer?: NodeJS.Timeout;
  private busy: Promise<void> = Promise.resolve();
  private stopped = false;
  /** Set when Core refuses the token (401/403/404): nothing more is sent. */
  dead = false;
  constructor(private o: ReporterOptions) {
    this.timer = setInterval(() => { void this.flush(); }, o.flushMs ?? 5000);
    this.timer.unref?.();
  }

  /** Build and enqueue an event. Unknown types are dropped. Cheap and synchronous; never throws. */
  add(type: ReportType, x: ReportExtra = {}): void {
    try {
      if (this.stopped || this.dead || !(REPORT_TYPES as readonly string[]).includes(type)) return;
      const e: ReportEvent = { type, ts: new Date().toISOString(), kind: this.o.kind, node: this.o.node, result: x.result === 'error' || x.result === 'cancelled' ? x.result : 'ok' };
      const b = nonNegInt(x.bytes), c = nonNegInt(x.count);
      if (b !== undefined) e.bytes = b;
      if (c !== undefined) e.count = c;
      if (this.o.paths && x.path) { const p = sanitisePath(x.path); if (p) e.path = p; }
      this.queue.push(e);
      if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE); // drop oldest
    } catch { /* reporting must never throw into a session */ }
  }

  /** Send queued events in batches. Failed batches stay queued for the next flush. Never rejects. */
  flush(force = false): Promise<void> {
    this.busy = this.busy.then(() => this.drain(force)).catch(() => { /* never rejects */ });
    return this.busy;
  }
  private failures = 0;
  private nextAttemptAt = 0;
  /** Up to 100 events and ~28 KB per request (Core's limits are 100 events / 32 KB). */
  private takeBatch(): ReportEvent[] {
    const out: ReportEvent[] = []; let size = 0;
    for (const e of this.queue) { const n = JSON.stringify(e).length + 1; if (out.length >= BATCH || (out.length && size + n > 28 * 1024)) break; out.push(e); size += n; }
    return out;
  }
  private async drain(force = false): Promise<void> {
    while (this.queue.length && !this.dead) {
      if (!force && Date.now() < this.nextAttemptAt) return; // backing off
      const batch = this.takeBatch();
      let status = 0;
      try {
        const r = await this.o.transport({
          url: this.o.url, method: 'POST', timeoutMs: 8000, maxBytes: 16 * 1024,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.token}` },
          body: JSON.stringify({ session_id: this.o.sessionId, events: batch }),
        });
        status = r.status;
      } catch { status = 0; }
      if (status >= 200 && status < 300) { this.queue.splice(0, batch.length); this.failures = 0; continue; }
      if (status === 400 || status === 413) { this.queue.splice(0, batch.length); this.o.log?.(`report: batch rejected (${status}), dropped`); continue; } // no blind retry
      if (status === 401 || status === 403 || status === 404) { this.dead = true; this.queue = []; this.o.log?.(`report: refused by Core (${status}); reporting stopped for this session`); return; }
      // network error, 429, 5xx: back off (1 s, 2 s, 4 s), give up on this batch after 3 retries
      if (++this.failures > 3) { this.queue.splice(0, batch.length); this.failures = 0; this.o.log?.('report: batch dropped after 3 retries'); continue; }
      this.nextAttemptAt = Date.now() + Math.min(30000, 1000 * 2 ** (this.failures - 1));
      return;
    }
  }

  /** Final flush (a few quick retries), then stop the timer. Call after queuing session_end. */
  async end(): Promise<void> {
    for (let i = 0; i < 3 && this.queue.length && !this.dead; i++) { await this.flush(true); if (this.queue.length) await new Promise((r) => setTimeout(r, 400)); }
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.queue.length) this.o.log?.(`report: ${this.queue.length} event(s) could not be delivered`);
    this.queue = [];
  }
  get pending(): number { return this.queue.length; }
}

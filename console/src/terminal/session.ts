import { EventEmitter } from 'events';
import { MeshClient, MeshError } from '../mesh';
import { openTunnel, Tunnel } from '../tunnel';

const CTRL = '102938';
const MAX_STATUS = 2000;

/** Terminal protocols (docs/PROTOCOL.md section 4): 1 admin shell, 6 admin PowerShell, 8 user shell, 9 user PowerShell. */
export const TERMINAL_PROTOCOLS = [1, 6, 8, 9] as const;
export type TermProtocol = 1 | 6 | 8 | 9;
export const isTermProtocol = (p: unknown): p is TermProtocol => TERMINAL_PROTOCOLS.includes(p as TermProtocol);

export interface TermOptions { cols?: number; rows?: number; tsid?: number }
export interface TermStatus { kind: 'console' | 'info'; text: string | null; msgid?: number }

const clampDim = (n: unknown, d: number) => { const v = Math.floor(Number(n)); return Number.isFinite(v) && v >= 1 && v <= 1000 ? v : d; };

/**
 * One terminal on one device. Re-openable: after 'ended' (or close()) call open() again to get a fresh tunnel.
 * Events:
 *  'data'   (Buffer)             terminal output bytes
 *  'status' (TermStatus)         in-band console/consent text from the agent (null text = cleared)
 *  'ended'  ({reason, message?}) tunnel gone; reason is 'closed' (remote/network), 'user' (close()) or 'error'
 */
export class TerminalSession extends EventEmitter {
  private tunnel?: Tunnel;
  private gen = 0;
  cols: number; rows: number;
  constructor(private client: MeshClient, readonly nodeid: string, readonly protocol: TermProtocol = 1, opts: TermOptions = {}) {
    super();
    if (!isTermProtocol(protocol)) throw new MeshError('badargs', 'Unsupported terminal protocol');
    this.cols = clampDim(opts.cols, 80); this.rows = clampDim(opts.rows, 25);
    this.tsid = opts.tsid;
  }
  private tsid?: number;
  private lastStatus: string | null = null;
  get active() { return !!this.tunnel?.ready; }

  async open(): Promise<void> {
    if (this.tunnel) throw new MeshError('state', 'Session already open');
    const gen = ++this.gen;
    const options: Record<string, unknown> = { cols: this.cols, rows: this.rows, protocol: this.protocol };
    if (typeof this.tsid === 'number') options.tsid = this.tsid;
    const t = await openTunnel(this.client, this.nodeid, this.protocol, options);
    if (gen !== this.gen) { t.close(); throw new MeshError('closed', 'Session closed while opening'); }
    this.tunnel = t; this.lastStatus = null;
    t.on('binary', (b: Buffer) => { if (this.tunnel === t) this.emit('data', b); });
    t.on('text', (s: string) => { if (this.tunnel === t) this.emit('data', Buffer.from(s, 'utf8')); });
    t.on('ctrl', (m: any) => {
      if (this.tunnel !== t) return;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'console') {
        const text = typeof m.msg === 'string' && m.msg ? m.msg.slice(0, MAX_STATUS) : null;
        this.lastStatus = text;
        this.emit('status', { kind: 'console', text, msgid: typeof m.msgid === 'number' ? m.msgid : undefined } as TermStatus);
      } else if (m.type === 'close') this.end('closed');
    });
    t.on('error-frame', () => { /* a listener threw on a malformed frame; drop it, keep the session */ });
    t.on('close', () => this.end('closed'));
  }

  private end(reason: 'closed' | 'user' | 'error', message?: string) {
    if (!this.tunnel) return;
    const t = this.tunnel; this.tunnel = undefined;
    t.removeAllListeners('binary'); t.removeAllListeners('text'); t.removeAllListeners('ctrl');
    t.close();
    this.emit('ended', { reason, message: message ?? (reason === 'closed' && this.lastStatus ? this.lastStatus : undefined) });
  }

  /** Backpressure: stop/resume reading from the relay socket. */
  pause() { this.tunnel?.pause(); }
  resume() { this.tunnel?.resume(); }

  /** Keystrokes / pasted text. Sent as binary application frames (tunnel.ts). */
  write(data: string | Uint8Array) {
    if (!this.tunnel?.ready) return;
    if (typeof data === 'string') this.tunnel.sendText(data); else this.tunnel.sendBinary(data);
  }

  resize(cols: number, rows: number) {
    this.cols = clampDim(cols, this.cols); this.rows = clampDim(rows, this.rows);
    this.tunnel?.sendCtrlText(JSON.stringify({ ctrlChannel: CTRL, type: 'termsize', cols: this.cols, rows: this.rows }));
  }

  close() {
    this.gen++; // aborts an in-flight open()
    this.end('user');
  }
}

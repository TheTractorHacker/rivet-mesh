import WebSocket from 'ws';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import { MeshClient, MeshError } from './mesh';

// Relay protocol numbers (docs/PROTOCOL.md section 4, meshrelay.js:42-57).
export const enum Proto { Terminal = 1, Desktop = 2, Files = 5, AdminPowerShell = 6 }

const CTRL = '102938'; // in-band control channel marker

/** Emit to listeners; a listener that throws on a malformed frame is reported on 'error-frame', never thrown into the socket handler. */
function safeEmit(t: EventEmitter, ev: string, arg: unknown) {
  try { t.emit(ev, arg); } catch (e) { if (t.listenerCount('error-frame')) t.emit('error-frame', e); }
}

/**
 * One relay tunnel to a device. Emits:
 *  'text'   (string)  application text frames (e.g. files-channel JSON)
 *  'binary' (Buffer)  application binary frames (e.g. desktop tiles, terminal bytes, file chunks)
 *  'rtt'    (number)  round-trip time in ms, answer to probeRtt()
 *  'ctrl'   (object)  in-band control messages (console consent text, metadata, close)
 *  'close'
 */
export class Tunnel extends EventEmitter {
  private ws!: WebSocket;
  ready = false;
  constructor(public readonly protocol: number) { super(); }

  /** @internal */ attach(ws: WebSocket) { this.ws = ws; }
  /**
   * Application data. The MeshCentral web client sends ALL application payloads (keystrokes, JSON commands)
   * as BINARY frames (UTF-8 encoded); the agent ignores them as text frames. See agent-redir-ws-0.1.1.js:259-281.
   */
  sendText(s: string) { this.sendBinary(Buffer.from(s, 'utf8')); }
  /** Round-trip probe over the in-band control channel (what MeshCentral's web UI shows as latency). The answer arrives as an 'rtt' event in ms. */
  probeRtt() { this.sendCtrlText(JSON.stringify({ ctrlChannel: CTRL, type: 'rtt', time: Date.now() })); }
  sendJson(o: unknown) { this.sendText(JSON.stringify(o)); }
  sendBinary(b: Buffer | Uint8Array) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(b, { binary: true }); }
  /** Handshake and in-band control only: these ARE text frames (options JSON, protocol number, ctrlChannel). */
  sendCtrlText(s: string) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(s); }
  /** Pause/resume the underlying socket for backpressure. */
  pause() { (this.ws as any)?._socket?.pause(); }
  resume() { (this.ws as any)?._socket?.resume(); }
  get bufferedAmount() { return this.ws?.bufferedAmount ?? 0; }
  close() { try { this.ws?.close(); } catch { /* already closed */ } }
}

/**
 * Open a tunnel to `nodeid` for `protocol` (docs/PROTOCOL.md section 4):
 *  1. get cookies, 2. open the relay socket with a self-chosen id, 3. ask the agent to dial back (within 15 s),
 *  4. wait for the server's 'c', 5. send options JSON (optional) then the protocol number.
 */
export async function openTunnel(c: MeshClient, nodeid: string, protocol: number, options?: Record<string, unknown>): Promise<Tunnel> {
  const { cookie, rcookie } = await c.authCookie();
  const id = crypto.randomBytes(12).toString('hex');
  const url = c.wsUrl('meshrelay.ashx', `browser=1&p=${protocol}&nodeid=${encodeURIComponent(nodeid)}&id=${id}&auth=${encodeURIComponent(cookie)}`);

  const t = new Tunnel(protocol);
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url, c.wsOptions());
    t.attach(ws);
    let settled = false;
    const fail = (e: Error) => { if (!settled) { settled = true; reject(e); } };
    const timer = setTimeout(() => { fail(new MeshError('timeout', 'Device did not answer (offline or relay blocked)')); try { ws.close(); } catch { /* closing */ } }, 20000);

    ws.on('open', () => {
      // Tell the server to route a dial-back request to the agent.
      c.send({ action: 'msg', type: 'tunnel', nodeid, usage: protocol, value: `*${c.domainPrefix}/meshrelay.ashx?p=${protocol}&nodeid=${encodeURIComponent(nodeid)}&id=${id}&rauth=${encodeURIComponent(rcookie)}` });
    });
    ws.on('message', (data, isBinary) => {
      if (!t.ready) {
        // Server sends text 'c' (or 'cr' when recording) once both sides are paired.
        const txt = isBinary ? '' : data.toString();
        if (txt === 'c' || txt === 'cr') {
          t.ready = true; settled = true; clearTimeout(timer);
          if (options) t.sendCtrlText(JSON.stringify({ ...options, type: 'options' }));
          t.sendCtrlText(String(protocol));
          resolve();
        }
        return;
      }
      if (isBinary) return safeEmit(t, 'binary', data as Buffer);
      const txt = data.toString();
      if (txt.charCodeAt(0) === 123 && txt.includes(CTRL)) { // '{' and our marker: in-band control JSON
        try {
          const m = JSON.parse(txt);
          if (m.ctrlChannel === CTRL) {
            if (m.type === 'ping') t.sendCtrlText(JSON.stringify({ ctrlChannel: CTRL, type: 'pong' }));
            else if (m.type === 'rtt') { const ms = typeof m.time === 'number' ? Date.now() - m.time : NaN; if (ms >= 0 && ms < 600000) safeEmit(t, 'rtt', ms); } // echo of our own rtt probe (the agent answers it)
            else if (m.type !== 'pong') safeEmit(t, 'ctrl', m); // webrtc offers etc. are surfaced but ignored by default
            return;
          }
        } catch { /* not control JSON */ }
      }
      safeEmit(t, 'text', txt);
    });
    ws.on('error', (e) => fail(new MeshError('network', e.message)));
    ws.on('close', () => { fail(new MeshError('closed', 'Tunnel closed before it was ready')); t.ready = false; t.emit('close'); });
  });
  return t;
}

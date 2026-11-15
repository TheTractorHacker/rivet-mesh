import WebSocket from 'ws';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import { MeshClient, MeshError } from '../mesh';

// Wire protocol: docs/CHAT.md (MeshCentral meshrelay.js messenger relay + views/messenger.handlebars).
// Both ends are web pages in the original design, so chat frames are TEXT JSON frames
// (unlike agent tunnels, where application data is binary).

const CTRL = '102938';
export const MAX_TEXT = 8000;           // longest chat message we send or accept
const MAX_HISTORY = 5000;
const RELAY_HOLD_MS = 15000;            // server drops an unpaired messenger relay after 15 s (meshrelay.js:~640)

export type ChatState = 'idle' | 'connecting' | 'waiting' | 'connected' | 'ended';
export type ChatFrom = 'tech' | 'user' | 'system';
export interface ChatMessage { seq: number; from: ChatFrom; text: string; ts: number }
export interface ChatOptions {
  /** Server-side user id (`user/<domain>/<name>`). With it we use the server's own `meshmessenger` request (needs the Chat/Notify right). */
  userid?: string;
  /** auto: official request if userid is known, else openUrl. */
  mode?: 'auto' | 'official' | 'url';
  /** How long to keep waiting for the end user to open the chat page. Default 5 minutes. */
  waitMs?: number;
  /** Name shown in transcripts for the technician. */
  techName?: string;
  /** Device display name for transcripts. */
  deviceName?: string;
}

export const sanitizeText = (s: unknown): string =>
  String(s).replace(/\u0000/g, '').slice(0, MAX_TEXT);

/** Build the messenger relay id the way the server does: meshmessenger/<enc nodeid>/<enc userid>. */
export function messengerId(nodeid: string, userid: string): string {
  return 'meshmessenger/' + encodeURIComponent(nodeid) + '/' + encodeURIComponent(userid);
}

export class ChatSession extends EventEmitter {
  state: ChatState = 'idle';
  readonly history: ChatMessage[] = [];
  readonly startedAt = Date.now();
  endedAt?: number;
  peerTyping = false;
  private seq = 0;
  private ws?: WebSocket;
  private gen = 0;                      // invalidates stale sockets after close()/reopen
  private deadline = 0;
  private asked = false;
  private id = '';
  private localTyping = false;
  private retry?: NodeJS.Timeout;
  private deadTimer?: NodeJS.Timeout;

  constructor(private c: MeshClient, public readonly nodeid: string, public readonly opts: ChatOptions = {}) { super(); }

  get deviceName() { return this.opts.deviceName || this.nodeid; }

  private setState(s: ChatState, detail?: string) {
    if (this.state === s) return;
    this.state = s; this.emit('state', { state: s, detail });
  }
  private addMessage(from: ChatFrom, text: string): ChatMessage {
    const m: ChatMessage = { seq: ++this.seq, from, text, ts: Date.now() };
    this.history.push(m); if (this.history.length > MAX_HISTORY) this.history.shift();
    this.emit('message', m); return m;
  }

  /**
   * Open the chat channel and ask the device to show the chat page to its user.
   * Resolves as soon as the relay accepted us (state 'waiting'); 'state' fires 'connected' when the end user arrives.
   * Can be called again after 'ended'; history is kept.
   */
  async open(): Promise<void> {
    if (this.state !== 'idle' && this.state !== 'ended') throw new MeshError('state', 'Chat is already open');
    this.gen++; this.asked = false; this.endedAt = undefined; this.peerTyping = false; this.localTyping = false;
    this.deadline = Date.now() + (this.opts.waitMs ?? 300000);
    const userid = this.userid();
    this.id = messengerId(this.nodeid, userid ?? ('user//' + crypto.randomBytes(12).toString('hex')));
    this.setState('connecting');
    const gen = this.gen;
    try { await this.dial(true, gen); }
    catch (e) { if (gen === this.gen) { this.gen++; this.setState('ended', 'failed'); this.endedAt = Date.now(); } throw e; }
    if (gen !== this.gen || (this.state as ChatState) !== 'waiting') return; // closed while connecting: the session already ended
    this.armDeadTimer();
    this.addMessage('system', 'Waiting for the user to open the chat window on the device...');
  }

  private armDeadTimer() {
    if (this.deadTimer) clearTimeout(this.deadTimer);
    this.deadTimer = setTimeout(() => { if (this.state === 'waiting') this.finish('no-user', 'The user did not open the chat'); }, Math.max(1000, this.deadline - Date.now()));
  }

  /** Re-join the relay later. The generation is captured when the timer is scheduled so a timer that outlives finish() is inert. */
  private scheduleRetry(gen: number, ms: number, failures: number) {
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (gen !== this.gen || this.state !== 'waiting') return;
      this.dial(false, gen).catch(() => {
        if (gen !== this.gen || this.state !== 'waiting') return;
        if (failures < 1) this.scheduleRetry(gen, 2000, failures + 1);
        else this.finish('network', 'Lost connection to the server');
      });
    }, ms);
  }

  /** Base path of the server URL (domain prefix such as /mydomain), no trailing slash; '' for the default domain. */
  private basePath(): string { return this.c.domainPrefix || new URL(this.c.server).pathname.replace(/\/+$/, ''); }

  /** Whichever user id we can learn: option, then anything MeshClient exposes. */
  private userid(): string | undefined {
    // SECURITY: official mode uses a predictable relay id (meshmessenger/<node>/<userid>) that the end-user side joins without
    // authentication (meshrelay.js has a TODO about binding the technician), so anyone knowing both ids could pre-join as the user.
    // 'auto' therefore always uses URL mode (random 96-bit id); official mode only when explicitly requested.
    const mode = this.opts.mode ?? 'auto';
    if (mode !== 'official') return undefined;
    const u = this.opts.userid || (this.c as any).userid || (this.c as any).userinfo?._id;
    if (typeof u === 'string' && /^user\/[^/]*\/.+/.test(u)) return u;
    throw new MeshError('userid', 'Server user id unknown; cannot use the official chat request');
  }

  /** Open one relay socket. `first` = report failure to open() instead of retrying. */
  private async dial(first: boolean, gen: number): Promise<void> {
    if (gen !== this.gen) return;
    const { cookie } = await this.c.authCookie();
    if (gen !== this.gen) return;
    const host = new URL(this.c.server).host;
    // The auth cookie is in the query string (as MeshCentral's own web client does); never log this URL.
    const url = `wss://${host}${this.basePath()}/meshrelay.ashx?id=${this.id}&auth=${encodeURIComponent(cookie)}`;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { ...this.c.wsOptions(), maxPayload: 1 << 20 });
      this.ws = ws;
      let opened = false;
      const t0 = Date.now();
      const to = setTimeout(() => { if (!opened) { try { ws.terminate(); } catch { /* gone */ } } }, 15000);
      // The server pauses its read side while a relay is unpaired and, after its 15 s hold, only sends a close frame:
      // our socket would sit in CLOSING for ~30 s. Drop it ourselves just after the hold so we can re-join.
      let hold: NodeJS.Timeout | undefined;
      ws.on('open', () => {
        opened = true; clearTimeout(to);
        hold = setTimeout(() => { if (this.state === 'waiting' && ws === this.ws) { try { ws.terminate(); } catch { /* gone */ } } }, RELAY_HOLD_MS + 1000);
        if (gen !== this.gen) { ws.close(); return resolve(); }
        if (this.state === 'connecting') this.setState('waiting');
        if (!this.asked) { this.asked = true; this.request(); }
        resolve();
      });
      ws.on('message', (data, isBinary) => { if (gen === this.gen && ws === this.ws) this.onFrame(data, isBinary); });
      ws.on('error', (e) => { clearTimeout(to); if (!opened) reject(new MeshError('network', e.message)); });
      ws.on('close', () => {
        clearTimeout(to); if (hold) clearTimeout(hold);
        if (gen !== this.gen || ws !== this.ws) return;
        if (!opened) return reject(new MeshError('closed', 'Chat relay refused the connection')); // dial()'s caller handles the retry
        if (this.state === 'connected') return this.finish('peer-closed', 'The user closed the chat');
        if (this.state === 'waiting' && Date.now() < this.deadline) {
          // Unpaired relays are dropped after 15 s; re-join immediately (without re-asking the device).
          const backoff = Date.now() - t0 < 1000 ? 1000 : 300; // 300 ms lets the server drop the old relay entry first
          this.scheduleRetry(gen, backoff, 0);
        } else if (this.state === 'waiting') this.finish('no-user', 'The user did not open the chat');
      });
    });
  }

  /** Tell the device to show the chat page. Each call opens another browser tab on the device. */
  private request() {
    const official = this.userid();
    if (official) this.c.send({ action: 'meshmessenger', nodeid: this.nodeid });
    else this.c.send({ action: 'msg', type: 'openUrl', nodeid: this.nodeid, url: `${new URL(this.c.server).origin}${this.basePath()}/messenger?id=${this.id}` });
  }

  /** Ask the device to open the chat page again (only while waiting). */
  askAgain(): boolean {
    if (this.state !== 'waiting') return false;
    this.deadline = Date.now() + (this.opts.waitMs ?? 300000);
    this.armDeadTimer();
    this.request(); this.addMessage('system', 'Asked the device to open the chat window again.');
    return true;
  }

  private onFrame(data: WebSocket.RawData, isBinary: boolean) {
    if (isBinary) return;
    const txt = data.toString();
    if (this.state !== 'connected') {
      if (txt === 'c' || txt === 'cr') {
        if (this.deadTimer) clearTimeout(this.deadTimer);
        this.setState('connected');
        this.addMessage('system', 'The user opened the chat.');
      }
      return;
    }
    if (txt.charCodeAt(0) !== 123) return;
    let m: any; try { m = JSON.parse(txt); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.ctrlChannel === CTRL) {
      if (m.type === 'ping') this.rawSend(JSON.stringify({ ctrlChannel: CTRL, type: 'pong' }));
      return; // 'image' (peer avatar), 'pong': not used
    }
    if (m.action === 'chat' && typeof m.msg === 'string') {
      this.setPeerTyping(false);
      const t = sanitizeText(m.msg); if (t.length) this.addMessage('user', t);
    } else if (m.action === 'outtext') this.setPeerTyping(m.value === true);
    // 'random', webRtc*, file*, videoStop, rtcSwitch: the web page's extras; deliberately ignored (we never start WebRTC)
  }
  private setPeerTyping(v: boolean) { if (this.peerTyping !== v) { this.peerTyping = v; this.emit('typing', v); } }
  private rawSend(s: string): boolean { if (this.ws?.readyState === WebSocket.OPEN) { this.ws.send(s); return true; } return false; }

  /** Send a chat message. Returns the stored message, or null when not connected / empty. */
  send(text: string): ChatMessage | null {
    if (this.state !== 'connected') return null;
    const t = sanitizeText(text); if (!t.trim().length) return null;
    if (!this.rawSend(JSON.stringify({ action: 'chat', msg: t }))) return null;
    this.localTyping = false;
    return this.addMessage('tech', t);
  }

  /** Tell the user we are typing (the web page sends this when its input becomes non-empty / empty). */
  setTyping(v: boolean) {
    if (this.state !== 'connected' || this.localTyping === v) return;
    if (this.rawSend(JSON.stringify({ action: 'outtext', value: v })) ) this.localTyping = v;
  }

  private finish(reason: string, message: string) {
    if (this.state === 'ended' || this.state === 'idle') return;
    this.gen++;
    if (this.retry) clearTimeout(this.retry); if (this.deadTimer) clearTimeout(this.deadTimer);
    this.retry = undefined; this.deadTimer = undefined;
    try { this.ws?.close(); } catch { /* gone */ }
    this.endedAt = Date.now(); this.setPeerTyping(false);
    this.addMessage('system', message);
    this.setState('ended', reason);
    this.emit('ended', { reason, message });
  }

  /** End the chat from our side. */
  close() { this.finish('local', 'Chat closed'); }
}

/** Plain-text transcript of the in-memory history (chat messages and notices). */
export function exportTranscript(s: Pick<ChatSession, 'history' | 'deviceName' | 'startedAt' | 'endedAt'> & { opts?: ChatOptions }): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const tech = s.opts?.techName || 'Technician';
  const lines = [`Chat transcript - ${s.deviceName}`, `Started: ${stamp(s.startedAt)}`, s.endedAt ? `Ended: ${stamp(s.endedAt)}` : 'Ended: (in progress)', ''];
  for (const m of s.history) {
    const who = m.from === 'tech' ? tech : m.from === 'user' ? 'User' : '***';
    lines.push(`[${stamp(m.ts)}] ${who}> ${m.text.replace(/\r?\n/g, '\n    ')}`);
  }
  return lines.join('\n') + '\n';
}

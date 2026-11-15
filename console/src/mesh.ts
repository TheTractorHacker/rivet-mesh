import WebSocket from 'ws';
import * as tls from 'tls';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';

// Protocol notes: docs/PROTOCOL.md sections 2-3 (MeshCentral 1.3.1).

export class MeshError extends Error {
  constructor(public cause: string, msg?: string, public extra?: any) { super(msg || cause); }
}

/** Shown when a launch session can no longer open tunnels. */
export const SESSION_EXPIRED = 'Session expired, launch again from Rivet';

export interface Device { id: string; name: string; meshid: string; groupName: string; online: boolean; os: string; ip: string; pwr?: number; }

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const sha384 = (raw: Buffer) => crypto.createHash('sha384').update(raw).digest('hex');

/** Look at the server's certificate without trusting it. Used for trust-on-first-use pinning. */
export function probeCert(server: string): Promise<{ authorized: boolean; hash: string }> {
  const u = new URL(server);
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: u.hostname, port: Number(u.port) || 443, servername: u.hostname, rejectUnauthorized: false }, () => {
      const cert = s.getPeerCertificate();
      const out = { authorized: s.authorized, hash: sha384(cert.raw) };
      s.end(); resolve(out);
    });
    s.setTimeout(8000, () => { s.destroy(); reject(new MeshError('network', 'Timed out connecting to server')); });
    s.on('error', (e) => reject(new MeshError('network', e.message)));
  });
}

export class MeshClient extends EventEmitter {
  private ws?: WebSocket;
  private pending = new Map<string, { resolve: (m: any) => void; reject: (e: Error) => void; t: NodeJS.Timeout }>();
  private waiters: { match: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void; t: NodeJS.Timeout }[] = [];
  private rid = 0;
  private ping?: NodeJS.Timeout;
  serverInfo: any;
  tlsPin?: string;
  /** The signed-in user's own id (user/<domain>/<name>) and info, from the server's 'userinfo' message. */
  userid?: string;
  userinfo?: any;

  /**
   * Launch sessions only: epoch ms after which no NEW tunnel credentials are handed out (the sign-in cookie's useful life is
   * about an hour; see docs/design/rivet-console-contract.md 2.4). Unset for direct-mode clients.
   */
  expiresAt?: number;

  /** `domain` is the MeshCentral domain id; '' is the default domain (paths without a prefix). */
  constructor(public server: string, private pinnedHash?: string, public readonly domain: string = '') { super(); }

  /** Path prefix for this client's domain: '' for the default domain, '/<id>' otherwise. */
  get domainPrefix(): string { return this.domain ? `/${this.domain}` : ''; }
  /** wss URL for a server endpoint such as 'control.ashx' or 'meshrelay.ashx'. */
  wsUrl(endpoint: string, query = ''): string {
    const u = new URL(this.server);
    return `wss://${u.host}${this.domainPrefix}/${endpoint}${query ? '?' + query : ''}`;
  }
  /** True while the control connection is open. */
  get isOpen(): boolean { return this.ws?.readyState === WebSocket.OPEN; }

  /** Authenticate with the user's own credentials. `token` is a 2FA code when the server asks for one. (Direct mode.) */
  async connect(user: string, pass: string, token?: string): Promise<void> {
    const args: Record<string, string> = { user, pass };
    if (token) args.token = token;
    return this.open(args);
  }

  /**
   * Authenticate with a MeshCentral auth cookie minted by Rivet Core (launch sessions). The cookie travels only in the first
   * WebSocket frame, is never stored on this object and is never logged.
   */
  async connectWithCookie(cookie: string): Promise<void> {
    return this.open({ auth: cookie });
  }

  private async open(args: Record<string, string>): Promise<void> {
    const probe = await probeCert(this.server);
    if (!probe.authorized && probe.hash !== this.pinnedHash) throw new MeshError('untrusted', 'Server certificate is not trusted', { hash: probe.hash });
    // Credentials travel in the first WebSocket frame ("urlargs", webserver.js getWebsocketArgs), not in a header or the URL:
    // reverse proxies commonly strip custom headers such as x-meshauth, and the URL would end up in logs.
    const url = this.wsUrl('control.ashx', 'moreargs=1');
    const pinned = !probe.authorized ? this.pinnedHash : undefined;
    this.tlsPin = pinned;

    await new Promise<void>((resolve, reject) => {
      const opts: any = { rejectUnauthorized: !pinned };
      if (pinned) opts.checkServerIdentity = (_h: string, cert: any) => (sha384(cert.raw) === pinned ? undefined : new Error('Pinned certificate mismatch'));
      const ws = new WebSocket(url, opts);
      ws.on('open', () => { try { ws.send(JSON.stringify({ action: 'urlargs', args })); } catch { /* closed */ } });
      this.ws = ws;
      let done = false;
      const fail = (e: Error) => { if (!done) { done = true; reject(e); } };
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let m: any; try { m = JSON.parse(data.toString()); } catch { return; }
        if (m.action === 'close') return fail(new MeshError(m.cause || 'closed', m.msg || m.cause));
        if (m.action === 'userinfo' && m.userinfo && typeof m.userinfo._id === 'string') { this.userinfo = m.userinfo; this.userid = m.userinfo._id; }
        if (m.action === 'serverinfo' && !done) { done = true; this.serverInfo = m.serverinfo; this.startKeepalive(); resolve(); }
        this.dispatch(m);
      });
      ws.on('error', (e) => fail(new MeshError('network', e.message)));
      ws.on('close', () => { fail(new MeshError('closed', 'Connection closed')); this.cleanup(); this.emit('closed'); });
      setTimeout(() => fail(new MeshError('network', 'Login timed out')), 15000);
    });
  }

  private startKeepalive() { this.ping = setInterval(() => this.send({ action: 'ping' }), 29000); }
  private cleanup() {
    if (this.ping) clearInterval(this.ping);
    const err = new MeshError('closed', 'Connection closed');
    for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(err); }
    for (const w of this.waiters) { clearTimeout(w.t); w.reject(err); }
    this.pending.clear(); this.waiters = [];
  }

  private dispatch(m: any) {
    if (m.action === 'ping') return this.send({ action: 'pong' });
    if (m.action === 'pong') return;
    if (m.responseid && this.pending.has(m.responseid)) {
      const p = this.pending.get(m.responseid)!; this.pending.delete(m.responseid); clearTimeout(p.t); return p.resolve(m);
    }
    const i = this.waiters.findIndex((w) => w.match(m));
    if (i >= 0) { const [w] = this.waiters.splice(i, 1); clearTimeout(w.t); return w.resolve(m); }
    if (m.action === 'event') this.emit('event', m.event);
  }

  send(obj: any) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj)); }

  /** Request with responseid; several server replies are silent on failure, so always time out. */
  request(obj: any, timeoutMs = 15000): Promise<any> {
    const responseid = `c${++this.rid}`;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(responseid); reject(new MeshError('timeout', `No reply to ${obj.action}`)); }, timeoutMs);
      this.pending.set(responseid, { resolve, reject, t });
      this.send({ ...obj, responseid });
    });
  }

  /** Some replies (meshes, nodes) do not echo responseid; match by action. */
  /** Wait for the next control message matching `match` (some replies carry no responseid). */
  waitFor(match: (m: any) => boolean, timeoutMs = 15000): Promise<any> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiters = this.waiters.filter((w) => w.t !== t); reject(new MeshError('timeout', 'No reply')); }, timeoutMs);
      this.waiters.push({ match, resolve, reject, t });
    });
  }

  async getDevices(): Promise<Device[]> {
    const meshesP = this.waitFor((m) => m.action === 'meshes');
    this.send({ action: 'meshes' });
    const meshes: any[] = (await meshesP).meshes || [];
    const names = new Map(meshes.map((x) => [x._id, x.name as string]));
    const nodesP = this.waitFor((m) => m.action === 'nodes');
    this.send({ action: 'nodes' });
    const byMesh: Record<string, any[]> = (await nodesP).nodes || {};
    const out: Device[] = [];
    for (const [meshid, list] of Object.entries(byMesh))
      for (const n of list) out.push({ id: n._id, name: n.name, meshid, groupName: names.get(meshid) || '', online: ((n.conn || 0) & 1) === 1, os: n.osdesc || '', ip: n.ip || '', pwr: n.pwr });
    return out;
  }

  /** Revocable login token: lets later launches skip the password and the 2FA prompt. */
  async createLoginToken(name: string, expireMinutes = 43200): Promise<{ user: string; pass: string }> {
    // Success reply has no responseid (errors do), so accept either shape.
    let r: any;
    try {
      r = await Promise.any([
        this.request({ action: 'createLoginToken', name, expire: expireMinutes }),
        this.waitFor((m) => m.action === 'createLoginToken' && m.responseid === undefined),
      ]);
    } catch { throw new MeshError('timeout', 'No reply to createLoginToken'); }
    if (!r.tokenUser || !r.tokenPass) throw new MeshError('token', r.result || 'Server did not create a login token');
    return { user: r.tokenUser, pass: r.tokenPass };
  }

  /** Only works from a password session: the server refuses this command on login-token sessions (meshuser.js:5441). */
  async revokeLoginToken(tokenUser: string): Promise<void> {
    const reply = this.waitFor((m) => m.action === 'loginTokens');
    this.send({ action: 'loginTokens', remove: [tokenUser] });
    await reply;
  }

  /** Short-lived credentials for a relay tunnel: `cookie` (user side) and `rcookie` (agent side). */
  async authCookie(): Promise<{ cookie: string; rcookie: string }> {
    // Launch sessions: a dropped control connection or a stale sign-in means "launch again"; never retry with old credentials.
    if (this.expiresAt !== undefined && (!this.isOpen || Date.now() > this.expiresAt)) throw new MeshError('expired', SESSION_EXPIRED);
    let r: any;
    try {
      r = await Promise.any([
        this.request({ action: 'authcookie' }),
        this.waitFor((m) => m.action === 'authcookie' && m.responseid === undefined),
      ]);
    } catch { throw new MeshError('timeout', 'No reply to authcookie'); }
    if (!r.cookie || !r.rcookie) throw new MeshError('authcookie', r.result || 'Server did not return tunnel cookies');
    return { cookie: r.cookie, rcookie: r.rcookie };
  }

  /** WebSocket options for a connection to the same server (same TLS pin policy as the control socket). */
  wsOptions(): any {
    const pin = this.tlsPin;
    const o: any = { rejectUnauthorized: !pin };
    if (pin) o.checkServerIdentity = (_h: string, cert: any) => (sha384(cert.raw) === pin ? undefined : new Error('Pinned certificate mismatch'));
    return o;
  }

  close() { this.ws?.close(); }
}

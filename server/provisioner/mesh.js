'use strict';
// Control-channel client for the pinned MeshCentral (wss://127.0.0.1:<port>/control.ashx). Talks to MeshCentral ONLY through this documented channel:
// first frame {"action":"urlargs","args":{"auth":"<cookie>"}} with a short-lived cookie minted from the login key, then ordinary JSON actions.
// One connection per sign-in identity, a fresh cookie for every connection, reconnect with backoff, a timeout on every call.
const crypto = require('crypto');
const WebSocket = require('ws');

class MeshError extends Error { constructor(code, detail) { super(code); this.code = code; this.detail = detail; } }   // code: mesh_unavailable | mesh_timeout | mesh_error

/** Login cookie in MeshCentral's own format (AES-256-GCM, key = first 32 bytes of the login key). A new random IV and timestamp every call. */
function mintCookie(loginKeyHex, userid, now = Date.now) {
  const o = { u: userid, a: 3, time: Math.floor(now() / 1000) };
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', Buffer.from(loginKeyHex, 'hex').subarray(0, 32), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(o), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64').replace(/\+/g, '@').replace(/\//g, '$');
}

class MeshControl {
  /** opts: { url, tls, loginKey, account (user name), timeoutMs, log, WebSocketImpl?, now? } */
  constructor(opts) {
    this.o = opts; this.userid = 'user//' + opts.account;
    this.ws = null; this.connecting = null; this.pending = new Map(); this.seq = 0;
    this.userinfo = null; this.failures = 0; this.nextTry = 0; this.closed = false;
    this.WS = opts.WebSocketImpl || WebSocket; this.now = opts.now || Date.now;
  }
  get connected() { return !!this.ws && this.ws.readyState === 1 && !!this.userinfo; }

  /** Opens (or reuses) the signed-in connection. Rejects with MeshError('mesh_unavailable') while backing off or when sign-in is refused. */
  connect() {
    if (this.closed) return Promise.reject(new MeshError('mesh_unavailable', 'closed'));
    if (this.connected) return Promise.resolve(this.userinfo);
    if (this.connecting) return this.connecting;
    if (this.now() < this.nextTry) return Promise.reject(new MeshError('mesh_unavailable', 'backing off'));
    this.connecting = new Promise((resolve, reject) => {
      let settled = false;
      const fail = (detail) => {
        if (settled) return; settled = true;
        this.failures++; this.nextTry = this.now() + Math.min(30000, 1000 * 2 ** Math.min(this.failures - 1, 5));
        try { ws.terminate(); } catch {}
        reject(new MeshError('mesh_unavailable', detail));
      };
      const ws = new this.WS(this.o.url, this.o.tls ? { rejectUnauthorized: false, handshakeTimeout: this.o.timeoutMs } : { handshakeTimeout: this.o.timeoutMs });   // loopback to our own MeshCentral
      const timer = setTimeout(() => fail('sign-in timed out'), this.o.timeoutMs);
      ws.on('open', () => { try { ws.send(JSON.stringify({ action: 'urlargs', args: { auth: mintCookie(this.o.loginKey, this.userid, this.now) } })); } catch { fail('send failed'); } });
      ws.on('message', (data) => {
        let m; try { m = JSON.parse(data.toString('utf8')); } catch { return; }
        if (!settled && m.action === 'userinfo' && m.userinfo && m.userinfo._id === this.userid) {
          settled = true; clearTimeout(timer); this.ws = ws; this.userinfo = m.userinfo; this.failures = 0; this.nextTry = 0; this._arm(ws); resolve(this.userinfo);
        } else if (!settled && m.action === 'close') { clearTimeout(timer); fail('sign-in refused: ' + String(m.cause || '').slice(0, 40)); }
        else if (settled && this.ws === ws) this._onMessage(m);
      });
      ws.on('error', () => { clearTimeout(timer); fail('socket error'); });
      ws.on('close', () => { clearTimeout(timer); if (!settled) fail('closed during sign-in'); else if (this.ws === ws) this._dropped(); });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }
  _arm(ws) {   // keep the connection honest: ping, and drop it if the server stops answering
    let alive = true; ws.on('pong', () => { alive = true; });
    const t = setInterval(() => { if (!alive) { try { ws.terminate(); } catch {} return; } alive = false; try { ws.ping(); } catch {} }, 25000); t.unref();
    ws.on('close', () => clearInterval(t));
  }
  _dropped() {
    this.ws = null; this.userinfo = null;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new MeshError('mesh_unavailable', 'connection lost')); this.pending.delete(id); }
  }
  _onMessage(m) {
    // MeshCentral answers with the request's responseid, or (for list actions) with the tag we set. Everything else is an event and is ignored.
    const id = m.responseid != null ? m.responseid : m.tag;
    const p = id != null ? this.pending.get(String(id)) : null;
    if (p && (p.actions.includes(m.action))) { clearTimeout(p.timer); this.pending.delete(String(id)); p.resolve(m); }
  }
  /** Sends one action and resolves with MeshCentral's reply frame. */
  async request(action, params = {}, expectActions = [action]) {
    await this.connect();
    const ws = this.ws; if (!ws) throw new MeshError('mesh_unavailable', 'not connected');
    const id = 'r' + (++this.seq) + '-' + crypto.randomBytes(4).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new MeshError('mesh_timeout', action)); }, this.o.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, actions: expectActions });
      try { ws.send(JSON.stringify({ ...params, action, responseid: id, tag: id })); } catch { clearTimeout(timer); this.pending.delete(id); reject(new MeshError('mesh_unavailable', 'send failed')); }
    });
  }
  close() { this.closed = true; try { if (this.ws) this.ws.close(); } catch {} this._dropped(); }
}

module.exports = { MeshControl, MeshError, mintCookie };

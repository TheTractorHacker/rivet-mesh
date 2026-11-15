// Regression tests for the desktop review findings (no server needed). Run: node test/desktop-robust.js
const assert = require('assert');
const { EventEmitter } = require('events');
const { KvmDecoder, KvmError, MAX_PACKET } = require('../dist/desktop/kvm.js');
const { KeyTranslator } = require('../dist/desktop/keymap.js');
const { DesktopSession, TileFlow } = require('../dist/desktop/session.js');
let fails = 0;
const t = async (name, f) => { try { await f(); console.log('PASS ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + (e.stack || e.message)); } };

class FakeTunnel extends EventEmitter {
  constructor() { super(); this.closed = 0; this.paused = 0; this.resumed = 0; this.sent = []; }
  close() { this.closed++; this.emit('close'); }
  pause() { this.paused++; } resume() { this.resumed++; }
  sendBinary(b) { this.sent.push(b); }
  // same guard as the real Tunnel's emit: a throwing listener is reported on 'error-frame', never thrown
  feed(b) { try { this.emit('binary', b); } catch (e) { if (this.listenerCount('error-frame')) this.emit('error-frame', e); else throw e; } }
}
const mk = (opts) => { const tun = new FakeTunnel(); const s = new DesktopSession({}, 'node//x', { tunnelFactory: async () => tun, ...opts }); return { s, tun }; };
const tilePkt = (n, jpeg = true) => { const b = Buffer.alloc(8 + n); b.writeUInt16BE(3, 0); b.writeUInt16BE(8 + n > 65535 ? 0 : 8 + n, 2); if (jpeg) { b[8] = 0xff; b[9] = 0xd8; } return b; };
const screenPkt = (w, h) => { const b = Buffer.alloc(8); b.writeUInt16BE(7, 0); b.writeUInt16BE(8, 2); b.writeUInt16BE(w, 4); b.writeUInt16BE(h, 6); return b; };

(async () => {
  await t('close() during pending start(): tunnel is released and state stays closed', async () => {
    const tun = new FakeTunnel(); let release;
    const s = new DesktopSession({}, 'node//x', { tunnelFactory: () => new Promise((r) => { release = () => r(tun); }) });
    const p = s.start(); s.close(); assert.strictEqual(s.state, 'closed');
    release(); await p;
    assert.strictEqual(s.state, 'closed'); assert.strictEqual(tun.closed, 1); assert.strictEqual(tun.listenerCount('binary'), 0);
  });
  await t('failed start after close() does not flip state back or emit twice', async () => {
    const states = []; const s = new DesktopSession({}, 'n', { tunnelFactory: () => new Promise((_, rej) => setTimeout(() => rej(new Error('boom')), 10)) });
    s.on('state', (x) => states.push(x)); const p = s.start().catch(() => {}); s.close(); await p;
    assert.deepStrictEqual(states, ['connecting', 'closed']);
  });
  await t('short ScreenSize packet (6 bytes) does not throw and is ignored', async () => {
    const { s, tun } = mk(); await s.start();
    assert.doesNotThrow(() => tun.feed(Buffer.from([0, 7, 0, 6, 0, 1])));
    assert.strictEqual(s.state, 'connected'); assert.strictEqual(s.width, 0);
  });
  await t('other truncated packets (cmd 11, 82, 18, 87, 88, 17, 3) never throw', async () => {
    const { s, tun } = mk(); await s.start();
    for (const cmd of [3, 7, 11, 12, 17, 18, 65, 82, 87, 88, 99]) for (const len of [4, 5, 6, 7]) {
      const b = Buffer.alloc(len); b.writeUInt16BE(cmd, 0); b.writeUInt16BE(len, 2);
      assert.doesNotThrow(() => tun.feed(b), `cmd ${cmd} len ${len}`);
    }
    assert.strictEqual(s.state, 'connected');
  });
  await t('absurd screen sizes close the session instead of sizing a canvas', async () => {
    for (const [w, h] of [[65535, 65535], [16384, 16384]]) {
      const { s, tun } = mk(); await s.start(); let sizes = 0; s.on('screen', () => sizes++);
      tun.feed(screenPkt(w, h));
      assert.strictEqual(s.state, 'closed', `${w}x${h}`); assert.strictEqual(sizes, 0); assert.strictEqual(tun.closed, 1);
    }
    const { s, tun } = mk(); await s.start(); tun.feed(screenPkt(7680, 4320)); assert.strictEqual(s.state, 'connected'); assert.strictEqual(s.width, 7680);
  });
  await t('screen size 0x0 (no desktop yet, e.g. nobody signed in) stays connected and waits, then a real size works', async () => {
    for (const [w, h] of [[0, 0], [0, 600], [800, 0]]) {
      const { s, tun } = mk(); await s.start(); let sizes = 0; const msgs = []; s.on('screen', () => sizes++); s.on('message', (m) => msgs.push(m));
      tun.feed(screenPkt(w, h));
      assert.strictEqual(s.state, 'connected', `${w}x${h} must not close`); assert.strictEqual(sizes, 0); assert.strictEqual(tun.closed, 0);
      assert.ok(msgs.length === 1 && /waiting/i.test(msgs[0]), 'user sees a waiting message');
      tun.feed(screenPkt(1920, 1080)); assert.strictEqual(sizes, 1); assert.strictEqual(s.width, 1920);
    }
  });
  await t('a throwing listener on the session closes it, nothing escapes', async () => {
    const { s, tun } = mk(); await s.start(); s.on('tile', () => { throw new Error('listener bug'); });
    assert.doesNotThrow(() => tun.feed(tilePkt(100))); assert.strictEqual(s.state, 'closed'); assert.strictEqual(tun.closed, 1);
  });
  await t('tunnel error-frame closes the session', async () => {
    const { s, tun } = mk(); await s.start(); tun.emit('error-frame', new Error('x')); assert.strictEqual(s.state, 'closed');
  });
  await t('garbage stream (size < 4) closes the session', async () => {
    const { s, tun } = mk(); await s.start(); tun.feed(Buffer.from([0, 3, 0, 0, 0, 0, 0, 0])); assert.strictEqual(s.state, 'closed');
  });
  await t('decoder: header split across chunks (1+3 bytes, and jumbo 8+2)', () => {
    const got = []; const d = new KvmDecoder((p) => got.push(p));
    const pk = Buffer.from([0, 18, 0, 5, 4, 0, 0, 0]); // padded to 8 like the agent
    d.feed(pk.subarray(0, 1)); d.feed(pk.subarray(1)); assert.strictEqual(got.length, 1); assert.strictEqual(got[0].cmd, 18); assert.strictEqual(got[0].size, 5);
    const body = Buffer.alloc(100, 7); const jh = Buffer.alloc(18 + 0); // [27][8][size24 at 5..7] ... real header at 8
    const j = Buffer.concat([Buffer.from([0, 27, 0, 8, 0, 0, 0, 8 + 100 - 0 + 0 - 0]), Buffer.from([0, 3, 0, 0, 0, 0, 0, 0]), body]);
    j[5] = 0; j[6] = 0; j[7] = 8 + 100;
    d.feed(j.subarray(0, 8)); assert.strictEqual(got.length, 1); d.feed(j.subarray(8, 9)); assert.strictEqual(got.length, 1); d.feed(j.subarray(9));
    assert.strictEqual(got.length, 2); assert.strictEqual(got[1].cmd, 3); assert.strictEqual(got[1].data.length, 108);
  });
  await t('decoder: jumbo larger than MAX_PACKET is refused without buffering', () => {
    const d = new KvmDecoder(() => {}); const n = MAX_PACKET + 1;
    const h = Buffer.from([0, 27, 0, 8, 0, (n >> 16) & 255, (n >> 8) & 255, n & 255, 0, 3, 0, 0, 0, 0, 0, 0]);
    assert.throws(() => d.feed(h), KvmError);
    const ok = MAX_PACKET; const h2 = Buffer.from([0, 27, 0, 8, 0, (ok >> 16) & 255, (ok >> 8) & 255, ok & 255, 0, 3, 0, 0, 0, 0, 0, 0]);
    assert.doesNotThrow(() => new KvmDecoder(() => {}).feed(h2));
  });
  await t('AltGr characters go through the unicode path; Ctrl+Alt+key without AltGr stays a VK combo', () => {
    const k = new KeyTranslator();
    assert.strictEqual(k.translate({ code: 'KeyQ', key: '@', down: true, ctrl: true, alt: true, altGr: true })[0].toString('hex'), '0055000700' + '0040');
    assert.strictEqual(k.translate({ code: 'KeyT', key: 't', down: true, ctrl: true, alt: true })[0].toString('hex'), '000100060054');
  });
  await t('TileFlow: pauses at the in-flight limit, resumes below half, bounded by bytes too', () => {
    let p = 0, r = 0; const f = new TileFlow(() => p++, () => r++, 10, 1000);
    for (let i = 0; i < 9; i++) f.sent(10); assert.strictEqual(p, 0); f.sent(10); assert.strictEqual(p, 1);
    for (let i = 0; i < 20; i++) f.sent(10); assert.strictEqual(p, 1, 'pause only once');
    f.ack(24); assert.strictEqual(r, 0); f.ack(5); assert.strictEqual(r, 1); assert.strictEqual(f.inflight, 1);
    f.ack(1000); assert.strictEqual(f.inflight, 0); assert.strictEqual(r, 1);
    f.sent(600); assert.strictEqual(p, 1); f.sent(600); assert.strictEqual(p, 2, 'byte limit pauses'); f.ack(2); assert.strictEqual(r, 2);
    f.ack(NaN); f.ack(-5); assert.strictEqual(f.inflight, 0);
  });
  await t('session: unacknowledged tiles pause the tunnel (bounded in-flight), acks resume it', async () => {
    const { s, tun } = mk(); await s.start(); let delivered = 0; s.on('tile', () => delivered++);
    for (let i = 0; i < 200; i++) tun.feed(tilePkt(1000));
    assert.ok(tun.paused >= 1, 'tunnel paused'); assert.strictEqual(tun.paused, 1);
    s.ackTiles(delivered); assert.strictEqual(tun.resumed, 1);
    s.close(); // closing with paused state must not leave the socket paused forever
  });
  await t('close() while backpressured resumes the transport before closing', async () => {
    const { s, tun } = mk(); await s.start(); for (let i = 0; i < 100; i++) tun.feed(tilePkt(10));
    assert.strictEqual(tun.paused, 1); s.close(); assert.strictEqual(tun.resumed, 1);
  });
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})();

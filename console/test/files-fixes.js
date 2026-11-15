// Regression tests for the review fixes (fake tunnels/sessions for logic, live dev-mesh for symlink loop, long names, hash timeout).
const { setup, sha, check, done, fs, path, crypto } = require('./files-common');
const { FilesSession, FilesError, MAX_BLOCK } = require(path.join(__dirname, '..', 'dist', 'files', 'session.js'));
const { TransferQueue } = require(path.join(__dirname, '..', 'dist', 'files', 'queue.js'));
const { EventEmitter } = require('events');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => { const e = Date.now() + ms; while (Date.now() < e) { if (f()) return true; await sleep(20); } return false; };

class FakeSess extends EventEmitter {
  constructor(script) { super(); this.closed = false; this.script = script; }
  close() { this.closed = true; this.emit('close'); }
  async upload() { return this.script(this); }
}
class FakeTunnel extends EventEmitter {
  constructor() { super(); this.sent = []; }
  sendJson(o) { this.sent.push(o); } sendBinary() {} close() {}
}
(async () => {
  // 1) cancel during the auto-retry delay, then Retry, must run again (stale retryTimer)
  { let calls = 0;
    const q = new TransferQueue({ openSession: async () => new FakeSess(() => { calls++; if (calls === 1) throw new FilesError('closed', 'tunnel closed'); return { size: 3, sha256: '', sha384: '', verified: 'size' }; }), concurrency: 1 });
    const j = q.add('upload', '/l/a', '/r/a', 3, 1);
    await until(() => q.get(j.id).error && /retrying/.test(q.get(j.id).error));
    q.cancel(j.id);
    check('cancel during retry delay -> cancelled', q.get(j.id).state === 'cancelled');
    q.retry(j.id);
    check('retry after cancel-in-retry-delay runs and completes', await until(() => q.get(j.id).state === 'done', 4000), q.get(j.id).state + ' calls=' + calls);
    q.dispose();
  }
  // 2) failed transfer: session closed, not returned to the idle pool
  { const made = [];
    const q = new TransferQueue({ openSession: async () => { const s = new FakeSess(() => { throw new FilesError('timeout', 'stuck'); }); made.push(s); return s; }, concurrency: 1, maxAttempts: 1 });
    const j = q.add('upload', '/l/a', '/r/a', 3, 1);
    await until(() => q.get(j.id).state === 'failed');
    await sleep(50);
    check('timed-out/failed transfer closes its tunnel instead of pooling', made.length === 1 && made[0].closed);
    q.dispose();
  }
  // 3) concurrent getControl on a dead control session opens exactly one replacement
  { let opened = 0;
    const q = new TransferQueue({ openSession: async () => { opened++; await sleep(30); return new FakeSess(() => ({})); } });
    const a = await q.getControl(); a.close();
    const [b, c] = await Promise.all([q.getControl(), q.getControl()]);
    check('concurrent getControl after drop: one replacement, same object', opened === 2 && b === c && !b.closed, 'opened=' + opened);
    q.dispose();
  }
  // 4) FilesSession robustness with a fake tunnel
  { const t = new FakeTunnel(); const s = new FilesSession(t);
    // malformed ls entries
    const p = s.ls('/x'); await sleep(10);
    t.emit('text', JSON.stringify({ action: 'ls', reqid: t.sent[0].reqid, path: '/x', dir: [null, 5, { n: 7 }, { t: 3 }, { n: 'ok', t: 3, s: 'zz' }] }));
    const l = await p;
    check('ls tolerates malformed entries (null/number/non-string name)', l.entries.length === 1 && l.entries[0].name === 'ok' && l.entries[0].size === 0);
    // garbage frames never throw
    let threw = false; try { t.emit('binary', Buffer.from([1])); t.emit('binary', Buffer.from([1, 0, 0])); t.emit('binary', Buffer.alloc(0)); t.emit('binary', Buffer.from([0xff, 0xfe])); t.emit('text', '{bad'); t.emit('text', 'null'); t.emit('text', '"s"'); t.emit('binary', Buffer.from([1, 0, 0, 0, 5])); } catch { threw = true; }
    check('garbage/short/unknown frames do not throw', !threw);
    s.close();
  }
  { // oversize block is dropped, not queued
    const t = new FakeTunnel(); const s = new FilesSession(t);
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bgfx-'));
    const dp = s.download('/r/f', path.join(dir, 'f'), { verify: false });
    await sleep(20);
    const id = t.sent[0].id;
    t.emit('text', JSON.stringify({ action: 'download', sub: 'start', id }));
    await sleep(30);
    const hdr = Buffer.alloc(4); hdr.writeUInt32BE(0x01000001);
    t.emit('binary', Buffer.concat([hdr, Buffer.alloc(MAX_BLOCK + 1)]));
    await sleep(50);
    t.emit('binary', Buffer.concat([hdr, Buffer.from('ok')]));
    const r = await dp;
    check('oversize download block dropped; valid last block still completes', r.size === 2);
    fs.rmSync(dir, { recursive: true, force: true }); s.close();
  }
  { // flood of unsolicited frames fails the transfer instead of growing memory
    const t = new FakeTunnel(); const s = new FilesSession(t);
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bgfx-'));
    const dp = s.download('/r/f', path.join(dir, 'f'), { verify: false }); await sleep(20);
    const id = t.sent[0].id;
    for (let i = 0; i < 5000; i++) t.emit('text', JSON.stringify({ action: 'junk', i }));
    let err; try { await dp; } catch (e) { err = e; }
    check('unsolicited-frame flood is bounded (transfer fails with protocol error)', err && err.code === 'protocol', err && err.message);
    fs.rmSync(dir, { recursive: true, force: true }); s.close();
  }
  { // uploaderror before uploadstart: fail fast, no uploadcancel round (was a 4 s wait)
    const t = new FakeTunnel(); const s = new FilesSession(t);
    const f = path.join(require('os').tmpdir(), 'bgfx-up-' + process.pid); fs.writeFileSync(f, 'abc');
    const up = s.upload(f, '/r', 'a.txt', { verify: false }); await sleep(20);
    const t0 = Date.now();
    t.emit('text', JSON.stringify({ action: 'uploaderror', reqid: t.sent[0].reqid }));
    let err; try { await up; } catch (e) { err = e; }
    check('uploaderror on open fails fast without sending uploadcancel', err && err.code === 'remote' && Date.now() - t0 < 1000 && !t.sent.some((m) => m.action === 'uploadcancel'), `${Date.now() - t0} ms`);
    fs.rmSync(f, { force: true }); s.close();
  }

  { const t = new FakeTunnel(); const s = new FilesSession(t); s.hashTimeoutMs = 30;
    const h = await s.remoteHash('/r', 'f');
    check('remoteHash timeout returns null and sets hashTimedOut', h === null && s.hashTimedOut === true); s.close(); }

  // ---- live ----
  const t = await setup();
  const { queue, local, remote, sess } = t;
  try {
    // 5) 255-byte remote name downloads (the .part temp name used to overflow NAME_MAX)
    const longName = 'L'.repeat(251) + '.txt';
    const src = path.join(local, longName); fs.writeFileSync(src, 'long name payload');
    await sess.upload(src, remote, longName);
    const out = path.join(local, 'out'); fs.mkdirSync(out);
    let err, r; try { r = await sess.download(remote + '/' + longName, path.join(out, longName), { size: 17 }); } catch (e) { err = e; }
    check('download of a 255-byte file name succeeds', !err && fs.readFileSync(path.join(out, longName), 'utf8') === 'long name payload', err && err.message);
    check('no temp .part files left behind', fs.readdirSync(out).length === 1);

    // 6) hash timeout is flagged, not silently "verified"
    sess.hashTimeoutMs = 1;
    const bigf = path.join(local, 'h2.bin'); fs.writeFileSync(bigf, crypto.randomBytes(40 << 20));
    const r2 = await sess.upload(bigf, remote, 'h2.bin');
    check('upload with hash timeout: size-verified plus warning', r2.verified === 'size' && /timed out/.test(r2.warning || ''), JSON.stringify([r2.verified, r2.warning]));
    sess.hashTimeoutMs = 180000;
    await sleep(300); // late hash reply must not confuse the session
    const r3 = await sess.upload(src, remote, 'h3.txt');
    check('session still healthy after a hash timeout', r3.verified === 'sha384' && !r3.warning);

    // 7) symlink loop on the device does not explode the download walk
    const loopDir = path.join('/tmp', path.basename(remote), 'loopy'); fs.mkdirSync(loopDir);
    fs.writeFileSync(path.join(loopDir, 'f.txt'), 'x');
    fs.symlinkSync('.', path.join(loopDir, 'self1')); fs.symlinkSync('.', path.join(loopDir, 'self2'));
    const q2 = new TransferQueue({ openSession: t.open, concurrency: 2, maxEntries: 300 });
    const dl = path.join(local, 'loopout');
    const t0 = Date.now();
    const h = await q2.downloadPaths([loopDir], dl);
    check('symlink-loop folder download terminates under the entry cap', Date.now() - t0 < 60000 && h.ids.length < 400, `${h.ids.length} jobs in ${Date.now() - t0} ms`);
    check('...and reports the cap as a failed job', (await h.done).some((j) => j.state === 'failed' && /Too many entries/.test(j.error || '')));
    q2.dispose();
  } catch (e) { check('unexpected exception', false, e.stack); }
  await t.cleanup(); done();
})();

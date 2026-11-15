// Cancel mid-transfer leaves no partial file (remote for uploads, local for downloads) and the session stays usable.
const { setup, sha, check, done, fs, path, crypto } = require('./files-common');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const t = await setup();
  const { queue, local, remote, sess } = t;
  try {
    const big = path.join(local, 'cancel-me.bin');
    fs.writeFileSync(big, crypto.randomBytes(120 * 1024 * 1024));
    const after = path.join(local, 'after.bin'); fs.writeFileSync(after, crypto.randomBytes(500000));

    // 1) upload cancelled mid-flight via the queue
    const h = await queue.uploadPaths([big], remote);
    const id = h.ids[0];
    while ((queue.get(id).transferred || 0) < 10 * 1024 * 1024) await sleep(20);
    const at = queue.get(id).transferred;
    queue.cancel(id);
    const [j] = await h.done;
    check('upload cancel: job state cancelled mid-transfer', j.state === 'cancelled' && j.transferred < 120 * 1024 * 1024, `at ${(at / 1048576).toFixed(0)} MiB`);
    await sleep(300);
    check('upload cancel: no partial file on device', !fs.existsSync(path.join(remote, 'cancel-me.bin')) && fs.readdirSync(remote).length === 0, fs.readdirSync(remote).join(','));
    // same tunnel is reused by the pool: next upload must not be confused by stale acks
    const h2 = await queue.uploadPaths([after], remote); const [j2] = await h2.done;
    check('after upload-cancel the pooled session uploads correctly', j2.state === 'done' && (await sha(path.join(remote, 'after.bin'))) === (await sha(after)), j2.error || j2.verified);

    // 2) direct session-level cancel with AbortController, cancelled during the very first chunks
    const ac = new AbortController(); let prog = 0;
    const p = sess.upload(big, remote, 'early.bin', { signal: ac.signal, onProgress: (d) => { prog = d; if (d > 0) ac.abort(); } });
    let err; try { await p; } catch (e) { err = e; }
    await sleep(200);
    check('early cancel: rejected with cancelled, no remote file', err && err.code === 'cancelled' && !fs.existsSync(path.join(remote, 'early.bin')), err && err.message);

    // 3) download cancelled mid-flight: no .part, no final file; next download on the same tunnel is intact
    await sess.upload(big, remote, 'dl-src.bin');
    const dst = path.join(local, 'dl-out'); fs.mkdirSync(dst);
    const ac2 = new AbortController();
    const dp = sess.download(remote + '/dl-src.bin', path.join(dst, 'dl-src.bin'), { signal: ac2.signal, size: 120 * 1048576, onProgress: (d) => { if (d > 8 * 1048576) ac2.abort(); } });
    err = null; try { await dp; } catch (e) { err = e; }
    check('download cancel: rejected cancelled', err && err.code === 'cancelled', err && err.message);
    check('download cancel: no partial/final file locally', fs.readdirSync(dst).length === 0, fs.readdirSync(dst).join(','));
    const r = await sess.download(remote + '/after.bin', path.join(dst, 'after.bin'), { size: 500000 });
    check('download after cancel on same tunnel is intact (stale blocks drained)', (await sha(path.join(dst, 'after.bin'))) === (await sha(after)) && r.verified === 'sha384');

    // 4) cancel of a queued (not yet running) job; cancelAll
    const many = []; for (let i = 0; i < 4; i++) { const f = path.join(local, `q${i}.bin`); fs.writeFileSync(f, crypto.randomBytes(30 * 1024 * 1024)); many.push(f); }
    const hq = await queue.uploadPaths(many, remote);
    await sleep(100); queue.cancelAll(); const jq = await hq.done;
    check('cancelAll: every job cancelled/done, none failed', jq.every((x) => ['cancelled', 'done'].includes(x.state)), jq.map((x) => x.state).join(','));
    await sleep(500);
    check('cancelAll: no q*.bin partials remain on device', !fs.readdirSync(remote).some((n) => /^q\d\.bin$/.test(n) && fs.statSync(path.join(remote, n)).size !== 30 * 1024 * 1024), fs.readdirSync(remote).join(','));
  } catch (e) { check('unexpected exception', false, e.stack); }
  await t.cleanup(); done();
})();

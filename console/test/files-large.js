// 200 MB random file: upload then download, compare SHA-256 end to end (and agent SHA-384 verification).
const { setup, sha, check, done, fs, path, crypto } = require('./files-common');
(async () => {
  const t = await setup();
  const { sess, local, remote } = t;
  try {
    const big = path.join(local, 'big.bin');
    const ws = fs.createWriteStream(big);
    for (let i = 0; i < 200; i++) { if (!ws.write(crypto.randomBytes(1024 * 1024))) await new Promise((r) => ws.once('drain', r)); }
    await new Promise((r) => ws.end(r));
    const want = await sha(big);
    check('local file is 200 MiB', fs.statSync(big).size === 200 * 1024 * 1024);
    let t0 = Date.now(), lastp = 0, maxp = 0;
    const up = await sess.upload(big, remote, 'big.bin', { onProgress: (d, tot) => { maxp = Math.max(maxp, d); lastp = tot; } });
    const upS = (Date.now() - t0) / 1000;
    check('upload: local sha256 == computed while sending', up.sha256 === want);
    check('upload: agent SHA-384 verified', up.verified === 'sha384', up.verified);
    check('upload: progress reached 100%', maxp === 200 * 1024 * 1024 && lastp === maxp);
    console.log(`      upload ${(200 / upS).toFixed(1)} MB/s`);
    t0 = Date.now();
    const back = path.join(local, 'big-back.bin');
    const dl = await sess.download(remote + '/big.bin', back, { size: 200 * 1024 * 1024 });
    console.log(`      download ${(200 / ((Date.now() - t0) / 1000)).toFixed(1)} MB/s`);
    check('download: agent SHA-384 verified', dl.verified === 'sha384', dl.verified);
    const got = await sha(back);
    check('round-trip SHA-256 identical', got === want, got.slice(0, 16));
    // independent check of what actually landed on the "device" disk (agent runs on this host)
    check('device-side file SHA-256 identical (independent read)', (await sha(remote + '/big.bin')) === want);
  } catch (e) { check('unexpected exception', false, e.stack); }
  await t.cleanup(); done();
})();

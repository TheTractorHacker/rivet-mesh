// mkdir / rename / delete / ls on the remote, small upload+download, escape-rule chunks, zero-byte file.
const { setup, sha, check, done, fs, path, crypto } = require('./files-common');
(async () => {
  const t = await setup();
  const { sess, local, remote } = t;
  try {
    const root = await sess.ls('/');
    check('ls / lists entries', root.entries.length > 0 && root.path === '/', `${root.entries.length} entries`);
    check("ls '' on POSIX maps to /", (await sess.ls('')).path === '/');
    let err = null; try { await sess.ls('/nonexistent-dir-xyz'); } catch (e) { err = e; }
    check('ls of a missing dir errors', !!err, err && err.message);

    await sess.mkdir(remote + '/a b');
    await sess.mkdir(remote + '/a b'); // idempotent
    check('remote mkdir (with space), idempotent', (await sess.ls(remote)).entries.some((e) => e.name === 'a b' && e.type === 'dir'));
    await sess.rename(remote, 'a b', 'renamed ünï');
    const l = await sess.ls(remote);
    check('remote rename', l.entries.some((e) => e.name === 'renamed ünï') && !l.entries.some((e) => e.name === 'a b'));
    err = null; try { await sess.rename(remote, 'nope', 'x'); } catch (e) { err = e; } check('rename of missing entry errors', !!err);

    // Chunks that exercise the escape rule: first byte 0x00, first byte '{', and exact 64K multiples, plus zero bytes.
    const cases = { 'zero.bin': Buffer.alloc(0), 'nul-start.bin': Buffer.concat([Buffer.alloc(1), crypto.randomBytes(70000)]), 'json-start.bin': Buffer.concat([Buffer.from('{"action":"rm","path":"/"}'), crypto.randomBytes(70000)]), 'exact64k.bin': crypto.randomBytes(65536 * 3), 'small file.txt': Buffer.from('héllo wörld\n') };
    for (const [n, buf] of Object.entries(cases)) {
      const f = path.join(local, n); fs.writeFileSync(f, buf);
      const r = await sess.upload(f, remote, n);
      check(`upload ${n} (${buf.length} B) verified`, r.verified === 'sha384', r.verified);
      const back = path.join(local, 'back-' + n);
      const d = await sess.download(remote + '/' + n, back, { size: buf.length });
      check(`download ${n} sha256 equal`, (await sha(back)) === (await sha(f)) && d.size === buf.length, d.verified);
    }
    check('ls after upload shows sizes', (await sess.ls(remote)).entries.find((e) => e.name === 'exact64k.bin').size === 65536 * 3);

    await sess.remove(remote, ['nul-start.bin', 'renamed ünï']);
    const after = await sess.ls(remote);
    check('remote delete file + folder', !after.entries.some((e) => ['nul-start.bin', 'renamed ünï'].includes(e.name)));
    err = null; try { await sess.download(remote + '/missing', path.join(local, 'm')); } catch (e) { err = e; }
    check('download of missing file errors, no local file', !!err && !fs.existsSync(path.join(local, 'm')) && fs.readdirSync(local).every((x) => !x.includes('.part-')), err && err.message);
    // session still healthy after errors
    check('session healthy after errors', (await sess.ls(remote)).entries.length > 0);
  } catch (e) { check('unexpected exception', false, e.stack); }
  await t.cleanup(); done();
})();

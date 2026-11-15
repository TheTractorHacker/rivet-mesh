// Recursive folder upload/download through the TransferQueue: spaces, unicode, empty dirs/files, conflicts, symlinks.
const { setup, sha, check, done, fs, path, crypto } = require('./files-common');
function walk(dir, rel = '', out = {}) {
  for (const n of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, n), r = rel ? rel + '/' + n : n, st = fs.lstatSync(p);
    if (st.isDirectory()) { out[r + '/'] = 'dir'; walk(p, r, out); } else if (st.isFile()) out[r] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }
  return out;
}
(async () => {
  const t = await setup();
  const { queue, local, remote } = t;
  try {
    const root = path.join(local, 'Pröjekt Ünï 日本語 tree');
    const mk = (rel, data) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
    mk('top file.txt', 'hello');
    mk('sub dir/deep er/ключ ★ file.bin', crypto.randomBytes(300000));
    mk('sub dir/zero.dat', '');
    mk('sub dir/nul-start', Buffer.concat([Buffer.alloc(1), crypto.randomBytes(1000)]));
    mk('a/b/c/d/e/leaf.txt', 'leaf');
    mk("quote's & <tag> \"x\".txt", 'odd chars');
    fs.mkdirSync(path.join(root, 'empty dir'));
    fs.symlinkSync('/etc/passwd', path.join(root, 'sub dir', 'link-to-passwd'));
    const events = []; queue.on('update', (j) => events.push(j.state + ':' + j.id));

    const h = await queue.uploadPaths([root], remote);
    const jobs = await h.done;
    const bad = jobs.filter((j) => !['done', 'skipped'].includes(j.state));
    check('upload tree: all jobs done or skipped', bad.length === 0, bad.map((j) => j.src + ' ' + j.error).join('; '));
    check('upload tree: symlink skipped, not followed', jobs.some((j) => j.state === 'skipped' && j.src.endsWith('link-to-passwd')));
    check('upload tree: files verified by SHA-384', jobs.filter((j) => j.state === 'done').every((j) => j.verified === 'sha384'));
    const devRoot = path.join(remote, path.basename(root)); // device is this host: independent check of what landed
    const want = walk(root); delete want['sub dir/link-to-passwd'];
    const got = walk(devRoot);
    check('remote tree identical to local (names + sha256, empty dir + empty file)', JSON.stringify(got) === JSON.stringify(want), `${Object.keys(got).length} vs ${Object.keys(want).length} entries`);
    check('progress events emitted', events.some((e) => e.startsWith('running')) && events.some((e) => e.startsWith('done')));

    // conflict policies
    const h2 = await queue.uploadPaths([path.join(root, 'top file.txt')], path.posix.join(devRoot), { conflict: 'rename' }); await h2.done;
    check("conflict 'rename' keeps both", fs.existsSync(path.join(devRoot, 'top file (1).txt')) && fs.readFileSync(path.join(devRoot, 'top file.txt'), 'utf8') === 'hello');
    const h3 = await queue.uploadPaths([path.join(root, 'top file.txt')], devRoot, { conflict: 'skip' }); const j3 = await h3.done;
    check("conflict 'skip' skips", j3[0].state === 'skipped');
    fs.writeFileSync(path.join(devRoot, 'top file.txt'), 'changed on device');
    const h4 = await queue.uploadPaths([path.join(root, 'top file.txt')], devRoot, { conflict: 'overwrite' }); await h4.done;
    check("conflict 'overwrite' replaces", fs.readFileSync(path.join(devRoot, 'top file.txt'), 'utf8') === 'hello');

    // download the whole tree back
    const dl = path.join(local, 'downloaded'); fs.mkdirSync(dl);
    const h5 = await queue.downloadPaths([devRoot], dl);
    const j5 = await h5.done;
    check('download tree: all done', j5.every((j) => j.state === 'done'), j5.filter((j) => j.state !== 'done').map((j) => j.error).join('; '));
    const back = walk(path.join(dl, path.basename(root)));
    const expect = {}; for (const k of Object.keys({ ...want, 'top file (1).txt': 1 }).sort()) expect[k] = k === 'top file (1).txt' ? want['top file.txt'] : want[k]; const sortObj = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
    check('downloaded tree identical (incl. empty dir)', sortObj(back) === sortObj(expect), Object.keys(expect).filter((k) => back[k] !== expect[k]).concat(Object.keys(back).filter((k) => !(k in expect))).join(' / '));

    // hostile remote names must not escape the destination
    const fsx = require('fs');
    fsx.writeFileSync(path.join(remote, '..x'), 'dots'); // legal name starting with dots
    const h6 = await queue.downloadPaths([path.join(remote, '..x')], dl); const j6 = await h6.done;
    check("name '..x' (legal) downloads inside destination", j6[0].state === 'done' && fs.existsSync(path.join(dl, '..x')));
    const h7 = await queue.downloadPaths([remote + '/../../etc/passwd'], dl).catch((e) => ({ done: Promise.resolve([{ state: 'failed', error: e.message }]) }));
    const j7 = await h7.done; check('traversal-style remote path not written outside destination', !fs.existsSync(path.join(dl, '..', 'passwd')) );
    check('no leftover .part files', walk(dl) && !Object.keys(walk(dl)).some((k) => k.includes('.part-')));
  } catch (e) { check('unexpected exception', false, e.stack); }
  await t.cleanup(); done();
})();

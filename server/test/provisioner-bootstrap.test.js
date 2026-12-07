'use strict';
// Service-account bootstrap logic with a fake Mesh world, plus the offline step with a fake CLI runner.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { ensureServiceAccount, offlineBootstrap, markerPath, SERVICE_SITE_RIGHTS } = require('../provisioner/bootstrap');
let fails = 0; const tests = []; const t = (n, f) => tests.push([n, f]);

function world(users) {
  const w = { users, calls: [] };
  w.makeControl = (account) => {
    const id = 'user//' + account; let up = false;
    return {
      get userinfo() { return w.users[id]; },
      async connect() { if (!w.users[id]) throw new Error('refused'); up = true; },
      async request(action, p = {}) {
        w.calls.push({ as: account, action, p });
        if (!w.users[id]) throw new Error('gone');
        const admin = w.users[id].siteadmin === 0xFFFFFFFF;
        if (action === 'users') return { users: Object.values(w.users) };
        if (action === 'adduser') { if (!admin) return { result: 'Permission denied' }; w.users['user//' + p.username] = { _id: 'user//' + p.username, siteadmin: p.siteadmin }; return { result: 'ok' }; }
        if (action === 'edituser') { if (!admin) return { result: 'Permission denied' }; w.users[p.userid].siteadmin = p.siteadmin; return { result: 'ok' }; }
        if (action === 'deleteuser') { delete w.users[p.userid]; return { result: 'ok' }; }
        throw new Error('unexpected ' + action);
      },
      close() {},
    };
  };
  return w;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rivet-prov-'));
const cfgFor = (dir) => ({ serviceAccount: 'rivet-provisioner', bootstrapAccount: 'rivet-provisioner-boot', dataDir: dir });
const BOOT = { _id: 'user//rivet-provisioner-boot', siteadmin: 0xFFFFFFFF };

t('first start: the bootstrap admin creates the service account with ONLY the manage-users right, then removes itself', async () => {
  const dir = tmp(), w = world({ [BOOT._id]: { ...BOOT } });
  try {
    await ensureServiceAccount({ cfg: cfgFor(dir), makeControl: w.makeControl });
    const add = w.calls.find((c) => c.action === 'adduser'); assert.deepStrictEqual({ ...add.p }, { username: 'rivet-provisioner', randomPassword: true, siteadmin: 2 });
    assert.strictEqual(w.users['user//rivet-provisioner'].siteadmin, 2); assert.ok(!w.users[BOOT._id], 'bootstrap administrator deleted'); assert.ok(fs.existsSync(markerPath(dir)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
t('later starts: nothing is created or changed; a leftover bootstrap admin is removed', async () => {
  const dir = tmp(), w = world({ 'user//rivet-provisioner': { _id: 'user//rivet-provisioner', siteadmin: 2 } });
  try {
    await ensureServiceAccount({ cfg: cfgFor(dir), makeControl: w.makeControl }); assert.ok(!w.calls.some((c) => ['adduser', 'edituser', 'deleteuser'].includes(c.action)));
    w.users[BOOT._id] = { ...BOOT }; await ensureServiceAccount({ cfg: cfgFor(dir), makeControl: w.makeControl }); assert.ok(!w.users[BOOT._id]); assert.strictEqual(w.users['user//rivet-provisioner'].siteadmin, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
t('service account with wrong rights (for example a full administrator) is brought back to exactly the manage-users right', async () => {
  const dir = tmp(), w = world({ [BOOT._id]: { ...BOOT }, 'user//rivet-provisioner': { _id: 'user//rivet-provisioner', siteadmin: 0xFFFFFFFF } });
  try { await ensureServiceAccount({ cfg: cfgFor(dir), makeControl: w.makeControl }); assert.strictEqual(w.users['user//rivet-provisioner'].siteadmin, SERVICE_SITE_RIGHTS); assert.ok(w.calls.some((c) => c.action === 'edituser')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
t('no usable account at all: a clear error that names the marker file, nothing is written', async () => {
  const dir = tmp(), w = world({});
  try { await assert.rejects(ensureServiceAccount({ cfg: cfgFor(dir), makeControl: w.makeControl }), /bootstrap account is not available.*provisioner-ready/); assert.ok(!fs.existsSync(markerPath(dir))); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
t('offline step: runs Mesh CLI for create + admin, passes only a hash (no password), skips when already done', () => {
  const dir = tmp(), runs = [];
  const run = (exe, args) => { runs.push(args); return { status: 0, stdout: args.includes('--createaccount') ? 'Done.\n' : 'User rivet-provisioner-boot set to site administrator.\n', stderr: '' }; };
  try {
    assert.strictEqual(offlineBootstrap({ dataDir: dir, account: 'rivet-provisioner-boot', run, meshJs: '/x/meshcentral.js' }).skipped, false);
    assert.strictEqual(runs.length, 2); const create = runs[0]; const hp = create[create.indexOf('--hashpass') + 1];
    assert.ok(!create.includes('--pass')); assert.match(hp, /^[A-Za-z0-9+\/=]{100,},[A-Za-z0-9+\/=]{100,}$/); assert.deepStrictEqual(runs[1].slice(runs[1].indexOf('--admin')), ['--admin', 'rivet-provisioner-boot']);
    assert.ok(runs.every((a) => a.includes('--datapath') && a.includes(dir)));
    fs.writeFileSync(markerPath(dir), 'ok'); assert.strictEqual(offlineBootstrap({ dataDir: dir, account: 'x', run, meshJs: '/x' }).skipped, true); assert.strictEqual(runs.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
t('offline step: an unexpected CLI result stops start-up', () => {
  const dir = tmp(); try { assert.throws(() => offlineBootstrap({ dataDir: dir, account: 'x', run: () => ({ status: 0, stdout: 'Invalid user name.\n', stderr: '' }), meshJs: '/x' }), /CLI step failed/); assert.throws(() => offlineBootstrap({ dataDir: dir, account: 'x', run: () => ({ status: 1, stdout: '', stderr: 'boom' }), meshJs: '/x' }), /CLI step failed/); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
(async () => { for (const [n, f] of tests) { try { await f(); console.log('PASS ' + n); } catch (e) { fails++; console.log('FAIL ' + n + '  ' + (e && e.message)); } } console.log(fails ? `FAILED (${fails})` : 'ALL PASSED'); process.exit(fails ? 1 : 0); })();

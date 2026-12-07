'use strict';
// Creating the provisioner's Mesh service account.
//   Offline (before MeshCentral starts, MeshCentral's own CLI): a short-lived bootstrap administrator with a random password nobody knows.
//   Online (first start, over the control channel): the bootstrap administrator creates the service account with ONLY the "manage users" site right,
//   then deletes itself. From then on only the service account is used. Idempotent and crash-safe: every step checks before it acts.
// Why two steps: MeshCentral's CLI can only create accounts with no site rights or full administrator; it cannot grant a narrower mask, and an account
// cannot change its own site rights. The bootstrap administrator exists for seconds, and no password for either account is ever known or stored.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const V = require('./validate');

const MARKER = 'provisioner-ready';
const SERVICE_SITE_RIGHTS = V.SITE.MANAGEUSERS;   // proven sufficient (and the smallest that works) by test/provisioner-integration.js

function markerPath(dataDir) { return path.join(dataDir, MARKER); }

/** salt,hash for a throw-away random password, in MeshCentral's own format. The password itself is never kept or shown. */
function throwawayHash() {
  const salt = crypto.randomBytes(128).toString('base64');
  const hash = crypto.pbkdf2Sync(crypto.randomBytes(48).toString('base64'), salt, 12000, 128, 'sha384').toString('base64');
  return salt + ',' + hash;
}

function offlineBootstrap({ dataDir, account, log = () => {}, run = spawnSync, meshJs }) {
  if (fs.existsSync(markerPath(dataDir))) return { skipped: true };
  meshJs = meshJs || require.resolve('meshcentral/meshcentral.js');
  const base = ['--disable-proto=delete', meshJs, '--datapath', dataDir, '--filespath', path.join(dataDir, 'files')];
  const cli = (extra, okRe) => {
    const r = run(process.execPath, [...base, ...extra], { encoding: 'utf8', timeout: 180000 });
    const out = String(r.stdout || '') + String(r.stderr || '');
    if (r.status !== 0 || !okRe.test(out)) throw new Error('MeshCentral CLI step failed: ' + out.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 200));
  };
  log('bootstrap_offline', { step: 'create-account' });
  cli(['--createaccount', account, '--hashpass', throwawayHash(), '--domain', ''], /Done\.|already exists/i);
  log('bootstrap_offline', { step: 'grant-bootstrap-admin' });
  cli(['--admin', account], /set to site administrator/i);
  return { skipped: false };
}

/**
 * Online part. makeControl(accountName) returns a fresh MeshControl for that identity. Resolves when the service account can sign in and holds exactly
 * SERVICE_SITE_RIGHTS; throws Error with an operator-readable message otherwise. Writes the marker file on success.
 */
async function ensureServiceAccount({ cfg, makeControl, log = () => {} }) {
  const svcId = 'user//' + cfg.serviceAccount, bootId = 'user//' + cfg.bootstrapAccount;
  const tryConnect = async (name) => { const c = makeControl(name); try { await c.connect(); return c; } catch { c.close(); return null; } };
  const finish = () => { try { fs.writeFileSync(markerPath(cfg.dataDir), 'ok\n', { mode: 0o600 }); } catch {} };

  let svc = await tryConnect(cfg.serviceAccount);
  if (svc && svc.userinfo.siteadmin === SERVICE_SITE_RIGHTS) {
    svc.close();
    const boot = await tryConnect(cfg.bootstrapAccount);   // a bootstrap administrator left over from an interrupted first start: remove it now
    if (boot) { try { await boot.request('deleteuser', { userid: bootId }); } catch {} boot.close(); log('bootstrap_cleanup', { removed: true }); }
    finish(); return;
  }
  if (svc) svc.close();

  const boot = await tryConnect(cfg.bootstrapAccount);
  if (!boot) throw new Error(`service account ${cfg.serviceAccount} cannot sign in and the bootstrap account is not available. Delete ${markerPath(cfg.dataDir)} and restart the server to run the bootstrap again.`);
  try {
    const users = await boot.request('users');
    if (!Array.isArray(users.users)) throw new Error('bootstrap account cannot list users');
    const have = users.users.find((u) => u._id === svcId);
    if (!have) {
      const r = await boot.request('adduser', { username: cfg.serviceAccount, randomPassword: true, siteadmin: SERVICE_SITE_RIGHTS });
      if (r.result !== 'ok') throw new Error('creating the service account failed: ' + String(r.result).slice(0, 80));
      log('bootstrap_online', { step: 'service-account-created' });
    } else if (have.siteadmin !== SERVICE_SITE_RIGHTS) {
      const r = await boot.request('edituser', { userid: svcId, siteadmin: SERVICE_SITE_RIGHTS });
      if (r.result !== 'ok') throw new Error('setting the service account rights failed: ' + String(r.result).slice(0, 80));
      log('bootstrap_online', { step: 'service-account-rights-set' });
    }
    try { await boot.request('deleteuser', { userid: bootId }); } catch { /* the session is closed by the server as the account disappears */ }
  } finally { boot.close(); }

  svc = await tryConnect(cfg.serviceAccount);
  if (!svc || svc.userinfo.siteadmin !== SERVICE_SITE_RIGHTS) { if (svc) svc.close(); throw new Error('service account did not come up with the expected rights after bootstrap'); }
  svc.close();
  log('bootstrap_online', { step: 'done' });
  finish();
}

module.exports = { offlineBootstrap, ensureServiceAccount, markerPath, throwawayHash, SERVICE_SITE_RIGHTS, MARKER };

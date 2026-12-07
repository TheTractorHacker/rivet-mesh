'use strict';
// Entry point for the container and for bare-metal installs: render config.json into the data directory, then run the pinned MeshCentral.
// Refuses to start on an invalid configuration. MeshCentral runs in this same process tree; no MeshCentral file is modified.
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { render, ConfigError } = require('./render-config');
const { enabled: provisionerEnabled, parse: parseProvisioner, ProvisionerConfigError } = require('../provisioner/config');
const { offlineBootstrap } = require('../provisioner/bootstrap');

const data = path.resolve(process.env.RIVET_MESH_DATA || path.join(__dirname, '..', 'data'));
try {
  const { config, warnings } = render(process.env);
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  for (const w of warnings) console.error('warning: ' + w);
  // The agent icon is referenced relative to the data directory by MeshCentral: copy the branding file next to the config.
  const icon = (config.domains[''].agentCustomization || {}).image;
  if (icon) {
    const src = path.resolve(__dirname, '..', icon);
    if (!src.startsWith(path.resolve(__dirname, '..') + path.sep) || !fs.existsSync(src)) throw new ConfigError(`RIVET_MESH_AGENT_ICON file not found inside the repository: ${icon}`);
    fs.mkdirSync(path.join(data, path.dirname(icon)), { recursive: true });
    const dest = path.join(data, icon);
    try { fs.rmSync(dest, { force: true }); } catch {}   // a previous copy from a read-only install directory keeps its read-only mode and could not be overwritten
    fs.copyFileSync(src, dest); fs.chmodSync(dest, 0o644);
  }
} catch (e) {
  if (e instanceof ConfigError) { console.error('config error: ' + e.message); process.exit(2); }
  throw e;
}

// Optional provisioner (off unless RIVET_PROVISIONER_SECRET is set): validate its settings now, so a bad one stops the whole start-up, and create its
// short-lived bootstrap account while MeshCentral is still stopped (MeshCentral's local database allows one process at a time).
let provisioner = null;
if (provisionerEnabled(process.env)) {
  try {
    const cfg = parseProvisioner(process.env);
    const r = offlineBootstrap({ dataDir: cfg.dataDir, account: cfg.bootstrapAccount, log: (e, f) => console.log(JSON.stringify({ svc: 'start', event: e, ...f })) });
    if (!r.skipped) console.log('provisioner: bootstrap account prepared');
  } catch (e) {
    if (e instanceof ProvisionerConfigError) { console.error('provisioner config error: ' + e.message); process.exit(2); }
    console.error('provisioner bootstrap failed: ' + e.message); process.exit(1);
  }
}

const mesh = require.resolve('meshcentral/meshcentral.js');
const child = spawn(process.execPath, ['--disable-proto=delete', mesh, '--datapath', data, '--filespath', path.join(data, 'files')], { stdio: 'inherit' });
let stopping = false;
if (provisionerEnabled(process.env)) {
  // Second process next to MeshCentral. It restarts with a growing delay if it dies; MeshCentral never depends on it.
  let delay = 1000;
  const startProvisioner = () => {
    provisioner = spawn(process.execPath, [path.join(__dirname, '..', 'provisioner', 'index.js')], { stdio: 'inherit' });
    const began = Date.now();
    provisioner.on('exit', (code) => {
      provisioner = null;
      if (stopping || code === 2) return;   // 2 = bad configuration: do not loop
      delay = Date.now() - began > 60000 ? 1000 : Math.min(delay * 2, 30000);
      console.error(`provisioner exited (${code}); restarting in ${delay / 1000}s`);
      setTimeout(() => { if (!stopping) startProvisioner(); }, delay).unref();
    });
  };
  startProvisioner();
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stopping = true; if (provisioner) provisioner.kill(sig); child.kill(sig); });
child.on('exit', (code, sig) => { stopping = true; if (provisioner) provisioner.kill('SIGTERM'); process.exit(code === null ? (sig ? 1 : 0) : code); });

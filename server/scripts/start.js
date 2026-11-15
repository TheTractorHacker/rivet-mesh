'use strict';
// Entry point for the container and for bare-metal installs: render config.json into the data directory, then run the pinned MeshCentral.
// Refuses to start on an invalid configuration. MeshCentral runs in this same process tree; no MeshCentral file is modified.
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { render, ConfigError } = require('./render-config');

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
    fs.copyFileSync(src, path.join(data, icon));
  }
} catch (e) {
  if (e instanceof ConfigError) { console.error('config error: ' + e.message); process.exit(2); }
  throw e;
}
const mesh = require.resolve('meshcentral/meshcentral.js');
const child = spawn(process.execPath, ['--disable-proto=delete', mesh, '--datapath', data, '--filespath', path.join(data, 'files')], { stdio: 'inherit' });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, sig) => process.exit(code === null ? (sig ? 1 : 0) : code));

'use strict';
const nodePath = require('path');
// Renders MeshCentral's config.json from environment variables (see .env.example). Pure and testable: no network, no writes unless run as a script.
// Every key written here was checked against MeshCentral 1.3.1 (meshcentral.js / webserver.js). MeshCentral lower-cases keys, so camelCase is for readability.
// Secure defaults: no open registration, no Intel AMT listener, no plain-HTTP redirect, login cookie key supplied by the operator (never generated into the repo).

const HOST_RE = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const SERVICE_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

class ConfigError extends Error {}

function bool(v, dflt, name) {
  if (v === undefined || v === '') return dflt;
  if (/^(1|true|yes)$/i.test(v)) return true;
  if (/^(0|false|no)$/i.test(v)) return false;
  throw new ConfigError(`${name} must be true or false`);
}
function port(v, dflt, name, allowZero) {
  if (v === undefined || v === '') return dflt;
  if (!/^\d{1,5}$/.test(v)) throw new ConfigError(`${name} must be a port number`);
  const n = Number(v);
  if (n > 65535 || (n === 0 && !allowZero) || (n < 1024 && n !== 0 && name !== 'RIVET_MESH_ALIAS_PORT')) throw new ConfigError(`${name} is out of range`);
  return n;
}
function httpsUrl(v, name) {
  let u; try { u = new URL(v); } catch { throw new ConfigError(`${name} must be an https:// URL`); }
  if (u.protocol !== 'https:' || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) throw new ConfigError(`${name} must be an https:// origin with no path, credentials or query`);
  return u.origin + '/';
}

/** env: plain object of environment variables. Returns { config, warnings }. Throws ConfigError on anything unsafe or malformed. */
function render(env) {
  const warnings = [];
  const host = (env.RIVET_MESH_HOSTNAME || '').trim().toLowerCase();
  if (!host) throw new ConfigError('RIVET_MESH_HOSTNAME is required (the public DNS name technicians and agents use)');
  if (!HOST_RE.test(host) || /^\d+(\.\d+){3}$/.test(host)) throw new ConfigError('RIVET_MESH_HOSTNAME must be a DNS name, not an IP address');

  const key = (env.RIVET_MESH_LOGIN_KEY || '').trim();
  if (!/^[0-9a-fA-F]{160}$/.test(key)) throw new ConfigError('RIVET_MESH_LOGIN_KEY must be 160 hex characters (80 random bytes). Generate one with scripts/setup.sh or: openssl rand -hex 80');

  const mode = (env.RIVET_MESH_MODE || 'proxy').trim().toLowerCase();
  if (mode !== 'proxy' && mode !== 'selfsigned') throw new ConfigError('RIVET_MESH_MODE must be "proxy" (behind a TLS reverse proxy, recommended) or "selfsigned" (testing only)');

  const listen = port(env.RIVET_MESH_PORT, 4430, 'RIVET_MESH_PORT');
  const alias = port(env.RIVET_MESH_ALIAS_PORT, 443, 'RIVET_MESH_ALIAS_PORT');
  const settings = { cert: host, port: listen, aliasPort: alias, redirPort: 0, mpsPort: 0, loginCookieEncryptionKey: key.toLowerCase() };
  // MeshCentral's default backup folder sits next to the install directory (meshcentral.js:90/103), which is read-only in the container.
  // Daily backups of the data folder, kept 10 days, inside the data volume (settings.autoBackup, meshcentral.js:2223-2232).
  settings.autoBackup = { backupIntervalHours: 24, keepLastDaysBackup: 10, backupPath: nodePath.join(nodePath.resolve(env.RIVET_MESH_DATA || './data'), 'backups') };

  if (mode === 'proxy') {
    // TLS ends at the reverse proxy. MeshCentral must trust ONLY that proxy's forwarded client address, or any caller could spoof it.
    const trusted = (env.RIVET_MESH_TRUSTED_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!trusted.length) throw new ConfigError('RIVET_MESH_TRUSTED_PROXY is required in proxy mode (IP or CIDR of the reverse proxy; comma separated)');
    for (const t of trusted) if (!/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(t)) throw new ConfigError(`RIVET_MESH_TRUSTED_PROXY entry is not an IP or CIDR: ${t.slice(0, 40)}`);
    settings.tlsOffload = trusted;   // MeshCentral trusts forwarded client addresses ONLY from these (webserver.js:7259-7266)
  } else {
    warnings.push('selfsigned mode: MeshCentral presents its own certificate, which browsers and the console will not trust by default. Use proxy mode for real deployments.');
  }

  const title = (env.RIVET_MESH_TITLE || 'Rivet Mesh').trim();
  const company = (env.RIVET_MESH_COMPANY || 'Rivet IT Ops').trim();
  const agentName = (env.RIVET_MESH_AGENT_NAME || 'Rivet Remote Agent').trim();
  const service = (env.RIVET_MESH_AGENT_SERVICE || 'RivetAgent').trim();
  for (const [n, v] of [['RIVET_MESH_TITLE', title], ['RIVET_MESH_COMPANY', company], ['RIVET_MESH_AGENT_NAME', agentName]]) if (!NAME_RE.test(v)) throw new ConfigError(`${n} may contain letters, digits, spaces, dot, underscore and hyphen (64 characters max)`);
  if (!SERVICE_RE.test(service)) throw new ConfigError('RIVET_MESH_AGENT_SERVICE must be letters and digits only, starting with a letter (32 max)');

  const domain = {
    title, title2: company,
    newAccounts: bool(env.RIVET_MESH_ALLOW_NEW_ACCOUNTS, false, 'RIVET_MESH_ALLOW_NEW_ACCOUNTS'),
    allowFraming: false,
    agentCustomization: {
      displayName: agentName,
      description: `${agentName} (${company})`,
      companyName: company,
      serviceName: service,
      installText: `Installs ${agentName}, which lets ${company} support this computer.`,
    },
  };
  if (domain.newAccounts) warnings.push('open account registration is ON: anyone who can reach the server can create an account. Turn it off after setup.');
  if ((env.RIVET_MESH_AGENT_ICON || '').trim()) {
    const icon = env.RIVET_MESH_AGENT_ICON.trim();
    if (!/^[A-Za-z0-9_./-]{1,200}\.png$/.test(icon) || icon.includes('..')) throw new ConfigError('RIVET_MESH_AGENT_ICON must be a relative .png path without ".."');
    domain.agentCustomization.image = icon;
  }
  const certUrl = (env.RIVET_MESH_CERT_URL || '').trim();
  if (certUrl) {
    if (mode !== 'proxy') throw new ConfigError('RIVET_MESH_CERT_URL only applies in proxy mode');
    // Agents pin the certificate hash the TLS endpoint presents. Behind a proxy with its own certificate, MeshCentral must learn that certificate
    // or every agent is held at the door ("bad web cert hash").
    domain.certUrl = httpsUrl(certUrl, 'RIVET_MESH_CERT_URL');
  } else if (mode === 'proxy') {
    warnings.push('RIVET_MESH_CERT_URL is empty: agents behind a proxy that presents its own certificate will be refused (bad web cert hash). Set it to https://<your hostname>/ unless MeshCentral serves the certificate itself.');
  }
  return { config: { $schema: 'https://raw.githubusercontent.com/Ylianst/MeshCentral/master/meshcentral-config-schema.json', settings, domains: { '': domain } }, warnings };
}

module.exports = { render, ConfigError };

if (require.main === module) {
  const fs = require('fs');
  const path = require('path');
  const out = process.argv[2] || path.join(process.env.RIVET_MESH_DATA || './data', 'config.json');
  try {
    const { config, warnings } = render(process.env);
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    fs.writeFileSync(out, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });   // holds the login cookie key
    for (const w of warnings) console.error('warning: ' + w);
    console.log(`wrote ${out}`);
  } catch (e) {
    if (e instanceof ConfigError) { console.error('config error: ' + e.message); process.exit(2); }
    throw e;
  }
}

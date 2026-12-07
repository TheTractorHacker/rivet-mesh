'use strict';
// Validated settings for the provisioner. Pure and testable: reads a plain env object, touches nothing else.
// The provisioner is OFF unless RIVET_PROVISIONER_SECRET is set. Every value is checked; anything unsafe or malformed throws ProvisionerConfigError
// (the process then refuses to start). The Mesh side (hostname, ports, login key, mode) is validated by the same renderer the server uses.
const net = require('net');
const path = require('path');
const { render, ConfigError } = require('../scripts/render-config');

class ProvisionerConfigError extends Error {}

const SERVICE_ACCOUNT = 'rivet-provisioner';            // the least-privilege Mesh account the provisioner signs in as (site right MANAGEUSERS only)
const BOOTSTRAP_ACCOUNT = 'rivet-provisioner-boot';     // short-lived administrator used once to create the service account, then deleted

function enabled(env) { return typeof env.RIVET_PROVISIONER_SECRET === 'string' && env.RIVET_PROVISIONER_SECRET !== ''; }

/** Returns null when the secret is acceptable, otherwise a short reason (never the secret itself). */
function secretProblem(secret) {
  if (typeof secret !== 'string') return 'missing';
  if (secret.length < 32) return 'shorter than 32 characters';
  if (secret.length > 512) return 'longer than 512 characters';
  if (!/^[\x21-\x7e]+$/.test(secret)) return 'contains spaces or non-printable/non-ASCII characters';
  if (new Set(secret).size < 12) return 'not random enough (fewer than 12 distinct characters)';
  return null;
}

function intIn(v, dflt, name, lo, hi) {
  if (v === undefined || v === '') return dflt;
  if (!/^\d{1,9}$/.test(v)) throw new ProvisionerConfigError(`${name} must be a whole number`);
  const n = Number(v);
  if (n < lo || n > hi) throw new ProvisionerConfigError(`${name} must be between ${lo} and ${hi}`);
  return n;
}

function addressList(v, name) {
  const out = [];
  for (const raw of String(v || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [addr, bits, extra] = raw.split('/');
    const fam = net.isIP(addr);
    if (!fam || extra !== undefined) throw new ProvisionerConfigError(`${name} entry is not an IP or CIDR: ${raw.slice(0, 40)}`);
    if (bits !== undefined) {
      if (!/^\d{1,3}$/.test(bits) || Number(bits) > (fam === 4 ? 32 : 128)) throw new ProvisionerConfigError(`${name} entry has a bad prefix length: ${raw.slice(0, 40)}`);
    }
    out.push({ addr, family: fam === 4 ? 'ipv4' : 'ipv6', prefix: bits === undefined ? undefined : Number(bits) });
  }
  return out;
}

function parse(env) {
  if (!enabled(env)) throw new ProvisionerConfigError('RIVET_PROVISIONER_SECRET is not set (the provisioner is off)');
  const problem = secretProblem(env.RIVET_PROVISIONER_SECRET);
  if (problem) throw new ProvisionerConfigError(`RIVET_PROVISIONER_SECRET is ${problem}. Use at least 32 random characters, for example: openssl rand -hex 32`);
  let mesh;
  try { mesh = render(env); } catch (e) { if (e instanceof ConfigError) throw new ProvisionerConfigError(e.message); throw e; }
  const s = mesh.config.settings;
  const mode = (env.RIVET_MESH_MODE || 'proxy').trim().toLowerCase();
  const bind = (env.RIVET_PROVISIONER_BIND || '127.0.0.1').trim();
  if (!net.isIP(bind)) throw new ProvisionerConfigError('RIVET_PROVISIONER_BIND must be an IP address (default 127.0.0.1)');
  const port = intIn(env.RIVET_PROVISIONER_PORT, 4440, 'RIVET_PROVISIONER_PORT', 1024, 65535);
  if (port === s.port) throw new ProvisionerConfigError('RIVET_PROVISIONER_PORT must differ from RIVET_MESH_PORT');
  const allow = addressList(env.RIVET_PROVISIONER_ALLOW || '127.0.0.1,::1', 'RIVET_PROVISIONER_ALLOW');
  if (!allow.length) throw new ProvisionerConfigError('RIVET_PROVISIONER_ALLOW must list at least one IP or CIDR');
  const trustedProxy = addressList(env.RIVET_PROVISIONER_TRUSTED_PROXY, 'RIVET_PROVISIONER_TRUSTED_PROXY');
  return {
    secret: env.RIVET_PROVISIONER_SECRET,
    bind, port, allow, trustedProxy,
    rateLimitPerMinute: intIn(env.RIVET_PROVISIONER_RATE_LIMIT, 120, 'RIVET_PROVISIONER_RATE_LIMIT', 1, 6000),
    timeoutMs: intIn(env.RIVET_PROVISIONER_TIMEOUT_MS, 15000, 'RIVET_PROVISIONER_TIMEOUT_MS', 1000, 120000),
    bodyLimit: 4096,
    maxConnections: intIn(env.RIVET_PROVISIONER_MAX_CONNECTIONS, 64, 'RIVET_PROVISIONER_MAX_CONNECTIONS', 1, 10000),
    mesh: {
      // TLS ends at the reverse proxy: in proxy mode MeshCentral listens on plain HTTP/WS on loopback; in selfsigned mode it is HTTPS with its own certificate.
      controlUrl: `${mode === 'proxy' ? 'ws' : 'wss'}://127.0.0.1:${s.port}/control.ashx?moreargs=1`,
      tls: mode !== 'proxy',
      loginKey: s.loginCookieEncryptionKey,
      hostname: s.cert, aliasPort: s.aliasPort, port: s.port,
    },
    dataDir: path.resolve(env.RIVET_MESH_DATA || path.join(__dirname, '..', 'data')),
    serviceAccount: SERVICE_ACCOUNT, bootstrapAccount: BOOTSTRAP_ACCOUNT,
  };
}

/** Startup warnings (plain strings, no secrets). Without a trusted proxy every caller behind a reverse proxy shares the proxy's address. */
function warnings(cfg) {
  const out = [];
  if (!cfg.trustedProxy.length) out.push('RIVET_PROVISIONER_TRUSTED_PROXY is not set: if a reverse proxy sits in front of the provisioner, all callers share the proxy address, so rate limits and per-caller logging cannot tell them apart. Set it to the proxy address when you run behind one.');
  return out;
}

module.exports = { warnings, parse, enabled, secretProblem, addressList, ProvisionerConfigError, SERVICE_ACCOUNT, BOOTSTRAP_ACCOUNT };

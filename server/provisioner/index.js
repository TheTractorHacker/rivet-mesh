'use strict';
// Entry point: node provisioner/index.js (started by scripts/start.js when RIVET_PROVISIONER_SECRET is set). Exits 2 on a bad configuration.
const { parse, warnings, ProvisionerConfigError } = require('./config');
const { KeyedQueue } = require('./queue');
const { MeshControl } = require('./mesh');
const { createService } = require('./service');
const { createServer } = require('./server');
const { ensureServiceAccount } = require('./bootstrap');

const SENSITIVE = /secret|cookie|password|authorization|token|body|key|url/i;
function makeLog(out = process.stdout) {
  return (event, fields = {}) => {
    const safe = {}; for (const [k, v] of Object.entries(fields)) if (!SENSITIVE.test(k)) safe[k] = v;
    out.write(JSON.stringify({ t: new Date().toISOString(), svc: 'provisioner', event, ...safe }) + '\n');
  };
}

async function main(env = process.env) {
  const log = makeLog();
  let cfg;
  try { cfg = parse(env); } catch (e) { if (e instanceof ProvisionerConfigError) { console.error('provisioner config error: ' + e.message); process.exit(2); } throw e; }
  const makeControl = (account) => new MeshControl({ url: cfg.mesh.controlUrl, tls: cfg.mesh.tls, loginKey: cfg.mesh.loginKey, account, timeoutMs: cfg.timeoutMs });
  const control = makeControl(cfg.serviceAccount);
  const svc = createService({ control, queue: new KeyedQueue(), cfg: { serviceAccount: cfg.serviceAccount, bootstrapAccount: cfg.bootstrapAccount, hostname: cfg.mesh.hostname, aliasPort: cfg.mesh.aliasPort }, log });
  const api = createServer({ cfg, svc, log });
  const addr = await api.listen();
  for (const w of warnings(cfg)) log('warning', { message: w });
  log('listening', { bind: addr.address, port: addr.port });

  let stopping = false, timer = null;
  const keepAlive = () => { if (!stopping) control.connect().catch(() => {}); };
  (async () => {   // wait for MeshCentral, make sure the service account exists with the right rights, then keep the control connection up
    for (let attempt = 1; !stopping; attempt++) {
      try { await ensureServiceAccount({ cfg, makeControl, log }); break; }
      catch (e) { if (attempt === 1 || attempt % 12 === 0) log('waiting_for_mesh', { attempt, reason: String(e.message).slice(0, 200) }); await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * attempt))); }
    }
    if (stopping) return;
    keepAlive(); timer = setInterval(keepAlive, 5000); timer.unref();
    log('ready', {});
  })();

  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { stopping = true; if (timer) clearInterval(timer); control.close(); await api.close(); process.exit(0); });
}

module.exports = { main, makeLog };
if (require.main === module) main().catch((e) => { console.error('provisioner failed: ' + (e && e.message)); process.exit(1); });

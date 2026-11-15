'use strict';
// Container health: MeshCentral answers /health.ashx on its own port (plain HTTP behind a proxy, self-signed HTTPS otherwise).
const mode = (process.env.RIVET_MESH_MODE || 'proxy').toLowerCase();
const lib = require(mode === 'proxy' ? 'http' : 'https');
const req = lib.get({ host: '127.0.0.1', port: Number(process.env.RIVET_MESH_PORT || 4430), path: '/health.ashx', timeout: 4000, rejectUnauthorized: false }, (r) => { r.resume(); process.exit(r.statusCode < 500 ? 0 : 1); });
req.on('error', () => process.exit(1)); req.on('timeout', () => { req.destroy(); process.exit(1); });

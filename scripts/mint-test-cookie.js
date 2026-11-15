// Mint a MeshCentral login cookie for the THROWAWAY test server (same format as MeshCentral's own encodeCookie and Core's MeshCookie::login()).
// Key comes from the environment (never the command line):  MESH_LOGIN_KEY=<160 hex chars> node scripts/mint-test-cookie.js user//testadmin [--once] [--ip 1.2.3.4]
const crypto = require('crypto');
const key = Buffer.from(process.env.MESH_LOGIN_KEY || '', 'hex');
if (key.length !== 80) { console.error('MESH_LOGIN_KEY must be 160 hex chars (80 bytes)'); process.exit(2); }
const userid = process.argv[2]; if (!userid || !/^user\//.test(userid)) { console.error('usage: node mint-test-cookie.js user//name [--once] [--ip x]'); process.exit(2); }
const o = { u: userid, a: 3 }; // the form Core's MeshCookie::login() produces
if (process.argv.includes('--once')) o.once = crypto.randomBytes(12).toString('hex'); // MeshCentral then refuses to accept this cookie twice
const ipi = process.argv.indexOf('--ip'); if (ipi > 0) o.ip = process.argv[ipi + 1]; // only for negative tests: an ip claim binds the cookie to that client
o.time = Math.floor(Date.now() / 1000);
const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key.subarray(0, 32), iv);
const enc = Buffer.concat([c.update(JSON.stringify(o), 'utf8'), c.final()]);
process.stdout.write(Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64').replace(/\+/g, '@').replace(/\//g, '$') + '\n');

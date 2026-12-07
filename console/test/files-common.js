// Shared setup for the file-transfer tests: logs in to the throwaway server (4431) and opens FilesSessions to dev-mesh.
const path = require('path'), os = require('os'), fs = require('fs'), crypto = require('crypto');
const dist = path.join(__dirname, '..', 'dist');
const { MeshClient, probeCert } = require(path.join(dist, 'mesh.js'));
const { FilesSession } = require(path.join(dist, 'files', 'session.js'));
const { TransferQueue } = require(path.join(dist, 'files', 'queue.js'));
const S = 'https://localhost:4431';
const SCRATCH = process.env.FILES_TEST_DIR || path.join(require('os').tmpdir(), 'rivet-console-test');
try { fs.mkdirSync(SCRATCH, { recursive: true }); } catch { /* created on demand */ }

async function setup() {
  const p = await probeCert(S);
  const c = new MeshClient(S, p.hash);
  await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh');
  if (!dev || !dev.online) throw new Error('dev-mesh agent not online (run scripts/test-agent.sh)');
  const open = () => FilesSession.open(c, dev.id);
  const rand = crypto.randomBytes(4).toString('hex');
  const local = fs.mkdtempSync(path.join(SCRATCH, 'ft-'));
  const remote = '/tmp/bgft-' + rand;
  const sess = await open();
  await sess.mkdir(remote);
  const queue = new TransferQueue({ openSession: open, concurrency: 2 });
  const cleanup = async () => { try { await sess.remove('/tmp', ['bgft-' + rand]); } catch {} queue.dispose(); sess.close(); c.close(); fs.rmSync(local, { recursive: true, force: true }); };
  return { c, dev, open, sess, queue, local, remote, cleanup };
}
function sha(file, alg = 'sha256') { return new Promise((res, rej) => { const h = crypto.createHash(alg); fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); }); }
let fails = 0;
function check(name, ok, detail = '') { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`); if (!ok) fails++; }
function done() { console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0); }
module.exports = { setup, sha, check, done, fs, path, crypto, os };

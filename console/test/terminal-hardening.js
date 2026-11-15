// Plain node regression tests (backpressure, malformed ctrl frames, ended message). Needs test env.
const assert = require('assert');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { TerminalSession } = require('../dist/terminal/session.js');
const S = 'https://localhost:4431';
const ok = (n) => console.log('PASS', n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return; await sleep(50); } throw new Error('timeout waiting for ' + what); }
(async () => {
  const p = await probeCert(S); const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh' && d.online); assert(dev);
  const s = new TerminalSession(c, dev.id, 1, { cols: 100, rows: 30 });
  let bytes = 0, ended = []; s.on('data', (b) => { bytes += b.length; }); s.on('ended', (x) => ended.push(x));
  await s.open();
  // malformed ctrl frames must not throw and status text is capped
  const t = s.tunnel;
  const st = []; s.on('status', (x) => st.push(x));
  for (const m of [null, 5, 'str', [], {}, { type: 'console' }, { type: 'console', msg: 12 }, { type: 'console', msg: 'x'.repeat(100000), msgid: 'bad' }]) t.emit('ctrl', m);
  assert(st.length === 3 && st[2].text.length <= 2000 && st[2].msgid === undefined); assert(s.active);
  ok('malformed ctrl frames ignored, status text capped');
  // backpressure: pause stops data, resume restarts it
  s.write('yes | head -c 40000000; echo DONE_FLOW\n');
  await until(() => bytes > 200000, 15000, 'flow start');
  s.pause(); await sleep(500); const b1 = bytes; await sleep(1500);
  assert(bytes - b1 < 2 * 1024 * 1024, 'data kept flowing while paused: ' + (bytes - b1));
  const b2 = bytes; await sleep(1500); assert(bytes - b2 < 100000, 'still flowing while paused');
  ok('pause() halts tunnel data (bounded in-flight)');
  s.resume(); const b3 = bytes; await until(() => bytes - b3 > 5e6, 20000, 'resume'); ok('resume() restarts data');
  await until(() => bytes > 39e6, 60000, 'all data'); ok('bulk output (40MB) completes');
  // ended carries the last agent status text (consent denied etc.)
  s.tunnel.emit('ctrl', { type: 'console', msg: 'Consent denied' }); s.tunnel.emit('ctrl', { type: 'close' });
  assert(ended.length === 1 && ended[0].reason === 'closed' && ended[0].message === 'Consent denied'); ok('ended message carries last status');
  c.close(); console.log('ALL PASS'); process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

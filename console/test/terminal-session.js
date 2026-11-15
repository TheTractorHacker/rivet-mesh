// Plain node test against dist/. Needs the test env (test-env.sh up + test-agent.sh).
const assert = require('assert');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { TerminalSession } = require('../dist/terminal/session.js');
const S = 'https://localhost:4431';
const results = [];
const ok = (n, d) => { results.push(['PASS', n]); console.log('PASS', n, d || ''); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(100); } throw new Error('timeout waiting for ' + what); }

(async () => {
  const p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.name === 'dev-mesh' && d.online);
  assert(dev, 'dev-mesh online');

  const s = new TerminalSession(c, dev.id, 1, { cols: 100, rows: 30 });
  let out = ''; const ended = [];
  s.on('data', (b) => { out += b.toString('utf8'); });
  s.on('ended', (x) => ended.push(x));
  await s.open(); ok('open protocol 1', 'active=' + s.active);

  s.write('echo MARK_$((20+22))_END\n');
  await until(() => /MARK_42_END/.test(out.replace(/echo [^\n]*/g, '')), 10000, 'command output');
  ok('run command, output received');

  s.write('stty size\n');
  await until(() => /[\r\n]30 100\r?\n/.test(out), 10000, 'initial size 30 100');
  ok('initial cols/rows option honored (30 100)');

  s.resize(132, 40); await sleep(500);
  s.write('stty size\n');
  await until(() => /[\r\n]40 132\r?\n/.test(out), 10000, 'resized 40 132');
  ok('resize via termsize ctrl message (40 132)');

  s.write('echo $$ > /tmp/term-test-pid; echo PIDWRITTEN\n');
  await until(() => /PIDWRITTEN\r?\n/.test(out.replace(/echo [^\n]*/g, '')), 10000, 'pid');
  s.close();
  await until(() => ended.length, 5000, 'ended event');
  assert.strictEqual(ended[0].reason, 'user'); assert(!s.active);
  ok('clean close emits ended(user)');
  const pid = require('fs').readFileSync('/tmp/term-test-pid', 'utf8').trim();
  await sleep(2000);
  let alive = true; try { process.kill(Number(pid), 0); } catch { alive = false; }
  assert(!alive, 'shell ' + pid + ' still alive after close');
  ok('agent shell process exited after close', 'pid ' + pid);

  // reconnect with the same object
  out = ''; ended.length = 0;
  await s.open(); s.write('echo AGAIN_$((1+1))\n');
  await until(() => /AGAIN_2\r?\n/.test(out), 10000, 'reconnect output');
  ok('reconnect after close (same session object)');
  // remote-side end: exit the shell
  s.write('exit\n');
  await until(() => ended.length, 10000, 'ended after exit');
  assert.strictEqual(ended[0].reason, 'closed'); ok('remote exit emits ended(closed)');
  s.write('x'); ok('write after end is a no-op');

  // double open guard
  await s.open(); let threw = false; try { await s.open(); } catch { threw = true; } assert(threw); s.close(); ok('double open rejected');
  try { new TerminalSession(c, dev.id, 2); assert.fail('x'); } catch (e) { assert(/Unsupported/.test(e.message)); ok('non-terminal protocol rejected'); }

  c.close(); try { require('fs').unlinkSync('/tmp/term-test-pid'); } catch {}
  console.log('ALL PASS', results.length); process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

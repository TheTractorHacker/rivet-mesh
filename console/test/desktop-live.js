// Live test against the throwaway server (4431) + Linux test agent on :99. Run: node test/desktop-live.js
// Needs ~/bgconsole/scripts/test-env.sh up and test-agent.sh. Writes tiles to $OUT (default /tmp/desktop-live).
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { DesktopSession } = require('../dist/desktop/session.js');
const { RemoteClipboard } = require('../dist/desktop/clipboard.js');
const OUT = process.env.OUT || '/tmp/desktop-live'; fs.mkdirSync(OUT, { recursive: true });
const S = 'https://localhost:4431';
let fails = 0;
const check = (name, ok, ev) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ev ? '  [' + ev + ']' : '')); if (!ok) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (em, ev, ms) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout ' + ev)), ms); em.once(ev, (v) => { clearTimeout(t); res(v); }); });

(async () => {
  const p = await probeCert(S);
  const c = new MeshClient(S, p.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.groupName === (process.env.DEVGROUP || 'DeskLab') && d.online);
  if (!dev) { console.log('FAIL no online dev-mesh'); process.exit(2); }

  // Pointer/key witness on the agent's display: xev on the root window.
  const xev = spawn('stdbuf', ['-oL', 'xev', '-root'], { env: { ...process.env, DISPLAY: process.env.XDISP || ':0' } });
  let xevOut = ''; xev.stdout.on('data', (d) => { xevOut += d; });

  const s = new DesktopSession(c, dev.id, { settings: { quality: 60 } });
  const tiles = []; let screen = null; const msgs = [];
  s.on('tile', (t) => tiles.push({ ...t, at: Date.now(), data: Buffer.from(t.data) }));
  s.on('screen', (v) => { screen = v; });
  s.on('message', (m) => msgs.push(m));
  const firstTile = once(s, 'tile', 20000);
  await s.start();
  check('tunnel opened (protocol 2)', s.state === 'connected');
  await firstTile;
  check('received screen size', !!screen && screen.w > 0 && screen.h > 0, screen && `${screen.w}x${screen.h}`);
  check('received first JPEG tile', tiles.length > 0 && tiles[0].mime === 'image/jpeg' && tiles[0].data[0] === 0xff, tiles[0] && `${tiles[0].data.length} bytes at ${tiles[0].x},${tiles[0].y}`);
  await sleep(3000);
  const n0 = tiles.length;
  // Ask for a full refresh to collect tiles that cover the screen.
  tiles.length = 0; s.refresh(); await sleep(2500);
  fs.writeFileSync(path.join(OUT, 'tiles.json'), JSON.stringify({ screen, tiles: tiles.map((t, i) => ({ i, x: t.x, y: t.y, mime: t.mime, len: t.data.length })) }));
  tiles.slice(0, 40).forEach((t, i) => fs.writeFileSync(path.join(OUT, `tile-${i}-${t.x}-${t.y}.jpg`), t.data));
  fs.writeFileSync(path.join(OUT, 'tiles-all.bin'), Buffer.concat(tiles.map((t) => { const h = Buffer.alloc(8); h.writeUInt16BE(t.x, 0); h.writeUInt16BE(t.y, 2); h.writeUInt32BE(t.data.length, 4); return Buffer.concat([h, t.data]); })));
  check('refresh produced tiles', tiles.length > 0, tiles.length + ' tiles after refresh');

  // Mouse: move to distinct points, check xev saw them.
  xevOut = '';
  for (const [x, y] of [[100, 120], [400, 300], [640, 200]]) { s.mouse('move', x, y); await sleep(250); }
  await sleep(500);
  const seen = [...xevOut.matchAll(/root:\((\d+),(\d+)\)/g)].map((m) => `${m[1]},${m[2]}`);
  check('mouse move reached agent display (xev root motion)', seen.includes('100,120') && seen.includes('400,300') && seen.includes('640,200'), seen.slice(-6).join(' '));
  xevOut = ''; s.mouse('down', 300, 300, 'left'); await sleep(150); s.mouse('up', 300, 300, 'left'); await sleep(600);
  check('mouse button down/up reached agent', /ButtonPress[\s\S]*ButtonRelease/.test(xevOut), (xevOut.match(/ButtonPress|ButtonRelease/g) || []).join(','));
  xevOut = ''; s.mouse('wheel', 300, 300, 'none', 120); await sleep(600);
  check('mouse wheel reached agent (button 4/5)', /button [45],/.test(xevOut), (xevOut.match(/button \d/g) || []).join(','));

  // Keyboard (xev -root may not get focus events; informational unless seen)
  xevOut = ''; s.key({ code: 'KeyA', key: 'a', down: true }); s.key({ code: 'KeyA', key: 'a', down: false }); await sleep(700);
  const kseen = /KeyPress/.test(xevOut);
  console.log((kseen ? 'PASS' : 'INFO') + ' keyboard event seen on root by xev: ' + kseen);

  // Displays / fps
  console.log('INFO displays', JSON.stringify(s.displays), 'selected', s.selectedDisplay, 'geometry', JSON.stringify(s.geometry));

  // Clipboard round trip
  const clip = new RemoteClipboard(c, dev.id, 8000);
  const text = 'bgconsole clip test ' + Date.now() + ' é中';
  const sr = await clip.set(text);
  check('setclip acknowledged by agent', sr.ok, sr.error);
  const gr = await clip.get();
  if (gr.ok) check('getclip returns what was set', gr.text === text, JSON.stringify(gr.text));
  else console.log('SKIP getclip readback: agent returned nothing (Linux test agent has no clipboard reader/xclip; the failure path surfaced as: ' + gr.error + ')');
  const big = await clip.set('x'.repeat(300000));
  check('oversize clipboard rejected locally', !big.ok && /limit/.test(big.error));
  // Timeout path: a nonexistent node never answers.
  const t0 = Date.now(); const dead = await new RemoteClipboard(c, 'node//nonexistent', 1500).get();
  check('getclip failure surfaces via timeout (not a hang)', !dead.ok && Date.now() - t0 < 4000, dead.error);

  // fps: let the screen change by moving the mouse over a window-less root (little change); use refresh loop to measure delivery
  tiles.length = 0; const t1 = Date.now();
  while (Date.now() - t1 < 5000) { s.refresh(); await sleep(100); }
  const el = (Date.now() - t1) / 1000;
  const frameBursts = new Set(tiles.map((t) => Math.floor(t.at / 50))).size;
  console.log(`INFO throughput under forced refresh: ${tiles.length} tiles / ${el.toFixed(1)}s = ${(tiles.length / el).toFixed(1)} tiles/s, ${(frameBursts / el).toFixed(1)} 50ms-bursts/s, ${(tiles.reduce((a, t) => a + t.data.length, 0) / el / 1024).toFixed(0)} KB/s`);
  check('tiles keep flowing', tiles.length > 0);

  // View-only: input must not be sent
  s.setViewOnly(true); xevOut = ''; const sent = s.mouse('move', 10, 10); await sleep(400);
  check('view-only blocks input', sent === false && !/root:\(10,10\)/.test(xevOut));

  s.close(); await sleep(300);
  check('session closes', s.state === 'closed');
  xev.kill(); c.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('FAIL exception', e.message); process.exit(1); });

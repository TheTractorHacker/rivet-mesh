// Desktop stream benchmark against the live test agent (display :0 is what the KVM agent captures; the Electron window shows on :99).
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/perf-desktop.js --no-sandbox --disable-gpu
//   env: SYNTH=<tiles/s> (feed synthetic 64x64 JPEG tiles through the real decoder->IPC->renderer path; the Linux agent only emits a few large dirty rects),
//        BURST=16 (ms between synthetic feed bursts), QUIET=1 (no harness timers: idle CPU), DUR=20 (measure seconds), MOTION=heavy|light|none, RUNS=1, GROW=1 (also report memory growth), QUALITY=60
// Needs: test-env.sh up, desktop-agent.sh (agent in group DeskLab on :0). Motion = xmessage windows popping up on :0.
// Prints: tiles/s, KB/s, CPU% of main / renderer / gpu, per-tile main-process cost (listener incl. buffer copy + IPC send), decoder cost,
// renderer decode+draw cost, tile-arrival->frame latency, main->renderer transit, queue depth, IPC messages/s, memory growth.
const { app, ipcMain, session, nativeImage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const { MeshClient, probeCert } = require('../dist/mesh.js');
const { registerDesktop } = require('../dist/desktop/index.js');
const P = require('./perf-common');
const DUR = +process.env.DUR || 20, MOTION = process.env.MOTION || 'heavy', RUNS = +process.env.RUNS || 1, QUALITY = +process.env.QUALITY || 60, BURST = +process.env.BURST || 16; // BURST: ms between synthetic feed bursts (a socket read delivers several tiles at once)
const pct = (a, q) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

/** Synthetic load: KVM tile packets (cmd 3) fed into the session's decoder exactly as the tunnel would, honouring TileFlow pauses (= TCP backpressure to the agent). */
function synth(rate, w, W, H) {
  const jpegs = [];
  for (let v = 0; v < 8; v++) { // 64x64 with noise so the JPEGs are a realistic 2-6 KB
    const px = Buffer.alloc(64 * 64 * 4); for (let i = 0; i < px.length; i += 4) { const n = (Math.random() * 60) | 0; px[i] = (i * 3 + v * 20 + n) & 255; px[i + 1] = (i + v * 40 + n) & 255; px[i + 2] = (i >> 3) + n & 255; px[i + 3] = 255; }
    jpegs.push(nativeImage.createFromBitmap(px, { width: 64, height: 64 }).toJPEG(60));
  }
  const st = { fed: 0, skipped: 0, stop: false, avgBytes: jpegs.reduce((s, j) => s + j.length, 0) / jpegs.length };
  const cols = Math.floor(W / 64), rows = Math.floor(H / 64);
  (async () => {
    const t0 = Date.now(); let due0 = 0;
    while (!st.stop) {
      const due = Math.floor(((Date.now() - t0) / 1000) * rate); const sess = w.session;
      while (due0 < due && sess) {
        due0++;
        if (sess.flow.paused) { st.skipped++; continue; } // the agent cannot send while the transport is paused
        const j = jpegs[due0 & 7], i = due0 % (cols * rows), b = Buffer.alloc(8 + j.length);
        b.writeUInt16BE(3, 0); b.writeUInt16BE(8 + j.length, 2); b.writeUInt16BE((i % cols) * 64, 4); b.writeUInt16BE(Math.floor(i / cols) * 64, 6); j.copy(b, 8);
        sess.decoder.feed(b); st.fed++;
      }
      await P.sleep(BURST);
    }
  })();
  return st;
}
function motion(kind) {
  if (kind === 'none') return () => {};
  let stop = false; const live = new Set();
  (async () => {
    let i = 0;
    while (!stop) {
      i++;
      // heavy: big windows covering much of the screen (video-like); light: small window moving around
      const g = kind === 'heavy' ? `${800 + (i % 3) * 100}x${500 + (i % 4) * 60}+${(i * 37) % 300}+${(i * 23) % 200}` : `220x90+${(i * 53) % 900}+${(i * 31) % 600}`;
      const p = spawn('xmessage', ['-geometry', g, '-center', `frame ${i}`], { env: { ...process.env, DISPLAY: ':0' }, stdio: 'ignore' }); live.add(p);
      p.on('exit', () => live.delete(p));
      await P.sleep(kind === 'heavy' ? 90 : 160);
      p.kill(); await P.sleep(kind === 'heavy' ? 30 : 40);
    }
  })();
  return () => { stop = true; for (const p of live) p.kill(); };
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  const S = 'https://localhost:4431', pr = await probeCert(S);
  const c = new MeshClient(S, pr.hash); await c.connect('testadmin', 'Test-Pass-123!');
  const dev = (await c.getDevices()).find((d) => d.groupName === (process.env.DEVGROUP || 'DeskLab') && d.online);
  if (!dev) { console.log('FAIL no online DeskLab device'); app.exit(2); return; }
  const desk = registerDesktop(ipcMain, { getClient: () => c });
  const r = desk.open(dev.id, 'PERF'); if (!r.ok) { console.log('FAIL open', r.error); app.exit(2); return; }
  const w = { window: desk.windows()[0].window, get session() { return desk.windows()[0] && desk.windows()[0].session; } }, wc = w.window.webContents;
  // --- main-side instrumentation (test only, wraps instances; nothing is added to the production path) ---
  const M = { tileMsgs: 0, ipc: 0, ipcMs: 0, tileIpc: 0, listenerMs: 0, feedMs: 0, feeds: 0, tilesIn: 0 };
  const origSend = wc.send.bind(wc);
  wc.send = (ch, ev, ...rest) => { const t = process.hrtime.bigint(); if (ev && ev.t === 'tiles') { ev.ts = Date.now(); M.tileIpc += ev.n; M.tileMsgs++; } const rv = origSend(ch, ev, ...rest); M.ipc++; M.ipcMs += Number(process.hrtime.bigint() - t) / 1e6; return rv; };
  const attach = () => {
    const s = w.session; if (!s || s.__wrapped) return !!(s && s.__wrapped); s.__wrapped = true;
    const oe = s.emit.bind(s);
    s.emit = (ev, ...a) => { if (ev !== 'tile') return oe(ev, ...a); const t = process.hrtime.bigint(); const rv = oe(ev, ...a); M.listenerMs += Number(process.hrtime.bigint() - t) / 1e6; M.tilesIn++; return rv; };
    const of = s.decoder.feed.bind(s.decoder);
    s.decoder.feed = (b) => { const t = process.hrtime.bigint(); try { return of(b); } finally { M.feedMs += Number(process.hrtime.bigint() - t) / 1e6; M.feeds++; } };
    return true;
  };
  for (let i = 0; i < 100 && !(w.session && w.session.state === 'connected' && w.session.width); i++) await P.sleep(200);
  attach();
  if (!w.session || !w.session.width) { console.log('FAIL no screen', w.session && w.session.state, w.session && w.session.tiles); app.exit(2); return; }
  w.session.applySettings({ quality: QUALITY }); w.session.refresh();
  const SY = +process.env.SYNTH || 0; const sy = SY ? synth(SY, w, w.session.width, w.session.height) : null;
  const stopMotion = sy ? () => { sy.stop = true; } : motion(MOTION);
  await P.sleep(4000); // warm-up
  const out = [];
  for (let run = 0; run < RUNS; run++) {
    await wc.executeJavaScript('(()=>{const p=window.__perf;p.detail=true;for(const k of Object.keys(p))if(k!=="detail")p[k]=Array.isArray(p[k])?[]:0;})()');
    for (const k of Object.keys(M)) M[k] = 0;
    const s0 = P.snap(process.pid), t0 = Date.now(), tiles0 = w.session.tiles, bytes0 = w.session.bytes;
    const rss0 = s0, samples = [];
    const mem0 = process.memoryUsage().heapUsed;
    const hv0 = await wc.executeJavaScript('performance.memory.usedJSHeapSize');
    // depth sampler: renderer pending tiles + main in-flight (flow) every 250 ms
    const depth = [], mainDepth = [];
    const QUIET = !!process.env.QUIET; // no sampling timers inside the app: for measuring idle CPU without the harness's own cost
    const timer = QUIET ? 0 : setInterval(async () => { mainDepth.push(w.session.flow.inflight); try { depth.push(await wc.executeJavaScript('window.__perf.pending')); } catch {} }, 250);
    const loopLag = []; let last = Date.now(); const lag = QUIET ? 0 : setInterval(() => { const n = Date.now(); loopLag.push(n - last - 20); last = n; }, 20);
    while (Date.now() - t0 < DUR * 1000) { await P.sleep(QUIET ? 500 : 1000); if (!QUIET) samples.push(P.snap(process.pid)); }
    clearInterval(timer); clearInterval(lag);
    const el = (Date.now() - t0) / 1000, s1 = P.snap(process.pid);
    const cpu = P.cpuPct(s0, s1, el * 1000);
    const rp = await wc.executeJavaScript('(()=>{const p=window.__perf;return {tiles:p.tiles,bytes:p.bytes,drawn:p.drawn,stale:p.stale,maxPending:p.maxPending,decodeMs:p.decodeMs,drawMs:p.drawMs,frames:p.frames,latMax:p.latMax,lat:p.lat,transit:p.transit,heap:performance.memory.usedJSHeapSize}})()');
    const tiles = w.session.tiles - tiles0, bytes = w.session.bytes - bytes0;
    const res = {
      tilesPerSec: tiles / el, kbPerSec: bytes / 1024 / el, avgTileKB: tiles ? bytes / tiles / 1024 : 0,
      cpuMain: cpu.browser || 0, cpuRenderer: cpu.renderer || 0, cpuGpu: cpu['gpu-process'] || 0, cpuOther: Object.entries(cpu).filter(([k]) => !['browser', 'renderer', 'gpu-process'].includes(k)).reduce((s, [, v]) => s + v, 0),
      mainPerTileUs: M.tilesIn ? (M.listenerMs / M.tilesIn) * 1000 : 0, mainSendPerTileUs: M.tileIpc ? (M.ipcMs / M.tileIpc) * 1000 : 0, tilesPerIpcMsg: M.tileMsgs ? M.tileIpc / M.tileMsgs : 0, decoderPerFeedUs: M.feeds ? (M.feedMs / M.feeds) * 1000 : 0, feedsPerTile: M.tilesIn ? M.feeds / M.tilesIn : 0,
      ipcMsgsPerSec: M.ipc / el, rendererDecodeMsPerTile: rp.tiles ? rp.decodeMs / rp.tiles : 0, rendererDrawUsPerTile: rp.drawn ? (rp.drawMs / rp.drawn) * 1000 : 0,
      drawnPerSec: rp.drawn / el, staleTiles: rp.stale, framesPerSec: rp.frames / el,
      latP50: pct(rp.lat, 0.5), latP95: pct(rp.lat, 0.95), latMax: rp.latMax, transitP50: pct(rp.transit, 0.5), transitP95: pct(rp.transit, 0.95),
      maxPending: rp.maxPending, depthP95: pct(depth, 0.95), mainInflightP95: pct(mainDepth, 0.95), mainInflightMax: Math.max(0, ...mainDepth),
      loopLagP95: pct(loopLag, 0.95), loopLagMax: Math.max(0, ...loopLag),
      rssMainMB: s1.browser.rssKB / 1024, rssRendererMB: (s1.renderer || {}).rssKB / 1024, rssTotalMB: Object.values(s1).reduce((s, x) => s + x.rssKB, 0) / 1024,
      rendererHeapGrowthMB: (rp.heap - hv0) / 1048576, mainHeapGrowthMB: (process.memoryUsage().heapUsed - mem0) / 1048576,
      rssGrowthMB: (Object.values(s1).reduce((s, x) => s + x.rssKB, 0) - Object.values(s0).reduce((s, x) => s + x.rssKB, 0)) / 1024,
    };
    out.push(res);
  }
  stopMotion();
  console.log(`${SY ? 'synthetic ' + SY + ' tiles/s (avg ' + (sy.avgBytes / 1024).toFixed(1) + ' KB, skipped by backpressure ' + sy.skipped + ')' : 'real agent'} motion=${MOTION} quality=${QUALITY} duration=${DUR}s runs=${RUNS} screen=${w.session.width}x${w.session.height}`);
  if (process.env.PERF_JSON) console.log('JSON ' + JSON.stringify(out));
  for (const k of Object.keys(out[0])) console.log(k.padEnd(26), RUNS > 1 ? P.fmt(out.map((o) => o[k])) : out[0][k].toFixed(2));
  const o = out[0];
  P.assert('stream delivers tiles under motion', MOTION === 'none' || SY || o.tilesPerSec > 3, o.tilesPerSec.toFixed(1) + ' tiles/s');
  P.assert('renderer queue stays bounded (<= flow cap + 8)', o.maxPending <= 56, 'maxPending=' + o.maxPending);
  P.assert('main event-loop lag p95 < 100 ms', o.loopLagP95 < 100, o.loopLagP95 + ' ms');
  P.assert('tile arrival -> frame p95 < 1500 ms', MOTION === 'none' || o.latP95 < 1500, o.latP95.toFixed(0) + ' ms');
  c.close(); P.done((n) => app.exit(n));
}).catch((e) => { console.log('FAIL exception', e); app.exit(1); });

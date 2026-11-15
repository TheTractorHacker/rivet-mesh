// Idle cost of the real app: no session (status window only), CPU by Chromium process type over a quiet window.
//   env -u ELECTRON_RUN_AS_NODE node test/perf-idle.js [seconds=20] [runs=3]        (needs Xvfb :99; the console must be built)
const fs = require('fs'), os = require('os'), path = require('path');
const P = require('./perf-common');
const SEC = +process.argv[2] || 20, RUNS = +process.argv[3] || 3;
(async () => {
  const res = [];
  for (let i = 0; i < RUNS; i++) {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'bgc-idle-'));
    const a = await P.launchApp({ userData: ud, until: (l) => /startup: page loaded/.test(l) });
    await P.sleep(4000); // let startup settle
    const s0 = P.snap(a.child.pid), t0 = Date.now();
    await P.sleep(SEC * 1000);
    const el = Date.now() - t0, s1 = P.snap(a.child.pid), cpu = P.cpuPct(s0, s1, el);
    res.push({ main: cpu.browser || 0, renderer: cpu.renderer || 0, gpu: cpu['gpu-process'] || 0, other: Object.entries(cpu).filter(([k]) => !['browser', 'renderer', 'gpu-process'].includes(k)).reduce((s, [, v]) => s + v, 0), rssMB: Object.values(s1).reduce((s, x) => s + x.rssKB, 0) / 1024 });
    await a.stop(); fs.rmSync(ud, { recursive: true, force: true }); await P.sleep(500);
  }
  for (const k of Object.keys(res[0])) console.log(k.padEnd(20), P.fmt(res.map((r) => r[k])));
  P.assert('idle main-process CPU < 3% of a core', P.median(res.map((r) => r.main)) < 3, P.median(res.map((r) => r.main)).toFixed(2) + '%');
  P.assert('idle renderer CPU < 3% of a core', P.median(res.map((r) => r.renderer)) < 3, P.median(res.map((r) => r.renderer)).toFixed(2) + '%');
  P.done();
})();

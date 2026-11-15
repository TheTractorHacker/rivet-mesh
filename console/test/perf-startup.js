// Startup benchmark: process start -> app ready -> first paint -> page loaded, medians of N launches with a warm profile.
//   env -u ELECTRON_RUN_AS_NODE node test/perf-startup.js [N]      (needs Xvfb :99; the console must be built: npx tsc -p .)
// Uses the marks the app writes itself (`startup: ... +N ms` in console.log, ms since the OS created the process).
// --disable-gpu is a test-only flag here (Xvfb has no GPU); absolute numbers on Windows will differ, the comparison is what matters.
const fs = require('fs'), os = require('os'), path = require('path');
const P = require('./perf-common');
const N = +process.argv[2] || 7;
(async () => {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'bgc-perf-'));
  const runs = [];
  for (let i = 0; i < N + 1; i++) {
    const a = await P.launchApp({ userData: ud, until: (l) => /startup: page loaded/.test(l) });
    await P.sleep(300);
    const m = P.marks(a.readLog()); m['require() of all modules (duration)'] = +(/requires took (\d+) ms/.exec(a.readLog()) || [0, NaN])[1]; const snap = P.snap(a.child.pid);
    await a.stop(); await P.sleep(500);
    fs.rmSync(path.join(ud, 'logs'), { recursive: true, force: true });
    if (i === 0) continue; // first launch creates the Chromium profile (cold caches): not representative
    runs.push({ ...m, rssMB: Object.values(snap).reduce((s, x) => s + x.rssKB, 0) / 1024 });
  }
  fs.rmSync(ud, { recursive: true, force: true });
  const keys = Object.keys(runs[0]).filter((k) => k !== 'rssMB');
  for (const k of keys) console.log(`${k.padEnd(28)} ${P.fmt(runs.map((r) => r[k]), ' ms')}`);
  console.log(`${'total RSS after load'.padEnd(28)} ${P.fmt(runs.map((r) => r.rssMB), ' MB')}`);
  const paint = P.median(runs.map((r) => r['first paint (ready-to-show)']));
  P.assert('first paint within 6 s (generous; catches blocking regressions)', paint < 6000, paint + ' ms');
  P.done();
})();

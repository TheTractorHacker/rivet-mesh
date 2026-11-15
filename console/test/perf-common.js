// Shared helpers for the test/perf-*.js benchmarks: process-tree sampling from /proc (Linux), statistics, app launching.
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const CLK = 100; // USER_HZ on Linux
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const stats = (a) => ({ n: a.length, median: median(a), min: Math.min(...a), max: Math.max(...a) });
const fmt = (a, unit = '') => { const s = stats(a); return `median ${s.median.toFixed(1)}${unit} (min ${s.min.toFixed(1)}, max ${s.max.toFixed(1)}, n=${s.n})`; };

/** All descendant pids of `root` (including it). */
function tree(root) {
  const kids = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try { const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); const pp = +st.slice(st.lastIndexOf(')') + 2).split(' ')[1]; (kids.get(pp) || kids.set(pp, []).get(pp)).push(+d); } catch { /* gone */ }
  }
  const out = [], q = [root];
  while (q.length) { const p = q.pop(); out.push(p); for (const k of kids.get(p) || []) q.push(k); }
  return out;
}
/** cpu ticks (utime+stime) and rss kB for one pid, plus a short name; null if gone. */
function proc(pid) {
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); // Chromium rewrites argv with spaces, so match on the whole string
    const type = (/--type=([a-z-]+)/.exec(cmd) || [0, 'browser'])[1];
    const rss = +/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1];
    return { pid, ticks: +f[11] + +f[12], rssKB: rss, type, threads: +f[17] };
  } catch { return null; }
}
/** Snapshot of the whole tree grouped by Chromium process type. */
function snap(root) {
  const by = {};
  for (const pid of tree(root)) { const p = proc(pid); if (!p) continue; const b = by[p.type] || (by[p.type] = { ticks: 0, rssKB: 0, n: 0 }); b.ticks += p.ticks; b.rssKB += p.rssKB; b.n++; }
  return by;
}
/** CPU percent (of one core) per process type between two snapshots taken `ms` apart. */
function cpuPct(a, b, ms) { const o = {}; for (const k of Object.keys(b)) o[k] = (((b[k].ticks - ((a[k] || {}).ticks || 0)) / CLK) / (ms / 1000)) * 100; return o; }

/** Launch the real app (dist/main.js) with a throwaway profile; resolves once `until(logText)` is true. */
async function launchApp({ userData, env = {}, args = [], until = () => true, timeout = 30000, display = ':99' }) {
  const root = path.join(__dirname, '..');
  const e = { ...process.env, DISPLAY: display, ...env }; delete e.ELECTRON_RUN_AS_NODE;
  const child = spawn(path.join(root, 'node_modules/.bin/electron'), ['.', '--no-sandbox', '--disable-gpu', `--user-data-dir=${userData}`, ...args], { cwd: root, env: e, stdio: 'ignore' });
  const logf = path.join(userData, 'logs', 'console.log');
  const readLog = () => { try { return fs.readFileSync(logf, 'utf8'); } catch { return ''; } };
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (until(readLog())) break; await sleep(50); }
  return { child, readLog, stop: async () => { try { child.kill('SIGTERM'); } catch {} for (let i = 0; i < 40 && child.exitCode === null && child.signalCode === null; i++) await sleep(100); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } };
}
const marks = (log) => { const o = {}; for (const m of log.matchAll(/startup: (.+?) \+(\d+) ms/g)) if (!(m[1] in o)) o[m[1]] = +m[2]; return o; };
/** Exit non-zero (and say why) when `ok` is false. Thresholds are deliberately generous: they catch regressions, not noise. */
let failed = 0; const assert = (name, ok, ev) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ev ? '  [' + ev + ']' : '')); if (!ok) failed++; };
const done = (exit = process.exit) => { console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED'); exit(failed ? 1 : 0); };
module.exports = { sleep, median, stats, fmt, tree, proc, snap, cpuPct, launchApp, marks, assert, done, CLK };

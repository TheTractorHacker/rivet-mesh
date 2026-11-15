// Cost of one log line: appendFileSync (open+write+close per line, what log.ts did) vs a persistent descriptor + writeSync (what it does now).
//   node test/perf-log.js          (plain node, no Electron; temp dir)
// On Windows the open/close pair is what real-time antivirus and indexers hook, so removing it matters more there than these Linux numbers show.
const fs = require('fs'), os = require('os'), path = require('path');
const P = require('./perf-common');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgc-log-')), f1 = path.join(dir, 'a.log'), f2 = path.join(dir, 'b.log');
const N = 20000, line = `${new Date().toISOString()} window created: Console\n`;
const t = (fn) => { const o = []; for (let r = 0; r < 7; r++) { const s = process.hrtime.bigint(); for (let i = 0; i < N; i++) fn(); o.push(Number(process.hrtime.bigint() - s) / 1e3 / N); } return o; };
const a = t(() => fs.appendFileSync(f1, line));
const fd = fs.openSync(f2, 'a'); const b = t(() => fs.writeSync(fd, line)); fs.closeSync(fd);
console.log('appendFileSync       ', P.fmt(a, ' us/line')); console.log('open once + writeSync', P.fmt(b, ' us/line'));
console.log('speedup (median)     ', (P.median(a) / P.median(b)).toFixed(1) + 'x');
P.assert('persistent-fd logging is not slower than appendFileSync', P.median(b) <= P.median(a) * 1.1, '');
fs.rmSync(dir, { recursive: true, force: true }); P.done();

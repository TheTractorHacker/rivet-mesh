// Unit test for src/log.ts (plain node, 'electron' stubbed): lines are on disk immediately, rotation happens at runtime, recovery after the file vanishes.
const Module = require('module'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgc-logu-'));
const orig = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? { app: { getPath: () => dir, getVersion: () => '0', isPackaged: false }, BrowserWindow: class {}, shell: {} } : orig.call(this, r, ...a); };
const { log } = require('../dist/log.js');
const f = path.join(dir, 'logs', 'console.log');
log('first'); assert.match(fs.readFileSync(f, 'utf8'), /first\n$/); console.log('PASS line is on disk immediately (no in-process buffering)');
const big = 'x'.repeat(1000); for (let i = 0; i < 2300; i++) log(big);
assert.ok(fs.existsSync(f + '.1'), 'rotated'); assert.ok(fs.statSync(f).size < 1024 * 1024, 'new file small'); console.log('PASS rotates at runtime when over 2 MB');
fs.rmSync(f); for (let i = 0; i < 70; i++) log('after delete'); assert.ok(fs.existsSync(f) && /after delete/.test(fs.readFileSync(f, 'utf8'))); console.log('PASS recovers when the log file is deleted');
fs.rmSync(path.join(dir, 'logs'), { recursive: true }); for (let i = 0; i < 140; i++) log('dir gone'); assert.ok(fs.existsSync(f)); console.log('PASS recovers when the log directory is deleted');
fs.rmSync(dir, { recursive: true, force: true });

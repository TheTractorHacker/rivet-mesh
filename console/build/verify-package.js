// Usage: node build/verify-package.js <win-unpacked dir> <update-feed: present|absent>
// Asserts dist/ and renderer/ are inside app.asar, resources/app-update.yml presence/absence, that NO development/test hook is in the
// package (file and strings), and the Electron fuse state of the packaged exe.
const fs = require('fs');
const path = require('path');
const asar = require('@electron/asar');
const [dir, feed] = process.argv.slice(2);
if (!dir || !['present', 'absent'].includes(feed)) { console.error('usage: verify-package.js <dir> present|absent'); process.exit(2); }
const res = path.join(dir, 'resources');
const files = asar.listPackage(path.join(res, 'app.asar')).map(f => f.replace(/\\/g, '/'));
let bad = 0;
const need = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) bad++; };
need(files.includes('/dist/main.js'), 'app.asar contains dist/main.js');
need(files.some(f => f.startsWith('/dist/') && f.endsWith('.js') && f !== '/dist/main.js'), 'app.asar contains other dist/ files');
need(files.some(f => f.startsWith('/renderer/') && f.endsWith('.html')), 'app.asar contains renderer/*.html');
need(files.includes('/package.json'), 'app.asar contains package.json');
need(!files.some(f => f.endsWith('.map')), 'no source maps in app.asar');
// ---- test hooks must be physically absent (not merely runtime-gated) -----------------------------------------------------------
need(!files.some(f => /devhooks/.test(f)), 'app.asar has no dist/launch/devhooks.* (development/test hook module)');
const asarBytes = fs.readFileSync(path.join(res, 'app.asar')).toString('latin1');
for (const name of ['RIVET_CONSOLE_TEST_ANSWER', 'RIVET_CONSOLE_TEST_PROMPT_LOG', 'RIVET_CONSOLE_DEV', 'RIVET_CONSOLE_DIRECT', 'RIVET_CONSOLE_TEST_LINK_RATE', 'RIVET_CONSOLE_']) {
  need(!asarBytes.includes(name), `app.asar does not contain the string ${name}`);
}
// ---- fuses: read back from the packaged exe ------------------------------------------------------------------------------------
const FUSES = ['RunAsNode', 'EnableCookieEncryption', 'EnableNodeOptionsEnvironmentVariable', 'EnableNodeCliInspectArguments', 'EnableEmbeddedAsarIntegrityValidation', 'OnlyLoadAppFromAsar', 'LoadBrowserProcessSpecificV8Snapshot', 'GrantFileProtocolExtraPrivileges'];
const WANT = { RunAsNode: '0', EnableNodeOptionsEnvironmentVariable: '0', EnableNodeCliInspectArguments: '0', EnableEmbeddedAsarIntegrityValidation: '1', OnlyLoadAppFromAsar: '1' };
const exe = fs.readdirSync(dir).filter(f => /\.exe$/i.test(f) && !/^(uninstall|elevate)/i.test(f)).map(f => path.join(dir, f));
need(exe.length > 0, 'an application exe is present');
for (const e of exe.slice(0, 1)) {
  const b = fs.readFileSync(e); const sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
  const at = b.indexOf(sentinel);
  need(at >= 0, 'fuse sentinel found in ' + path.basename(e));
  if (at >= 0) {
    const len = b[at + sentinel.length + 1]; const wire = b.slice(at + sentinel.length + 2, at + sentinel.length + 2 + len).toString('latin1');
    for (const [name, want] of Object.entries(WANT)) { const i = FUSES.indexOf(name); need(wire[i] === want, `fuse ${name} = ${want === '1' ? 'on' : 'off'} (found ${wire[i]})`); }
  }
}
const has = fs.existsSync(path.join(res, 'app-update.yml'));
need(feed === 'present' ? has : !has, `resources/app-update.yml ${feed} (found: ${has})`);
process.exit(bad ? 1 : 0);

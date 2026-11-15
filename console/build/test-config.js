// Regression tests for build/electron-builder.config.js guards. Run: node build/test-config.js
const { spawnSync } = require('child_process');
const path = require('path');
const cfg = path.join(__dirname, 'electron-builder.config.js');
function run(env) {
  const clean = { PATH: process.env.PATH };
  const r = spawnSync(process.execPath, ['-e', `const c=require(${JSON.stringify(cfg)});console.log(JSON.stringify({publish:c.publish||null,pub:(c.win.signtoolOptions||{}).publisherName||null}))`],
    { env: { ...clean, ...env }, encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}
let fails = 0;
const t = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) fails++; };
t('unsigned, no feed: builds', run({}).ok);
t('unsigned + update url: fails', !run({ RIVET_UPDATE_URL: 'https://u.example/' }).ok);
t('signed without publisher: fails', !run({ CSC_LINK: 'x.pfx' }).ok);
t('signed + update url, no publisher: fails', !run({ CSC_LINK: 'x.pfx', RIVET_UPDATE_URL: 'https://u.example/' }).ok);
t('http update url: fails', !run({ CSC_LINK: 'x.pfx', WIN_PUBLISHER_NAME: 'P', RIVET_UPDATE_URL: 'http://u/' }).ok);
const good = run({ CSC_LINK: 'x.pfx', WIN_PUBLISHER_NAME: 'Rivet', RIVET_UPDATE_URL: ' https://u.example/ ' });
t('signed + publisher + https feed: builds with feed and publisher', good.ok && good.out.includes('"url":"https://u.example/"') && good.out.includes('"Rivet"'));
t('signed + publisher, no feed: builds, no publish', (() => { const r = run({ CSC_LINK: 'x', WIN_PUBLISHER_NAME: 'Rivet' }); return r.ok && r.out.includes('"publish":null'); })());
// Hardening: fuses and the test-hook exclusion are part of the config.
{ const c = require(cfg); const f = c.electronFuses || {};
  t('fuse RunAsNode off', f.runAsNode === false);
  t('fuse EnableNodeOptionsEnvironmentVariable off', f.enableNodeOptionsEnvironmentVariable === false);
  t('fuse EnableNodeCliInspectArguments off', f.enableNodeCliInspectArguments === false);
  t('fuse EnableEmbeddedAsarIntegrityValidation on', f.enableEmbeddedAsarIntegrityValidation === true);
  t('fuse OnlyLoadAppFromAsar on', f.onlyLoadAppFromAsar === true);
  t('files excludes the dev/test hook module', c.files.includes('!dist/launch/devhooks.js') && c.asar === true); }
process.exit(fails ? 1 : 0);

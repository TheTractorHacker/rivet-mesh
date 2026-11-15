// electron-builder configuration. Single source of branding: build/branding.json.
// Used via: electron-builder --config build/electron-builder.config.js
// Environment inputs (all optional, never stored in the repo):
//   RIVET_UPDATE_URL     generic update feed base URL (https only). Unset => no feed, auto-update OFF.
//   WIN_PUBLISHER_NAME   certificate subject CN; enables updater signature publisher check when signing.
//   WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD are mapped to CSC_LINK / CSC_KEY_PASSWORD by the workflow.
const fs = require('fs');
const path = require('path');
const b = JSON.parse(fs.readFileSync(path.join(__dirname, 'branding.json'), 'utf8'));

// Guard: the scheme must match the PROTOCOL constant in src/main.ts.
const m = /const PROTOCOL = '([^']+)'/.exec(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8'));
if (!m || m[1] !== b.protocolScheme) {
  throw new Error(`branding.json protocolScheme (${b.protocolScheme}) does not match PROTOCOL in src/main.ts (${m && m[1]})`);
}

const updateUrl = (process.env.RIVET_UPDATE_URL || '').trim();
if (updateUrl && !/^https:\/\//i.test(updateUrl)) throw new Error('RIVET_UPDATE_URL must be an https:// URL');
const publisher = (process.env.WIN_PUBLISHER_NAME || '').trim();
const signing = !!((process.env.CSC_LINK || '').trim() || (process.env.CSC_NAME || '').trim());
// Fail closed: the updater's only trust anchor is the signer's publisher name (plus TLS).
if (signing && !publisher) {
  throw new Error('Signed build requires WIN_PUBLISHER_NAME (certificate subject CN); without it the updater would accept any validly signed update');
}
if (updateUrl && !signing) throw new Error('RIVET_UPDATE_URL is set but the build is not signed (CSC_LINK/CSC_NAME missing): the updater could never verify updates');
if (updateUrl && !publisher) throw new Error('RIVET_UPDATE_URL is set but WIN_PUBLISHER_NAME is empty: refusing to build an updater that trusts any signer');

module.exports = {
  appId: b.appId,
  productName: b.productName,
  copyright: b.copyright,
  artifactName: 'Rivet-Console-Setup-${version}-${arch}.${ext}',   // no spaces: GitHub rewrites them to dots, which would break download links
  directories: { output: 'release', buildResources: 'build' },
  // dist/launch/devhooks.js holds every development/test-only hook (test dialog answers, dev flags). It must not be in the package:
  // build/verify-package.js fails the build if it, or any hook name, is found in app.asar.
  files: ['dist/**/*', 'renderer/**/*', 'package.json', '!**/*.map', '!dist/launch/devhooks.js', '!dist/launch/devhooks.d.ts'],
  asar: true,
  // Electron fuses, flipped at package time. verify-package.js reads them back from the packaged exe.
  // NOTE: this raises the bar for a casual tamper only. The install directory is per-user and user-writable, so a technician can replace
  // the whole app; direct-mode enforcement is not tamper-proof. Real enforcement is Mesh-side (accounts without a usable password).
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
  },
  electronLanguages: ['en-US'],
  protocols: [{ name: b.protocolName, schemes: [b.protocolScheme] }],
  win: {
    icon: 'build/icon.ico',
    target: [{ target: 'nsis', arch: ['x64'] }],   // add { target: 'msi', arch: ['x64'] } for MSI (see docs/PACKAGING.md)
    verifyUpdateCodeSignature: true,                 // updater rejects unsigned/mismatched updates
    ...(publisher ? { signtoolOptions: { publisherName: [publisher] } } : {}),
    legalTrademarks: b.companyName,
  },
  nsis: {
    oneClick: false,
    perMachine: false,                       // per-user install, no admin / UAC
    allowElevation: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: b.productName,
    uninstallDisplayName: `${b.productName} (${b.edition})`,
    deleteAppDataOnUninstall: false,
    runAfterFinish: true,
  },
  msi: { oneClick: false, perMachine: false, createDesktopShortcut: true, createStartMenuShortcut: true },
  // Auto-update feed: only emitted when RIVET_UPDATE_URL is set at build time.
  ...(updateUrl ? { publish: [{ provider: 'generic', url: updateUrl }] } : {}),
};

# Packaging and release (Windows)

Product: **Rivet Console** (rivetitops.com - Core Edition). Installer: per-user NSIS (no admin, no UAC). MSI is optional.

## Files

| File | Purpose |
|---|---|
| `console/build/branding.json` | Single source for appId, product name, company, protocol scheme/name |
| `console/build/electron-builder.config.js` | Full electron-builder config (reads branding.json and env) |
| `console/build/icon.ico`, `icon.png` | PLACEHOLDER icons (blue square). Replace with real 256x256+ artwork |
| `console/build/verify-package.js` | Smoke test: dist/ and renderer/ inside app.asar; `app-update.yml` present/absent; **no dev/test hook** (no `devhooks` file, no `RIVET_CONSOLE_*` string in app.asar); **Electron fuse state read back from the exe** |
| `console/build/test-config.js` | Tests for the signing/update guards (`npm run test:packaging`) |
| `.github/workflows/windows-build.yml` | CI: `unsigned` job (all triggers, no secrets) and `signed` job (main/tags only, environment-gated) |

Deviation from the "build section of package.json" idea: the config lives in `build/electron-builder.config.js` and is selected with `--config`, so branding is single-sourced and env-driven options (update URL, publisher) work. package.json only holds scripts and dependencies (`electron-builder`, `@electron/asar` dev; `electron-updater` 6.8.11 runtime).

## Build locally on Windows

Visual Studio / C++ build tools are NOT needed (the console has no native modules).

```
cd console
npm ci
npm run test:unit          # pure-node tests
npm run dist:win           # tsc + NSIS installer -> console/release/Rivet-Console-Setup-<ver>-x64.exe
npm run pack:win:dir       # unpacked app only (release/win-unpacked), for quick checks
```

Prereqs: Node 22+, git. electron-builder downloads Electron and NSIS tooling on first run (needs internet).

### Optional MSI

Add `{ target: 'msi', arch: ['x64'] }` to `win.target` in `build/electron-builder.config.js` (the `msi` block is already configured), then `npx electron-builder --win msi --config build/electron-builder.config.js`. MSI needs the WiX toolset, which electron-builder downloads on Windows. Not tested here. MSI does not support the auto-update feed; use NSIS for that.

## Code signing (optional)

Unsigned builds work but trigger SmartScreen ("Windows protected your PC" - More info > Run anyway). SmartScreen reputation for a signed app also builds over time; an EV certificate removes the warning immediately.

- CI: create a GitHub **Environment** named `release-signing`, restrict deployment branches/tags to `main` and `v*`, add required reviewers, and put the secrets `WIN_CSC_LINK` (base64 .pfx or https URL) and `WIN_CSC_KEY_PASSWORD` there (not repository-level secrets). Set `WIN_PUBLISHER_NAME` (certificate subject CN) as a variable. Optionally `RIVET_UPDATE_URL` (variable).
- Workflow split: job `unsigned` runs on every trigger including pull requests and gets no signing secrets and no update URL. Job `signed` runs ONLY on pushes to `main` or `v*` tags (never `pull_request`, never `workflow_dispatch`), uses the environment, and exposes the secrets only to the single `electron-builder` step (not to `npm ci`, tsc or tests). Both jobs use `npm ci --ignore-scripts` (no native modules; electron-builder downloads Electron itself). The signed job fails if the certificate or `WIN_PUBLISHER_NAME` is missing.
- Concurrency cancels only superseded PR runs; main and tag builds are never cancelled.
- Local: `set CSC_LINK=C:\path\cert.pfx` and `set CSC_KEY_PASSWORD=...` before `npm run dist:win`. Never commit the certificate or password. Cloud/HSM signing (Azure Trusted Signing, EV tokens) needs additional electron-builder `signtoolOptions` and is not configured.

## Deep link (rivetconsole://)

`protocols` in the config makes the NSIS installer register `HKCU\Software\Classes\rivetconsole` (per user). The scheme comes from `branding.json` `protocolScheme`; the config build **fails** if it differs from `PROTOCOL` in `src/main.ts`. At runtime `main.ts` also calls `setAsDefaultProtocolClient`. The link format is now `rivetconsole://connect?v=1&origin=<percent-encoded https origin>&code=<code>` (the old `kind=&node=` link is gone; see `docs/CLIENT.md` and `docs/design/rivet-console-contract.md` section 1). Test: from Win+R run a link minted by Rivet Core (a code works once, for 60 seconds); the single-instance handler hands it to the running app. Uninstall removes the registration.

## Machine policy: direct mode (administrators)

The sign-in screen and device list ("direct mode") are **off by default**. The console then shows only a small status window and handles launches from Rivet. An administrator turns direct mode on per machine (not per user, so a technician cannot do it for themselves):

```
reg add HKLM\Software\RivetConsole /v AllowDirectMode /t REG_DWORD /d 1 /f
```

Remove the value (or set it to 0) to turn it off again. Any other value, a missing key, or a read error means off. The console reads it once at start with an asynchronous `reg query` (timeout 4 s). `reg.exe` is run from the fixed path `C:\Windows\System32\reg.exe` with a fixed environment (never from `SystemRoot`, `windir` or `PATH`); if it is missing the answer is off. The development flag is honoured only by builds that are not packaged, and its code is not in the package at all. **The install directory is per-user and user-writable, so this setting is not tamper-proof**: a technician can replace the app files. To really close the direct door, create technicians' Mesh accounts without a usable password so the only way in is a Core-minted cookie (the console cannot enforce this on the technician's own PC).

## Files the console writes

| Path (Windows) | Content |
|---|---|
| `%APPDATA%\bg-console\logs\console.log` | Diagnostic log (rotated at 2 MB). Origin host and step names only: never the link, code, cookie, report token, clipboard or chat text. Help menu > Open log folder |
| `%APPDATA%\bg-console\trusted-origins.json` | Approved Rivet origins with the pinned Mesh host, domain and (for a Mesh certificate that is not publicly trusted) its SHA-384 fingerprint. Not secret. Delete the file to make the console ask again |
| `%APPDATA%\bg-console\credentials.bin`, `pins.json` | Direct mode only (encrypted login token, certificate pins) |

## Turning updates on (what the maintainer must provide)

"Check for updates" (Help menu and start window) exists in every build. It is a no-op with a clear message ("Updates are not set up for this build...") unless the installed build contains `resources/app-update.yml`, which is written only when the CI build had a feed. To switch updates on, provide all of:

1. A code-signing certificate: `WIN_CSC_LINK` (base64 .pfx or URL) and `WIN_CSC_KEY_PASSWORD` as secrets of the `release-signing` environment (see above).
2. `WIN_PUBLISHER_NAME`: the certificate subject CN. The updater accepts only updates signed by that publisher; the build refuses to sign without it.
3. A feed URL, `RIVET_UPDATE_URL` (https only): a folder you host that serves `latest.yml`, the installer and its `.blockmap` from the signed CI artifact.

`RIVET_UPDATE_URL` is a BUILD-time setting; setting it on the technician's machine does nothing. The decision logic is `console/src/updates.ts` (tested by `test/polish-unit.js`: no feed, unpackaged, available, up to date, error, version ordering). Installation is never silent: the technician is asked to download and again to restart.

## Auto-update feed

OFF by default. The feed is compiled in only if `RIVET_UPDATE_URL` (https only) is set at build time; electron-builder then writes `resources/app-update.yml` (provider `generic`) into the installer. Without it there is no `app-update.yml`. Host the installer, `latest.yml` and `.blockmap` from the signed CI artifact at that URL.

Build-time enforcement (`build/electron-builder.config.js`, covered by `npm run test:packaging`), all of which FAIL the build:
- `RIVET_UPDATE_URL` set but the build is not signed (no `CSC_LINK`/`CSC_NAME`).
- `RIVET_UPDATE_URL` set but `WIN_PUBLISHER_NAME` empty.
- Any signed build without `WIN_PUBLISHER_NAME` (otherwise the updater would accept an update signed by ANY valid certificate).
- A non-https update URL.

Signature verification: `win.verifyUpdateCodeSignature: true` and `publisherName` = `WIN_PUBLISHER_NAME`. Known limitation: trust rests on TLS plus the Authenticode publisher-name match; there is no pinned public key or separate update-manifest signature. Keep the update host under your control and the certificate private.

CI smoke test: `node build/verify-package.js release/win-unpacked present|absent` asserts `dist/main.js`, other `dist/` files and `renderer/*.html` are inside `app.asar`, no source maps, and `resources/app-update.yml` presence/absence. It runs after the NSIS build on `release/win-unpacked`, which is the directory NSIS packs into the installer (unsigned job: `absent`; signed job: `present` iff `RIVET_UPDATE_URL` is set). Locally: `npm run pack:win:dir && npm run verify:win:dir -- absent`.

`electron-updater` 6.8.11 (exact pin) is a runtime dependency but the app does not call it yet. The main-process change to add (in `src/main.ts`):

```ts
import * as fs from 'fs';
import * as path from 'path';
import { app, Notification } from 'electron';
import { autoUpdater } from 'electron-updater';

function initUpdater(): void {
  // Only in a packaged build that was built with a feed.
  if (!app.isPackaged || !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return;
  autoUpdater.autoDownload = false;          // never download silently
  autoUpdater.autoInstallOnAppQuit = false;  // never install silently
  autoUpdater.allowDowngrade = false;
  autoUpdater.on('update-available', (info) => {
    new Notification({ title: 'Update available', body: `Version ${info.version} is available. Download it from the Help menu.` }).show();
  });
  autoUpdater.on('error', (e) => console.error('updater:', e && e.message));
  autoUpdater.checkForUpdates().catch(() => {});
}
```
Rules: user-visible notification only; installation happens only on an explicit user action (`downloadUpdate()` then `quitAndInstall()`); never disable `verifyUpdateCodeSignature` and never install an update that did not pass the signature/publisher check (electron-updater rejects it, so do not add a fallback).

## Test install/uninstall on a Windows 11 VM

1. Take a VM snapshot. Copy the Setup exe in. Run it (SmartScreen: More info > Run anyway if unsigned). No UAC prompt should appear.
2. Wizard: pick install dir (default `%LOCALAPPDATA%\Programs\rivet-console` or similar), finish. Verify Start menu and desktop shortcuts, and the app in Settings > Apps.
3. Launch the app: it should show the small status window only (no sign-in screen). Test a link from Rivet (Win+R and a browser): first use asks to trust the Rivet origin and then the Mesh server; a terminal, desktop and files launch should each open the right window. Then set `AllowDirectMode` = 1 (see above), restart, and confirm the sign-in screen and device list appear.
4. Run a second installer version over the first (upgrade keeps settings).
5. Uninstall via Settings > Apps. Verify shortcuts and `HKCU\Software\Classes\rivetconsole` are gone. User data in `%APPDATA%` is kept (`deleteAppDataOnUninstall: false`).

## Verified on Linux vs not verified

Verified: config loads and validates; `electron-builder --win --dir` (no wine needed) produces `win-unpacked/` with `Rivet Console.exe` and an asar containing dist/ and renderer/; `RIVET_UPDATE_URL` yields `app-update.yml` (generic) and a non-https URL is rejected; protocol mismatch guard.

Not verified: NSIS target on Linux needs `wine` (fails `spawn wine ENOENT`), so no usable installer was produced here; running the installer, shortcuts, protocol registration, uninstall, signing, SmartScreen, updater, MSI, and the GitHub workflow itself (YAML parses; never run on GitHub). Icons are placeholders; app-bundle exe metadata (icon/version resource) depends on rcedit and is untested on Linux.


## Electron fuses and the hook module (hardening)

`electronFuses` in `build/electron-builder.config.js` flips, at package time: `runAsNode` OFF (the exe cannot be used as a plain node), `enableNodeOptionsEnvironmentVariable` OFF, `enableNodeCliInspectArguments` OFF, `enableEmbeddedAsarIntegrityValidation` ON (Windows, Electron 30+; electron-builder writes the asar header hash into the exe), `onlyLoadAppFromAsar` ON. `verify-package.js` reads the fuse bytes back from the packaged exe and fails the build if any differ. `files` excludes `dist/launch/devhooks.js` (all development/test hooks); `verify-package.js` fails if that file or any `RIVET_CONSOLE_*` string is inside app.asar.

Plainly: the per-user install directory is writable by the technician, so a determined technician can still replace the application (including the exe). The fuses and the fixed `reg.exe` path stop casual tampering (environment variables, `NODE_OPTIONS`, editing the asar in place, running the exe as node). **They do not make direct mode tamper-proof.** Real enforcement is on the Mesh side: accounts without a usable password.
